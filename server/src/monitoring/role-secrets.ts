// Секреты ролей для хука checks в фоне (CR-28 п. 1): служебный пользователь Komodo видит секретные Variables маской,
// поэтому при применении (сессия администратора) Orbit кладёт их в каталог секретов контроллера: roles/<сервер>.<модуль>.<роль>.json, 600.
// В файл попадают только секреты, объявленные у роли в checks_secrets. Не в SQLite, не в журнал, не в лог, не в план.
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KomodoError, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles, variableName } from '../render/context.ts';
import type { Topology } from '../topology/types.ts';

/** Значение секретной Variable для служебного пользователя Komodo: хуку его отдавать нельзя. */
export const MASKED = '#########';
const SAFE = /^[A-Za-z0-9-]+$/;

const nameOf = (server: string, module: string, role: string) => {
  // имена из топологии и манифестов, но попадают в путь файла: без точек и слэшей
  if (![server, module, role].every((x) => SAFE.test(x))) throw new Error(`недопустимое имя для файла секретов: ${server}.${module}.${role}`);
  return `${server}.${module}.${role}.json`;
};
const dirOf = (secretsDir: string) => join(secretsDir, 'roles');

/** Секреты роли из файла; null: файла нет или он не разобран. */
export async function readRoleSecrets(secretsDir: string, server: string, module: string, role: string, only?: string[]): Promise<Record<string, string> | null> {
  const text = await readFile(join(dirOf(secretsDir), nameOf(server, module, role)), 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    // файл роли общий для checks и обновления (CR-30): каждый хук видит только свои объявленные ключи
    return only ? (Object.fromEntries(Object.entries(v).filter(([k]) => only.includes(k))) as Record<string, string>) : (v as Record<string, string>);
  } catch {
    return null;
  }
}

async function write(secretsDir: string, file: string, secrets: Record<string, string>): Promise<void> {
  const dir = dirOf(secretsDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700); // mode при создании зависит от umask, а каталог мог появиться раньше
  const path = join(dir, file);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(secrets), { mode: 0o600 });
  await chmod(tmp, 0o600); // то же для файла, в том числе уцелевшего tmp
  await rename(tmp, path);
}

/** Роли топологии, которым нужен файл: со стеком и хуком checks или с update_secrets (CR-30). В файл идёт объединение checks_secrets и update_secrets. */
function wanted(registry: ModuleRegistry, topology: Topology) {
  return placedRoles(topology, registry)
    .filter((p) => p.moduleId && p.role.stack && (registry.get(p.moduleId)?.hooks?.checks || p.role.update_secrets?.length))
    .map((p) => ({ file: nameOf(p.server.id, p.moduleId!, p.name), module: p.moduleId!, declared: [...new Set([...(p.role.checks_secrets ?? []), ...(p.role.update_secrets ?? [])])] }));
}

/**
 * Записывает секреты ролей с хуком checks (только объявленные в checks_secrets, существующие в Komodo) и удаляет файлы
 * ролей, которых в топологии больше нет, и остатки .tmp. Возвращает записанные значения (для маскирования в ошибках).
 */
export async function syncRoleSecrets(d: { client: Pick<StackApi, 'getVariable'>; registry: ModuleRegistry; topology: Topology; secretsDir: string }): Promise<string[]> {
  const hidden: string[] = [];
  const want = new Set<string>();
  for (const r of wanted(d.registry, d.topology)) {
    const secrets: Record<string, string> = {};
    for (const key of r.declared) {
      try {
        secrets[key] = (await d.client.getVariable(variableName(r.module, key))).value;
      } catch (e) {
        // Variable ещё нет (до wire): в файл не попадает, следующее применение дополнит
        if (!(e instanceof KomodoError)) throw e;
      }
    }
    await write(d.secretsDir, r.file, secrets);
    want.add(r.file);
    hidden.push(...Object.values(secrets));
  }
  for (const f of await readdir(dirOf(d.secretsDir)).catch(() => [] as string[])) {
    if ((f.endsWith('.json') && !want.has(f)) || f.endsWith('.tmp')) await rm(join(dirOf(d.secretsDir), f), { force: true });
  }
  return hidden;
}

/**
 * Файлы, которые нужно (пере)записать: нет файла или набор ключей не равен ожидаемому (объявленные секреты, чьи Variables уже есть).
 * Сверка только по именам файлов и ключей, значения не читаются. variables: имена Variables Komodo.
 */
export async function staleRoleSecrets(d: { registry: ModuleRegistry; topology: Topology; secretsDir: string; variables: string[] }): Promise<string[]> {
  const stale: string[] = [];
  const have = new Set(d.variables);
  const files = new Set(await readdir(dirOf(d.secretsDir)).catch(() => [] as string[]));
  const list = wanted(d.registry, d.topology);
  const names = new Set(list.map((r) => r.file));
  for (const r of list) {
    const text = files.has(r.file) ? await readFile(join(dirOf(d.secretsDir), r.file), 'utf8').catch(() => null) : null;
    let keys: string[] | null;
    try {
      const v = text === null ? null : (JSON.parse(text) as unknown);
      keys = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort() : null;
    } catch {
      keys = null;
    }
    const expected = r.declared.filter((k) => have.has(variableName(r.module, k))).sort();
    if (!keys || JSON.stringify(keys) !== JSON.stringify(expected)) stale.push(r.file);
  }
  for (const f of files) if ((f.endsWith('.json') && !names.has(f)) || f.endsWith('.tmp')) stale.push(f);
  return stale;
}
