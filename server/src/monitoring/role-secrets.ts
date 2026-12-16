// Секреты ролей для хука checks в фоне (CR-28 п. 1): служебный пользователь Komodo видит секретные Variables маской,
// поэтому при применении (сессия администратора) Orbit кладёт их в каталог секретов контроллера: roles/<сервер>.<модуль>.<роль>.json, 600.
// Не в SQLite, не в журнал, не в лог, не в план.
import { mkdir, readdir, readFile, rename, rm, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { loadRoleSecrets } from '../apply/apply.ts';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles } from '../render/context.ts';
import type { Topology } from '../topology/types.ts';

const SAFE = /^[A-Za-z0-9-]+$/;

const nameOf = (server: string, module: string, role: string) => {
  // имена из топологии и манифестов, но попадают в путь файла: без точек и слэшей
  if (![server, module, role].every((x) => SAFE.test(x))) throw new Error(`недопустимое имя для файла секретов: ${server}.${module}.${role}`);
  return `${server}.${module}.${role}.json`;
};
const dirOf = (secretsDir: string) => join(secretsDir, 'roles');

/** Секреты роли из файла; null: файла нет или он не разобран. */
export async function readRoleSecrets(secretsDir: string, server: string, module: string, role: string): Promise<Record<string, string> | null> {
  const text = await readFile(join(dirOf(secretsDir), nameOf(server, module, role)), 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : null;
  } catch {
    return null;
  }
}

async function write(secretsDir: string, file: string, secrets: Record<string, string>): Promise<void> {
  const path = join(dirOf(secretsDir), file);
  await mkdir(dirOf(secretsDir), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(secrets), { mode: 0o600 });
  await chmod(tmp, 0o600); // mode при создании зависит от umask
  await rename(tmp, path);
}

/**
 * Записывает секреты ролей с хуком checks и удаляет файлы ролей, которых в топологии больше нет.
 * Возвращает все записанные значения (для маскирования в ошибках).
 */
export async function syncRoleSecrets(d: { client: Pick<StackApi, 'getVariable'>; registry: ModuleRegistry; topology: Topology; secretsDir: string }): Promise<string[]> {
  const hidden: string[] = [];
  const want = new Set<string>();
  for (const p of placedRoles(d.topology, d.registry)) {
    if (!p.moduleId || !p.role.stack || !d.registry.get(p.moduleId)?.hooks?.checks) continue;
    const file = nameOf(p.server.id, p.moduleId, p.name);
    const secrets = await loadRoleSecrets(d.client as StackApi, d.registry, p.moduleId, p.name);
    await write(d.secretsDir, file, secrets);
    want.add(file);
    hidden.push(...Object.values(secrets));
  }
  for (const f of await readdir(dirOf(d.secretsDir)).catch(() => [] as string[])) {
    if (f.endsWith('.json') && !want.has(f)) await rm(join(dirOf(d.secretsDir), f), { force: true });
  }
  return hidden;
}
