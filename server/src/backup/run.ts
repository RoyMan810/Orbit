// Запуск бэкапа сервера: проверка метки образа, терминал агента, разбор итога, запись копии и уведомления (ADR 0007).
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { finishProcedure, startProcedure } from '../journal.ts';
import { KomodoClient } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { enqueue } from '../notifier/queue.ts';
import { renderRole } from '../render/render.ts';
import { getSetting } from '../setup/index.ts';
import { parseStoredTopology, type Topology } from '../topology/types.ts';
import { backupCommand, buildJob, BackupError, labelCommand, type Level } from './job.ts';
import { parseOutcome, type BackupResult } from './result.ts';

/** Терминал бэкапа свой на сервер: параллельный execute в один терминал обрывает предыдущий (стенд M5). */
export const BACKUP_TERMINAL = 'orbit-backup';
const BACKUP_TIMEOUT_MS = 30 * 60_000;
const LABEL_TIMEOUT_MS = 2 * 60_000;

export interface TerminalClient {
  executeTerminal: KomodoClient['executeTerminal'];
}
interface Logger {
  warn(o: object, m: string): void;
  error(o: object, m: string): void;
}
export interface BackupDeps {
  db: Db;
  config: Pick<Config, 'secretsDir' | 'komodoUrl'>;
  registry: ModuleRegistry;
  log: Logger;
  /** По умолчанию клиент Komodo с ключом из secrets/komodo-service.json. */
  makeClient?: (key: { key: string; secret: string }) => TerminalClient;
  now?: () => Date;
}

/** Серверы с запущенным бэкапом: два бэкапа одного сервера одновременно не запускаются. */
const busy = new Set<string>();
export const isBusy = (server: string) => busy.has(server);

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export function appliedTopology(db: Db): Topology | null {
  const row = db.prepare("SELECT body FROM drafts WHERE id = 'applied'").get() as { body: string } | undefined;
  return row ? parseStoredTopology(row.body) : null;
}

/** Клиент служебного пользователя (Server Read + Terminal). */
export async function serviceClient(d: Pick<BackupDeps, 'config' | 'makeClient'>): Promise<TerminalClient> {
  const key = await readFile(join(d.config.secretsDir, 'komodo-service.json'), 'utf8').then((t) => JSON.parse(t) as { key?: string; secret?: string }, () => null);
  if (!key?.key || !key.secret) throw new BackupError('нет ключа служебного пользователя (komodo-service.json)');
  const k = { key: key.key, secret: key.secret };
  return (d.makeClient ?? ((x) => new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'apiKey', apiKey: x.key, apiSecret: x.secret } })))(k);
}

/** Метка orbit.backup.sha256, которую рендер модуля backup ставит в compose сервера. */
export function expectedLabel(t: Topology, registry: ModuleRegistry, server: string): string | undefined {
  const st = renderRole(t, registry, server, 'backup');
  for (const f of st?.files ?? []) {
    const m = /orbit\.backup\.sha256:\s*"?([0-9a-f]{64})/.exec(f.contents);
    if (m) return m[1];
  }
  return undefined;
}

function notifyFailure(db: Db, server: string, level: string, error: string, unknown: boolean, procedure: number) {
  enqueue(db, 'backup.failed', { server, level, error, unknown, procedure_id: procedure });
}

/** Процедура без запуска (нет ключа и т.п.): запись в журнал и уведомление. */
export function recordRefusal(db: Db, server: string, level: Level, author: string, reason: string): number {
  const id = startProcedure(db, 'backup.run', author, { server, level });
  finishProcedure(db, id, 'failed', reason);
  notifyFailure(db, server, level, reason, false, id);
  return id;
}

/**
 * Готовит и запускает бэкап сервера. Синхронно (до запуска) бросает BackupError: нет роли, нет ключа, сервер занят.
 * Возвращает id процедуры и промис завершения (он не отклоняется).
 */
export function startBackup(d: BackupDeps, server: string, level: Level, author: string, extra: { pre?: string[]; scope?: 'service' | 'controller' } = {}): { id: number; done: Promise<void> } {
  const t = appliedTopology(d.db);
  if (!t) throw new BackupError('топология ещё не применена');
  const built = buildJob(d.db, t, d.registry, server, level, extra);
  if (busy.has(server)) throw new BackupError(`на сервере "${server}" бэкап уже выполняется`);
  busy.add(server);
  const id = startProcedure(d.db, 'backup.run', author, { server, level, scope: extra.scope ?? 'service' });
  const done = execute(d, t, built, id, server, level, extra.scope ?? 'service').finally(() => busy.delete(server));
  return { id, done };
}

async function execute(d: BackupDeps, t: Topology, built: ReturnType<typeof buildJob>, id: number, server: string, level: Level, scope: 'service' | 'controller'): Promise<void> {
  const fail = (error: string, unknown = false) => {
    finishProcedure(d.db, id, unknown ? 'unknown' : 'failed', error);
    notifyFailure(d.db, server, level, error, unknown, id);
  };
  let client: TerminalClient;
  try {
    client = await serviceClient(d);
    // метка образа: расхождение значит, что образ собран из других файлов; пересборку делает план
    const expected = expectedLabel(t, d.registry, server);
    const l = await client.executeTerminal(server, labelCommand(built), BACKUP_TERMINAL, LABEL_TIMEOUT_MS);
    const actual = l.exitCode === 0 ? l.lines.map((x) => x.replace(ANSI, '').trim()).filter((x) => /^[0-9a-f]{64}$/.test(x)).at(-1) : undefined;
    if (!expected || actual !== expected) {
      return fail(!actual ? 'стек backup не развёрнут на сервере или у образа нет метки: примените план' : 'образ бэкапа на сервере не совпадает с модулем: примените план для пересборки');
    }
  } catch (e) {
    d.log.warn({ server, err: msg(e) }, 'бэкап: сервер недоступен, пропуск');
    return fail(`сервер недоступен: ${msg(e)}`);
  }
  try {
    const run = await client.executeTerminal(server, backupCommand(built), BACKUP_TERMINAL, BACKUP_TIMEOUT_MS);
    const out = parseOutcome(run);
    if (out.state === 'unknown') return fail(`исход неизвестен: ${out.detail}. Проверьте каталог ${built.localDir} на сервере`, true);
    if (out.state === 'failed') return fail(out.result.error ?? 'бэкап завершился с ошибкой');
    recordCopy(d, server, scope, level, out.result);
    finishProcedure(d.db, id, 'succeeded');
    if (out.result.telegram?.status === 'failed') enqueue(d.db, 'backup.no_external', { server, level, file: out.result.file, error: out.result.telegram.error ?? '' });
    else if (getSetting(d.db, 'backup.notify_success') === '1') enqueue(d.db, 'backup.ok', { server, level, file: out.result.file, bytes: out.result.bytes, seconds: out.result.seconds });
  } catch (e) {
    // запрос оборвался: команда на сервере могла выполниться
    d.log.error({ server, err: msg(e) }, 'бэкап: запрос не выполнен');
    fail(`исход неизвестен: ${msg(e)}`, true);
  }
}

function recordCopy(d: BackupDeps, server: string, scope: string, level: string, r: BackupResult) {
  const at = (d.now ?? (() => new Date()))().toISOString();
  d.db.prepare(
    'INSERT INTO backups (server, scope, level, file, bytes, sha256, created_at, telegram_status, telegram_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(server, scope, level, r.file ?? '', r.bytes ?? null, r.sha256 ?? null, at, r.telegram?.status ?? null, r.telegram?.error ?? null);
  for (const f of r.pruned ?? []) d.db.prepare('UPDATE backups SET deleted_at = ? WHERE server = ? AND file = ? AND deleted_at IS NULL').run(at, server, f);
}
