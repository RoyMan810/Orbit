// Операции контейнера бэкапа кроме run: verify, restore, put, get. Общая сборка задания, проверка образа и запуск через терминал.
import type { Config } from '../config.ts';
import { placedRoles } from '../render/context.ts';
import { backupCommand, buildJob, BackupError, labelCommand, validateJob, type BackupJob, type BuiltBackup } from './job.ts';
import { parseOutcome, type Outcome } from './result.ts';
import { appliedTopology, BACKUP_TERMINAL, expectedLabel, serviceClient, tryLock, type BackupDeps } from './run.ts';
import { issueToken, revokeToken, tokenUrl } from './tokens.ts';
import { msg } from '../util.ts';

export interface OpsDeps extends Omit<BackupDeps, 'config'> {
  config: Pick<Config, 'secretsDir' | 'komodoUrl' | 'orbitDomain' | 'dataDir'>;
}
export type OpMode = 'verify' | 'restore' | 'put' | 'get';

const OP_TIMEOUT_MS = 30 * 60_000;
const LABEL_TIMEOUT_MS = 2 * 60_000;
/** Чем занят сервер: попадает в отказ копии по расписанию. */
const BUSY_REASON: Record<OpMode, string> = { verify: 'идёт проверка копии', restore: 'идёт восстановление', put: 'идёт перенос копии', get: 'идёт перенос копии' };
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export interface OpSpec {
  server: string;
  mode: OpMode;
  file: string;
  /** Каталог копий на сервере (/archive); по умолчанию local_dir топологии. */
  dir?: string;
  /** Роли копии ("модуль.роль"): restore и verify берут из задания только их. */
  roles?: string[];
  /** put: загрузка (upload), get: скачивание (transfer); токены выпускает runOp. */
  token?: { kind: 'upload' | 'transfer'; sha256?: string };
  procedure?: number;
  /** Замок сервера уже у вызывающего (процедура держит его целиком, например восстановление): runOp его не берёт и не отпускает. */
  locked?: boolean;
  /** restore: остановленные контейнеры не запускать (откат обновления: стек выкатывается с прежним образом). */
  noStart?: boolean;
}

/** Задание операции: данные ролей из манифестов, но под операцию: verify и restore с ключом по ссылке, put и get без данных. */
export function buildOp(d: OpsDeps, spec: OpSpec, urls: { key?: string; transfer?: string }): BuiltBackup {
  const t = appliedTopology(d.db);
  if (!t) throw new BackupError('топология ещё не применена');
  const base = buildJob(d.db, t, d.registry, spec.server, 'manual', { noData: spec.mode === 'put' || spec.mode === 'get' });
  const archiveMount = `${(spec.dir ?? base.localDir).replace(/\/+$/, '')}:/archive`;
  const inRoles = (name: string) => !spec.roles || spec.roles.some((r) => name.startsWith(`${r}.`));
  const job: BackupJob = {
    ...base.job, mode: spec.mode, file: spec.file, telegram: { enabled: false },
    postgres: base.job.postgres.filter((x) => inRoles(x.name)), volumes: base.job.volumes.filter(inRoles), files: base.job.files.filter(inRoles),
    compare_files: (base.job.compare_files ?? []).filter(inRoles),
  };
  delete job.age_recipients;
  delete job.keep;
  delete job.pre;
  const mountName = (m: string) => /:\/backup\/(?:volumes|files)\/([^:]+)/.exec(m)?.[1] ?? '';
  let mounts = base.mounts.filter((m) => /:\/backup\/(volumes|files)\//.test(m) && inRoles(mountName(m)));
  if (spec.mode === 'put' || spec.mode === 'get') {
    Object.assign(job, { postgres: [], volumes: [], files: [], compare_files: [] });
    mounts = [];
    job.transfer_url = urls.transfer;
  } else if (spec.mode === 'verify') {
    Object.assign(job, { volumes: [], files: [], compare_files: [] });
    mounts = [];
    job.postgres = job.postgres.filter((x) => x.verify_image);
    job.key_url = urls.key;
  } else {
    // restore: тома и files (каталоги данных) пишутся, compare_files (.env) только читаются; останавливаются контейнеры из манифестов выбранных ролей
    const writable = new Set([...job.volumes, ...job.files]);
    mounts = mounts.map((m) => (writable.has(mountName(m)) ? m.replace(/:ro$/, '') : m));
    if (spec.noStart) job.no_start = true;
    job.stop = placedRoles(t, d.registry).filter((p) => p.server.id === spec.server && p.moduleId && inRoles(`${p.moduleId}.${p.name}.`)).flatMap((p) => p.role.backup?.stop ?? []);
    job.key_url = urls.key;
  }
  if (!validateJob(job)) throw new BackupError(`Задание операции не прошло проверку: ${validateJob.errors?.map((e) => `${e.instancePath} ${e.message}`).join('; ')}`);
  return { ...base, job, mounts: [...mounts, archiveMount] };
}

/**
 * Выполняет операцию на сервере под замком сервера: проверка метки образа, одноразовые токены, терминал, разбор итога.
 * BackupError: отказ до запуска (замок занят, образ не тот, сервер недоступен). Обрыв терминала даёт Outcome unknown.
 */
export async function runOp(d: OpsDeps, spec: OpSpec): Promise<Outcome> {
  const t = appliedTopology(d.db);
  if (!t) throw new BackupError('топология ещё не применена');
  const domain = d.config.orbitDomain;
  if (!domain) throw new BackupError('ORBIT_DOMAIN не задан: у контроллера нет адреса для одноразовых ссылок');
  const unlock = spec.locked ? () => undefined : tryLock(spec.server, BUSY_REASON[spec.mode]);
  if (!unlock) throw new BackupError(`на сервере "${spec.server}" уже выполняется бэкап или другая операция с копиями`);
  const tokens: string[] = [];
  try {
    const urls: { key?: string; transfer?: string } = {};
    const issue = (kind: 'key' | 'upload' | 'transfer', extra: { sha256?: string } = {}) => {
      const tk = issueToken({ kind, server: spec.server, procedure: spec.procedure, file: spec.file, ...extra });
      tokens.push(tk);
      return tokenUrl(domain, kind, tk);
    };
    if (spec.mode === 'verify' || spec.mode === 'restore') urls.key = issue('key');
    if (spec.token) urls.transfer = issue(spec.token.kind, { sha256: spec.token.sha256 });
    const built = buildOp(d, spec, urls);
    const client = await serviceClient(d);
    const expected = expectedLabel(t, d.registry, spec.server);
    if (!expected) throw new BackupError('у стека backup нет образа orbit-backup с тегом');
    let actual: string | undefined;
    try {
      const l = await client.executeTerminal(spec.server, labelCommand(built), BACKUP_TERMINAL, LABEL_TIMEOUT_MS);
      actual = l.exitCode === 0 ? l.lines.map((x) => x.replace(ANSI, '').trim()).filter((x) => /^[0-9a-f]{64}$/.test(x)).at(-1) : undefined;
    } catch (e) {
      throw new BackupError(`Сервер недоступен: ${msg(e)}`);
    }
    if (!actual?.startsWith(expected)) throw new BackupError(!actual ? 'стек backup не развёрнут на сервере, образ бэкапа не скачан или у него нет метки: примените план' : 'образ бэкапа на сервере не совпадает с модулем: примените план для обновления образа');
    try {
      return parseOutcome(await client.executeTerminal(spec.server, backupCommand(built), BACKUP_TERMINAL, OP_TIMEOUT_MS));
    } catch (e) {
      return { state: 'unknown', detail: msg(e) };
    }
  } finally {
    tokens.forEach(revokeToken);
    unlock();
  }
}
