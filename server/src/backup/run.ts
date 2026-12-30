// Запуск бэкапа сервера: проверка метки образа, терминал агента, разбор итога, запись копии и уведомления.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { finishProcedure, startProcedure } from '../journal.ts';
import { resolveKmImage } from '../updates/controller-compat.ts';
import { KomodoClient } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { enqueue } from '../notifier/queue.ts';
import { markTopic } from '../notifier/topics.ts';
import { renderRole, RenderError } from '../render/render.ts';
import { getSetting } from '../setup/index.ts';
import { appliedTopology, type Topology } from '../topology/types.ts';
import { takeSnapshot } from './controller.ts';
import { hostCommand } from '../firewall/host.ts';
import { backupCommand, buildJob, BackupError, DEFAULT_LOCAL_DIR, FILE_PATTERN, labelCommand, type Level } from './job.ts';
import { parseOutcome, type BackupResult } from './result.ts';
import { msg, shellQuote as q } from '../util.ts';

/** Терминал бэкапа свой на сервер: параллельный execute в один терминал обрывает предыдущий. */
export const BACKUP_TERMINAL = 'orbit-backup';
/** Отдельный терминал для сверки и удаления: терминал создаётся с recreate Always и оборвал бы идущий бэкап. */
export const BACKUP_CHECK_TERMINAL = 'orbit-backup-check';
/** Файл моложе этого считается недописанным: скрипт мог ещё писать его при обрыве связи. */
const SETTLED_SECONDS = 120;
const BACKUP_TIMEOUT_MS = 30 * 60_000;
const LABEL_TIMEOUT_MS = 2 * 60_000;

export interface TerminalClient {
  executeTerminal: KomodoClient['executeTerminal'];
  /** Фактическая версия Core: образ km копии контроллера берётся по ней. */
  getVersion: KomodoClient['getVersion'];
}
interface Logger {
  warn(o: object, m: string): void;
  error(o: object, m: string): void;
}
export interface BackupDeps {
  db: Db;
  config: Pick<Config, 'secretsDir' | 'komodoUrl' | 'dataDir'>;
  registry: ModuleRegistry;
  log: Logger;
  /** По умолчанию клиент Komodo с ключом из secrets/komodo-service.json. */
  makeClient?: (key: { key: string; secret: string }) => TerminalClient;
  now?: () => Date;
}

/** Серверы с запущенным бэкапом: два бэкапа одного сервера одновременно не запускаются. */
const busy = new Map<string, string>(); // сервер -> чем занят, если не копией
export const isBusy = (server: string) => busy.has(server);
export const anyBusy = () => busy.size > 0;
/** Серверы, на которых идёт восстановление (в том числе откат обновления). */
export const restoring = new Set<string>();
/** Общий замок сервера для проверки, восстановления и переноса копий (терминал orbit-backup один): null, если занят. */
export function tryLock(server: string, why = ''): (() => void) | null {
  if (busy.has(server)) return null;
  busy.set(server, why);
  return () => void busy.delete(server);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** Команда для каталога копий: на контроллере periphery в контейнере и local_dir хоста не видит, скрипт идёт в пространствах имён хоста. */
export function onHost(db: Db, server: string, script: string): string {
  const controller = !!appliedTopology(db)?.servers.find((s) => s.id === server)?.roles.includes('controller');
  return controller ? hostCommand(script, true) : script;
}

export { appliedTopology };

/** Клиент служебного пользователя (Server Read + Terminal). */
export async function serviceClient(d: Pick<BackupDeps, 'config' | 'makeClient'>): Promise<TerminalClient> {
  const key = await readFile(join(d.config.secretsDir, 'komodo-service.json'), 'utf8').then((t) => JSON.parse(t) as { key?: string; secret?: string } | null).catch(() => null);
  if (!key?.key || !key.secret) throw new BackupError('нет ключа служебного пользователя (komodo-service.json)');
  const k = { key: key.key, secret: key.secret };
  return (d.makeClient ?? ((x) => new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'apiKey', apiKey: x.key, apiSecret: x.secret } })))(k);
}

/**
 * Тег образа бэкапа из compose сервера: 12 знаков sha256 исходников, с них начинается метка orbit.backup.sha256 образа
 * (и опубликованного, и собранного на сервере прежними версиями Orbit).
 */
export function expectedLabel(t: Topology, registry: ModuleRegistry, server: string): string | undefined {
  const st = renderRole(t, registry, server, 'backup');
  for (const f of st?.files ?? []) {
    const m = /orbit-backup:([0-9a-f]{12})@/.exec(f.contents);
    if (m) return m[1];
  }
  return undefined;
}

/** reason: orbit_refused (отказ Orbit до запуска), server_unreachable (сервер недоступен, ничего не запускалось), run_failed, unknown_outcome. */
type Reason = 'orbit_refused' | 'server_unreachable' | 'run_failed' | 'unknown_outcome';
function notifyFailure(db: Db, server: string, level: string, error: string, unknown: boolean, procedure: number, reason: Reason = unknown ? 'unknown_outcome' : 'run_failed') {
  enqueue(db, 'backup.failed', { server, level, error, unknown, reason, procedure_id: procedure });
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
export function startBackup(d: BackupDeps, server: string, level: Level, author: string, extra: { pre?: string[]; scope?: 'service' | 'controller'; locked?: boolean; protect?: string } = {}): { id: number; done: Promise<void> } {
  const t = appliedTopology(d.db);
  if (!t) throw new BackupError('топология ещё не применена');
  // у контроллера образ km зависит от фактической версии Core (узнаётся асинхронно в execute): здесь только проверка состава
  const built = buildJob(d.db, t, d.registry, server, level, { ...extra, kmImage: extra.scope === 'controller' ? 'pending' : undefined });
  // locked: замок сервера уже у вызывающей процедуры (восстановление держит его от переноса до health)
  if (!extra.locked) {
    const why = busy.get(server);
    // планировщик молчит только про «уже выполняется»: другая причина попадает в журнал и уведомление
    if (why !== undefined) throw new BackupError(why ? `на сервере "${server}" ${why}, копия не запущена` : `на сервере "${server}" бэкап уже выполняется`);
    busy.set(server, '');
  }
  let id: number;
  try {
    id = startProcedure(d.db, 'backup.run', author, { server, level, scope: extra.scope ?? 'service' });
  } catch (e) {
    if (!extra.locked) busy.delete(server); // иначе все копии сервера отклонялись бы до перезапуска Orbit
    throw e;
  }
  const done = execute(d, t, built, id, server, level, extra.scope ?? 'service', extra).catch((e: unknown) => {
    // непойманный отказ завершил бы процесс Orbit, а процедура осталась бы running
    d.log.error({ server, err: msg(e) }, 'бэкап: непредвиденный сбой');
    finishProcedure(d.db, id, 'failed', msg(e));
    notifyFailure(d.db, server, level, msg(e), false, id);
  }).finally(() => void (extra.locked || busy.delete(server)));
  return { id, done };
}

async function execute(d: BackupDeps, t: Topology, built0: ReturnType<typeof buildJob>, id: number, server: string, level: Level, scope: 'service' | 'controller', extra: { pre?: string[]; protect?: string }): Promise<void> {
  let built = built0;
  const fail = (error: string, unknown = false, reason?: Reason) => {
    finishProcedure(d.db, id, unknown ? 'unknown' : 'failed', error);
    notifyFailure(d.db, server, level, error, unknown, id, reason);
  };
  let client: TerminalClient;
  let expected: string | undefined;
  // отказ Orbit: ключа служебного пользователя нет или роль не отрендерилась; до сервера дело не дошло
  try {
    client = await serviceClient(d);
    expected = expectedLabel(t, d.registry, server);
    if (scope === 'controller') {
      built = buildJob(d.db, t, d.registry, server, level, { ...extra, scope, kmImage: await resolveKmImage(client) });
    }
  } catch (e) {
    if (e instanceof BackupError || e instanceof RenderError) return fail(`Отказ Orbit: ${msg(e)}`, false, 'orbit_refused');
    if (scope === 'controller') return fail(`Отказ Orbit: ${msg(e)}`, false, 'orbit_refused');
    throw e;
  }
  if (!expected) return fail('Отказ Orbit: у стека backup нет образа orbit-backup с тегом (проверьте шаблон модуля)', false, 'orbit_refused');
  try {
    // метка образа: расхождение значит, что на сервере другой образ; нужный скачивает применение плана
    const l = await client.executeTerminal(server, labelCommand(built), BACKUP_TERMINAL, LABEL_TIMEOUT_MS);
    const actual = l.exitCode === 0 ? l.lines.map((x) => x.replace(ANSI, '').trim()).filter((x) => /^[0-9a-f]{64}$/.test(x)).at(-1) : undefined;
    if (!actual?.startsWith(expected)) {
      return fail(!actual ? 'стек backup не развёрнут на сервере, образ бэкапа не скачан или у него нет метки: примените план' : 'образ бэкапа на сервере не совпадает с модулем: примените план для обновления образа', false, 'orbit_refused');
    }
  } catch (e) {
    d.log.warn({ server, err: msg(e) }, 'бэкап: сервер недоступен, пропуск');
    return fail(`Сервер недоступен: ${msg(e)}`, false, 'server_unreachable');
  }
  const unknownOutcome = async (detail: string) => {
    // команда на сервере могла выполниться: сверяем каталог копий и дописываем найденные
    let found: string;
    try {
      const n = await reconcileCopies(d, client, server, built.localDir);
      found = n ? ` Сверка каталога: найдено и записано копий ${n}.` : ' Сверка каталога: новых копий нет.';
    } catch (e) {
      found = ` Сверка каталога не удалась: ${msg(e)}.`;
    }
    fail(`исход неизвестен: ${detail}. Проверьте каталог ${built.localDir} на сервере.${found}`, true);
  };
  let dropSnapshot: (() => void) | undefined;
  if (scope === 'controller') {
    try {
      dropSnapshot = takeSnapshot(d.db, d.config.dataDir);
    } catch (e) {
      return fail(`не удалось снять снимок БД Orbit: ${msg(e)}`);
    }
  }
  try {
    const run = await client.executeTerminal(server, backupCommand(built), BACKUP_TERMINAL, BACKUP_TIMEOUT_MS);
    const out = parseOutcome(run);
    if (out.state === 'unknown') return await unknownOutcome(out.detail);
    if (out.state === 'failed') return fail(out.result.error ?? 'бэкап завершился с ошибкой');
    recordCopy(d, server, scope, level, out.result, built.localDir, rolesOf(built.job));
    finishProcedure(d.db, id, 'succeeded');
    const topic = built.job.telegram.thread_id;
    if (topic && (out.result.telegram?.topic_failed || out.result.telegram?.status === 'sent')) markTopic(d.db, topic, !!out.result.telegram.topic_failed);
    if (out.result.telegram?.status === 'failed') enqueue(d.db, 'backup.no_external', { server, level, file: out.result.file, error: out.result.telegram.error ?? '' });
    else if (getSetting(d.db, 'backup.notify_success') === '1') enqueue(d.db, 'backup.ok', { server, level, file: out.result.file, bytes: out.result.bytes, seconds: out.result.seconds });
  } catch (e) {
    // запрос оборвался (таймаут, обрыв): команда на сервере могла выполниться
    d.log.error({ server, err: msg(e) }, 'бэкап: запрос не выполнен');
    await unknownOutcome(msg(e));
  } finally {
    dropSnapshot?.();
  }
}

/**
 * Сверка каталога копий сервера после «исход неизвестен»: файлы <сервер>-<scope>-<уровень>-<UTC>.tar.gz.age, которых нет в backups,
 * дописываются (размер из stat, telegram_status неизвестен); записи этого каталога, чьих файлов уже нет (удалила ротация), помечаются удалёнными. Возвращает число дописанных. Ошибки терминала пробрасываются.
 */
export async function reconcileCopies(d: Pick<BackupDeps, 'db'>, client: TerminalClient, server: string, localDir: string): Promise<number> {
  const dir = localDir.replace(/\/+$/, '');
  // true только для пустого каталога: упавший cd не должен выглядеть как «копий нет»
  const cmd = `cd ${q(dir)} && { now=$(date +%s); for f in ${q(server)}-*.tar.gz.age; do [ -f "$f" ] && echo "$f $(stat -c '%s %Y' "$f") $now"; done; true; }`;
  // до чтения каталога: копия, записанная во время чтения, удалённой не считается
  const live = d.db.prepare('SELECT id, file FROM backups WHERE server = ? AND dir = ? AND deleted_at IS NULL').all(server, dir) as { id: number; file: string }[];
  const r = await client.executeTerminal(server, onHost(d.db, server, cmd), BACKUP_CHECK_TERMINAL, LABEL_TIMEOUT_MS);
  if (r.exitCode !== 0) throw new Error(`ls каталога копий: код выхода ${r.exitCode ?? 'неизвестен'}`);
  const known = new Set((d.db.prepare('SELECT file FROM backups WHERE server = ?').all(server) as { file: string }[]).map((x) => x.file));
  const listed = new Set<string>();
  let added = 0;
  for (const raw of r.lines) {
    const m = /^(\S+) (\d+) (\d+) (\d+)$/.exec(raw.replace(ANSI, '').trim());
    const f = m?.[1];
    if (f) listed.add(f);
    if (!m || !f || !/^(svc|ctl)-/.test(f.slice(server.length + 1)) || !f.startsWith(`${server}-`) || !FILE_PATTERN.test(f) || known.has(f)) continue;
    if (Number(m[4]) - Number(m[3]) < SETTLED_SECONDS) continue; // ещё пишется или только что дописан: следующая сверка
    const p = /^.+-(svc|ctl)-([a-z_]+)-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.tar\.gz\.age$/.exec(f);
    if (!p) continue;
    d.db.prepare(
      'INSERT INTO backups (server, scope, level, file, bytes, created_at, dir) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(server, p[1] === 'ctl' ? 'controller' : 'service', p[2], f, Number(m[2]), `${p[3]}-${p[4]}-${p[5]}T${p[6]}:${p[7]}:${p[8]}.000Z`, dir);
    added++;
  }
  for (const x of live) if (!listed.has(x.file)) d.db.prepare('UPDATE backups SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), x.id);
  return added;
}

/** После рестарта Orbit: сверка серверов, где бэкап был прерван (procedures backup.run в unknown без пометки reconciled). */
export async function reconcileInterrupted(d: BackupDeps): Promise<void> {
  const rows = d.db.prepare("SELECT id, details FROM procedures WHERE kind = 'backup.run' AND status = 'unknown' AND details NOT LIKE '%\"reconciled\"%'").all() as { id: number; details: string }[];
  if (!rows.length) return;
  const dir = (appliedTopology(d.db)?.backups?.local_dir ?? DEFAULT_LOCAL_DIR);
  let client: TerminalClient;
  try {
    client = await serviceClient(d);
  } catch (e) {
    d.log.warn({ err: msg(e) }, 'сверка прерванных бэкапов не выполнена');
    return;
  }
  for (const r of rows) {
    const { server } = JSON.parse(r.details) as { server: string };
    if (busy.has(server)) continue;
    try {
      const n = await reconcileCopies(d, client, server, dir);
      d.db.prepare("UPDATE procedures SET details = json_set(details, '$.reconciled', ?) WHERE id = ?").run(n, r.id);
    } catch (e) {
      d.log.warn({ server, err: msg(e) }, 'сверка прерванного бэкапа не выполнена, повтор при следующем запуске');
    }
  }
}

/** Роли в копии: первые два сегмента имён "модуль.роль.что" из задания. */
export const rolesOf = (job: { postgres: { name: string }[]; volumes: string[]; files: string[]; compare_files?: string[] }): string[] =>
  [...new Set([...job.postgres.map((x) => x.name), ...job.volumes, ...job.files, ...(job.compare_files ?? [])].map((n) => n.split('.').slice(0, 2).join('.')))];

function recordCopy(d: BackupDeps, server: string, scope: string, level: string, r: BackupResult, dir: string, roles: string[]) {
  const at = (d.now ?? (() => new Date()))().toISOString();
  d.db.prepare(
    'INSERT INTO backups (server, scope, level, file, bytes, sha256, created_at, telegram_status, telegram_error, dir, roles) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(server, scope, level, r.file ?? '', r.bytes ?? null, r.sha256 ?? null, at, r.telegram?.status ?? null, r.telegram?.error ?? null, dir.replace(/\/+$/, ''), JSON.stringify(roles));
  for (const f of r.pruned ?? []) d.db.prepare('UPDATE backups SET deleted_at = ? WHERE server = ? AND file = ? AND deleted_at IS NULL').run(at, server, f);
}
