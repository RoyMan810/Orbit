// Сборка задания бэкапа (ADR 0007, modules/backup/job.schema.json) и команды терминала для сервера.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ValidateFunction } from 'ajv';
import { parse } from 'yaml';
import { createAjv } from '../ajv.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles } from '../render/context.ts';
import { controllerParts } from './controller.ts';
import { publicKeys } from './key.ts';
import { topicId } from '../notifier/topics.ts';
import { getSetting } from '../setup/index.ts';
import type { Topology } from '../topology/types.ts';
import jobSchema from '../../../modules/backup/job.schema.json' with { type: 'json' };
import { hostCommand } from '../firewall/host.ts';
import { shellQuote as q } from '../util.ts';

export type Level = 'daily' | 'weekly' | 'monthly' | 'pre_update' | 'pre_restore' | 'manual';
export const DEFAULT_LOCAL_DIR = '/var/backups/orbit';
/** Имя копии: <сервер>-<scope>-<уровень>-<UTC>.tar.gz.age (scope svc|ctl); шаблон берётся из схемы задания. */
export const FILE_PATTERN = new RegExp((jobSchema.definitions.job.properties.file as { pattern: string }).pattern);

export const DEFAULT_KEEP = { daily: 7, weekly: 4, monthly: 3, pre_update: 3 };
const ajv = createAjv();
ajv.addSchema(jobSchema);
export const validateJob = ajv.getSchema('orbit-backup-job') as ValidateFunction;
export const validateResult = ajv.getSchema('orbit-backup-job#/definitions/result') as ValidateFunction;

export interface BackupJob {
  version: 1;
  mode: 'run' | 'verify' | 'restore' | 'put' | 'get';
  server: string;
  /** svc = данные сервисов, ctl = контроллер: входит в имя файла и в префикс ротации. */
  scope: 'svc' | 'ctl';
  level: Level;
  keep?: number;
  /** run: получатели age; svc = главный и служебный, ctl = только главный. */
  age_recipients?: string[];
  /** Имя копии операции; run: копия, которую ротация не удаляет. */
  file?: string;
  postgres: { name: string; container: string; database: string; user: string; verify_image?: string; verify_tables?: string[]; migrations_table?: string }[];
  volumes: string[];
  /** Данные для восстановления целиком (каталоги data, uploads). */
  files: string[];
  /** Файлы только для сравнения по хешу при restore (.env). */
  compare_files?: string[];
  stop?: string[];
  /** restore: остановленные контейнеры не запускать (их поднимет выкатка стека, откат обновления). */
  no_start?: boolean;
  /** Только задание контроллера (задача T4): команды до архивации. Модули сюда ничего не кладут. */
  pre?: string[];
  telegram: { enabled: boolean; chat_id?: string; thread_id?: number };
  /** verify, restore: одноразовая ссылка на ключ age. put, get: ссылка переноса копии. */
  key_url?: string;
  transfer_url?: string;
}

export interface BuiltBackup {
  job: BackupJob;
  /** Аргументы `-v <источник>:<внутри>[:ro]` для `docker compose run`. */
  mounts: string[];
  runDirectory: string;
  project: string;
  localDir: string;
  /** Пути принятых ролей: отсутствующий путь docker создал бы пустым каталогом в чужой установке, поэтому без них запуска нет. */
  expect: string[];
  /** Сервер-контроллер: periphery в контейнере, пути хоста проверяются в пространствах имён хоста. */
  onController: boolean;
}

export class BackupError extends Error {}

/** Уровень по дате контроллера: 1-го числа monthly, по понедельникам weekly, иначе daily. */
export const levelFor = (d: Date): 'daily' | 'weekly' | 'monthly' => (d.getDate() === 1 ? 'monthly' : d.getDay() === 1 ? 'weekly' : 'daily');

/** Сколько копий уровня хранить; pre_restore и manual считаются как pre_update. */
export function keepFor(t: Topology, level: Level): number {
  const r = t.backups?.retention;
  const key = level === 'daily' || level === 'weekly' || level === 'monthly' ? level : 'pre_update';
  // схема 0 не принимает, но в уже применённой топологии он мог остаться
  return Math.max(1, r?.[key] ?? DEFAULT_KEEP[key]);
}

/** Образ postgres роли из images.lock модуля: запись с image `postgres*` и role = роль, которой принадлежит БД; без неё verify не настраивается. */
function postgresImage(registry: ModuleRegistry, moduleId: string, role: string): string | undefined {
  const rel = registry.get(moduleId)?.images;
  if (!rel) return undefined;
  const lock = parse(readFileSync(join(registry.dirOf(moduleId), rel), 'utf8')) as { images?: { image: string; tag: string; digest: string; role?: string }[] };
  const e = lock.images?.find((i) => i.image.startsWith('postgres') && i.role === role);
  return e ? `${e.image}:${e.tag}@${e.digest}` : undefined;
}

const fileName = (p: string) => p.replace(/^\.+/, '').replace(/[^A-Za-z0-9._-]+/g, '_').toLowerCase();

/** Задание `run`: scope service из манифестов ролей сервера, scope controller (ctl) из состава контроллера (controller.ts). ca: у Orbit свой корневой сертификат. */
export function buildJob(db: Db, t: Topology, registry: ModuleRegistry, server: string, level: Level, extra: { pre?: string[]; scope?: 'service' | 'controller'; ca?: boolean; kmImage?: string; protect?: string; noData?: boolean } = {}): BuiltBackup {
  const roles = placedRoles(t, registry).filter((p) => p.server.id === server);
  const own = roles.find((p) => p.name === 'backup' && p.moduleId && p.role.stack);
  if (!own?.role.stack) throw new BackupError(`На сервере "${server}" нет роли backup`);
  const keys = publicKeys(db);
  if (!keys) throw new BackupError('нет ключа бэкапов: создайте его на экране Настройки или в мастере');

  const job: BackupJob = { version: 1, mode: 'run', server, scope: extra.scope === 'controller' ? 'ctl' : 'svc', level, keep: keepFor(t, level), age_recipients: extra.scope === 'controller' ? [keys.main] : [keys.main, keys.service], postgres: [], volumes: [], files: [], telegram: { enabled: false } };
  const mounts: string[] = [];
  const compare: string[] = [];
  const expect: string[] = [];
  const controller = extra.scope === 'controller';
  if (controller) {
    if (!t.servers.find((s) => s.id === server)?.roles.includes('controller')) throw new BackupError(`Сервер "${server}" не контроллер`);
    if (!extra.kmImage) throw new BackupError('не задан образ km (komodo-cli) версии работающего Core');
    const c = controllerParts(t, registry, server, extra.ca ?? !!process.env.NODE_EXTRA_CA_CERTS, extra.kmImage);
    for (const v of c.volumes) { job.volumes.push(v.name); mounts.push(`${v.volume}:/backup/volumes/${v.name}:ro`); }
    for (const f of c.files) { job.files.push(f.name); mounts.push(`${f.path}:/backup/files/${f.name}:ro`); }
    job.pre = c.pre;
  }
  // у контроллера данные сервисов идут отдельным заданием svc
  for (const p of controller ? [] : roles) {
    const b = p.role.backup;
    if (!b || !p.moduleId) continue;
    const prefix = `${p.moduleId}.${p.name}`;
    for (const pg of b.postgres ?? []) {
      const verify_image = pg.image ?? postgresImage(registry, p.moduleId, p.name);
      job.postgres.push({ name: `${prefix}.${pg.name}`, container: pg.container, database: pg.database, user: pg.user, ...(verify_image ? { verify_image } : {}), ...(pg.verify_tables ? { verify_tables: pg.verify_tables } : {}), ...(pg.migrations_table ? { migrations_table: pg.migrations_table } : {}) });
    }
    for (const v of b.volumes ?? []) {
      const name = `${prefix}.${v}`;
      job.volumes.push(name);
      mounts.push(`${v}:/backup/volumes/${name}:ro`);
    }
    for (const [list, into] of [[b.files, job.files], [b.compare_files, compare]] as const) {
      for (const f of list ?? []) {
        if (f.startsWith('/') || f.split('/').includes('..')) throw new BackupError(`Путь файла бэкапа "${f}" в манифесте ${p.moduleId}/${p.name} должен быть относительным без ..`);
        if (!p.role.stack) throw new BackupError(`У роли ${p.moduleId}/${p.name} есть файлы бэкапа, но нет стека`);
        const name = `${prefix}.${fileName(f)}`;
        into.push(name);
        const path = b.paths?.[f] ?? `${p.role.stack.run_directory}/${f}`;
        if (b.paths) expect.push(path);
        mounts.push(`${path}:/backup/files/${name}:ro`);
      }
    }
  }
  if (compare.length) job.compare_files = compare;
  // noData: put и get передают готовый файл, на контроллере данных сервисов может не быть
  if (!extra.noData && !controller && !job.postgres.length && !job.volumes.length && !job.files.length && !compare.length) throw new BackupError(`На сервере "${server}" нет данных сервисов для бэкапа`);
  if (extra.pre?.length) job.pre = [...(job.pre ?? []), ...extra.pre];

  if (extra.protect) job.file = extra.protect;

  const tg = t.backups?.telegram ?? true;
  const chat = getSetting(db, 'telegram.chat_id');
  const topic = topicId(db, 'backups');
  job.telegram = tg && chat ? { enabled: true, chat_id: chat, ...(topic ? { thread_id: topic } : {}) } : { enabled: false };

  const localDir = t.backups?.local_dir ?? DEFAULT_LOCAL_DIR;
  mounts.push(`${localDir}:/archive`);
  if (!validateJob(job)) throw new BackupError(`Задание бэкапа не прошло проверку: ${ajv.errorsText(validateJob.errors)}`);
  return { job, mounts, runDirectory: own.role.stack.run_directory, project: own.role.stack.project_name, localDir, expect, onController: !!t.servers.find((s) => s.id === server)?.roles.includes('controller') };
}

/** Полная команда терминала. Без пайпа после неё: код выхода должен дойти до маркера Komodo (стенд S1). */
export function backupCommand(b: BuiltBackup): string {
  const v = b.mounts.map((m) => `-v ${q(m)}`).join(' ');
  const payload = Buffer.from(JSON.stringify(b.job), 'utf8').toString('base64');
  const check = b.expect.filter((p) => b.mounts.some((m) => m.startsWith(`${p}:`)))
    .map((p) => `[ -e ${q(p)} ] || { echo ${q(JSON.stringify({ ok: false, mode: b.job.mode, error: `нет пути ${p}: установка изменилась, повторите обнаружение` }))}; exit 1; }`).join('\n');
  return `${check && `{ ${hostCommand(check, b.onController)}; } && `}cd ${q(b.runDirectory)} && docker compose -p ${q(b.project)} --env-file .env run --rm -T ${v} --entrypoint /usr/local/bin/orbit-backup backup-run ${b.job.mode} ${payload}`;
}

/**
 * Метка orbit.backup.sha256 образа, на который ссылается backup-run в compose сервера: именно его возьмёт `run` (pull_policy: never).
 * У работающего контейнера backup читать нельзя: после неудачного деплоя он остаётся на прежнем образе, а compose уже новый.
 * Образа нет на сервере: ненулевой код выхода.
 */
export const labelCommand = (b: Pick<BuiltBackup, 'runDirectory' | 'project'>) =>
  `cd ${q(b.runDirectory)} && img=$(docker compose -p ${q(b.project)} --env-file .env --profile run config --images backup-run) && docker image inspect -f '{{index .Config.Labels "orbit.backup.sha256"}}' "$img"`;
