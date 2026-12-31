// Секреты ролей для хука checks в фоне: служебный пользователь Komodo видит секретные Variables маской,
// поэтому при применении (сессия администратора) Orbit кладёт их в каталог секретов контроллера: roles/<сервер>.<модуль>.<роль>.json, 600.
// В файл попадают только секреты, объявленные у роли в checks_secrets. Не в SQLite, не в журнал, не в лог, не в план.
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { missingVariable, type StackApi } from '../komodo/client.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { PlanError } from '../plan/plan.ts';
import { placedRoles, variableName } from '../render/context.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import type { Topology } from '../topology/types.ts';

/** Вместо секретной Variable служебный пользователь Komodo видит решётки (2.4: всегда 14, 2.3: по длине значения): хуку их отдавать нельзя. */
export const isMasked = (v: unknown): boolean => typeof v === 'string' && /^#+$/.test(v);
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
    // файл роли общий для checks и обновления: каждый хук видит только свои объявленные ключи
    return only ? (Object.fromEntries(Object.entries(v).filter(([k]) => only.includes(k))) as Record<string, string>) : (v as Record<string, string>);
  } catch {
    return null;
  }
}

/** Секрет, который хук выпустил в фоне: файл роли обновлён, Variable в Komodo ещё нет (её пишет только сеанс администратора). */
export interface Rotated { server: string; module: string; role: string; key: string }
const ROTATED = 'roles.rotated';
export function readRotated(db: Db): Rotated[] {
  try {
    const v = JSON.parse(getSetting(db, ROTATED) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as Rotated[]) : [];
  } catch {
    return [];
  }
}
const sameRot = (a: Rotated, b: Rotated) => a.server === b.server && a.module === b.module && a.role === b.role && a.key === b.key;
/** Снимает пометки только у перечисленных (пометка, записанная после чтения, сохраняется); без списка снимает все. */
export const clearRotated = (db: Db, done?: Rotated[]) => setSetting(db, ROTATED, JSON.stringify(done ? readRotated(db).filter((x) => !done.some((y) => sameRot(x, y))) : []));

/**
 * Фон (автообновление): хук выпустил новое значение секрета роли (перевыпуск API_TOKEN в wire). Значение пишется в файл роли,
 * Variable не трогается (служебный ключ на запись Variables не проверен); пометка делает файл устаревшим, и план администратора
 * предложит шаг записи: он перенесёт значение из файла в Variable. Так Komodo и файл не расходятся незаметно.
 */
export async function recordRotation(db: Db, secretsDir: string, r: Rotated, value: string): Promise<void> {
  const cur = (await readRoleSecrets(secretsDir, r.server, r.module, r.role)) ?? {};
  // сначала пометка, затем файл: падение между ними оставляет лишнюю пометку, а не потерянный токен
  setSetting(db, ROTATED, JSON.stringify([...readRotated(db).filter((x) => !sameRot(x, r)), r]));
  await write(secretsDir, nameOf(r.server, r.module, r.role), { ...cur, [r.key]: value });
}

async function write(secretsDir: string, file: string, secrets: Record<string, string>): Promise<void> {
  const dir = dirOf(secretsDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700); // mode при создании зависит от umask, а каталог мог появиться раньше
  await writeSecretJson(join(dir, file), secrets);
}

/** Атомарная запись JSON с правами 600. */
export async function writeSecretJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await chmod(tmp, 0o600); // в том числе уцелевшего tmp
  await rename(tmp, path);
}

/** Роли топологии, которым нужен файл: со стеком и хуком checks или с update_secrets. В файл идёт объединение checks_secrets и update_secrets. */
function wanted(registry: ModuleRegistry, topology: Topology) {
  return placedRoles(topology, registry)
    .filter((p) => p.moduleId && p.role.stack && (registry.get(p.moduleId)?.hooks?.checks || p.role.update_secrets?.length))
    .map((p) => ({ file: nameOf(p.server.id, p.moduleId!, p.name), server: p.server.id, role: p.name, module: p.moduleId!, declared: [...new Set([...(p.role.checks_secrets ?? []), ...(p.role.update_secrets ?? [])])] }));
}

/**
 * Записывает секреты ролей с хуком checks (только объявленные в checks_secrets, существующие в Komodo) и удаляет файлы
 * ролей, которых в топологии больше нет, и остатки .tmp. Возвращает записанные значения (для маскирования в ошибках).
 */
export async function syncRoleSecrets(d: { client: Pick<StackApi, 'getVariable'>; registry: ModuleRegistry; topology: Topology; secretsDir: string; rotated?: Rotated[]; save?: (name: string, value: string) => Promise<void>; onSynced?: (r: Rotated) => void }): Promise<string[]> {
  const hidden: string[] = [];
  const want = new Set<string>();
  for (const r of wanted(d.registry, d.topology)) {
    const secrets: Record<string, string> = {};
    const fromFile = d.save && d.rotated?.length ? await readRoleSecrets(d.secretsDir, r.server, r.module, r.role) : null;
    for (const key of r.declared) {
      // секрет, выпущенный хуком в фоне: истина в файле, Variable догоняет его в этом сеансе администратора
      if (fromFile?.[key] && d.rotated!.some((x) => sameRot(x, { server: r.server, module: r.module, role: r.role, key }))) {
        await d.save!(variableName(r.module, key), fromFile[key]);
        d.onSynced?.({ server: r.server, module: r.module, role: r.role, key });
        secrets[key] = fromFile[key];
        continue;
      }
      try {
        const { value } = await d.client.getVariable(variableName(r.module, key));
        // маску видит и администратор, если Komodo не смог расшифровать значение: в файл она не идёт
        if (isMasked(value)) throw new PlanError(`Komodo не отдал значение ${variableName(r.module, key)}: проверьте ключ шифрования Komodo`);
        secrets[key] = value;
      } catch (e) {
        // Variable ещё нет (до wire): в файл не попадает, следующее применение дополнит
        if (!missingVariable(e)) throw e;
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

/** Файлы ролей забытого сервера: секреты не должны лежать до следующего применения. */
export async function dropRoleSecrets(secretsDir: string, topology: Topology | null, registry: ModuleRegistry, server: string): Promise<void> {
  if (!topology) return;
  for (const r of wanted(registry, topology)) if (r.server === server) await rm(join(dirOf(secretsDir), r.file), { force: true });
}

/**
 * Файлы, которые нужно (пере)записать: нет файла или набор ключей не равен ожидаемому (объявленные секреты, чьи Variables уже есть).
 * variables: имена Variables Komodo; values: их значения, где видны (секрет сменили в Komodo вручную: фон не должен жить со старым).
 */
export async function staleRoleSecrets(d: { registry: ModuleRegistry; topology: Topology; secretsDir: string; variables: string[]; values?: Map<string, string>; rotated?: Rotated[] }): Promise<string[]> {
  const stale: string[] = [];
  const have = new Set(d.variables);
  const files = new Set(await readdir(dirOf(d.secretsDir)).catch(() => [] as string[]));
  const list = wanted(d.registry, d.topology);
  const names = new Set(list.map((r) => r.file));
  for (const r of list) {
    const text = files.has(r.file) ? await readFile(join(dirOf(d.secretsDir), r.file), 'utf8').catch(() => null) : null;
    let keys: string[] | null;
    let changed = false;
    try {
      const v = text === null ? null : (JSON.parse(text) as Record<string, unknown> | null);
      changed = r.declared.some((k) => { const now = d.values?.get(variableName(r.module, k)); return now !== undefined && v?.[k] !== now; });
      keys = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort() : null;
    } catch {
      keys = null;
    }
    const expected = r.declared.filter((k) => have.has(variableName(r.module, k))).sort();
    if (!keys || changed || JSON.stringify(keys) !== JSON.stringify(expected) || d.rotated?.some((x) => x.server === r.server && x.module === r.module && x.role === r.role)) stale.push(r.file);
  }
  for (const f of files) if ((f.endsWith('.json') && !names.has(f)) || f.endsWith('.tmp')) stale.push(f);
  return stale;
}

/** Администратор заменил секрет (принятая установка): Variable уже новая, уже записанные файлы ролей догоняют её сразу, без плана. */
export async function replaceRoleSecret(d: { db: Db; registry: ModuleRegistry; topology: Topology; secretsDir: string }, module: string, key: string, value: string): Promise<void> {
  for (const r of wanted(d.registry, d.topology).filter((x) => x.module === module && x.declared.includes(key))) {
    const cur = await readRoleSecrets(d.secretsDir, r.server, r.module, r.role);
    if (cur) await write(d.secretsDir, r.file, { ...cur, [key]: value });
    clearRotated(d.db, [{ server: r.server, module, role: r.role, key }]); // иначе план вернул бы в Variable прежнее значение из фона
  }
}

/** Файлы для шага плана: не зависит от точек мониторинга (роли с update_secrets есть и без мониторинга). Нет каталога секретов: шаг не нужен. */
export async function collectRoleSecrets(d: { db: Db; client: Pick<StackApi, 'listVariables'>; registry: ModuleRegistry; topology: Topology; secretsDir?: string }): Promise<string[]> {
  if (!d.secretsDir) return [];
  const vars = await d.client.listVariables();
  const values = new Map(vars.flatMap((v) => (typeof v.value === 'string' && !isMasked(v.value) ? [[v.name, v.value] as const] : [])));
  return staleRoleSecrets({ registry: d.registry, topology: d.topology, secretsDir: d.secretsDir, variables: vars.map((v) => v.name), values, rotated: readRotated(d.db) });
}

/**
 * Перевыпуск ключа потребителя после восстановления копии панели: фон только ставит пометку, Variable пишет сеанс администратора.
 * grant: план ставит шаг grant, как будто Variable нет; deploy: ключ уже в Variable, осталось перезапустить потребителей.
 * Пометка снимается, когда деплой стеков всех потребителей Variable прошёл успешно.
 */
export interface Regrant {
  variable: string;
  /** revoke: потребители передеплоены на новый ключ, осталось отозвать прежний (только при rotate). */
  phase: 'grant' | 'deploy' | 'revoke';
  /** Перевыпуск кнопкой: id выпуска. Прежний ключ живёт, пока потребители не проверены на новом. */
  rotate?: string;
}
const REGRANT = 'roles.regrant';
export function readRegrant(db: Db): Regrant[] {
  try {
    const v = JSON.parse(getSetting(db, REGRANT) ?? '[]') as unknown;
    return Array.isArray(v) ? (v as Regrant[]) : [];
  } catch {
    return [];
  }
}
/** Заменяет пометки с теми же Variable на новые (фаза grant сбрасывается и у уже стоящих). */
export const markRegrant = (db: Db, variables: string[]) =>
  setSetting(db, REGRANT, JSON.stringify([...readRegrant(db).filter((x) => !variables.includes(x.variable)), ...variables.map((variable) => ({ variable, phase: 'grant' as const }))]));
export const markRotate = (db: Db, variable: string, id: string) =>
  setSetting(db, REGRANT, JSON.stringify([...readRegrant(db).filter((x) => x.variable !== variable), { variable, phase: 'grant', rotate: id }]));
export const writeRegrant = (db: Db, list: Regrant[]) => setSetting(db, REGRANT, JSON.stringify(list));
