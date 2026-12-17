// Восстановление контроллера из бэкапа через мастер (ТЗ 14.2, 16.1, A12; порядок проверен на стенде M6, S4 и S7).
// Orbit проверяет архив, строит план и по подтверждению запускает на хосте скрипт controller-restore.sh отдельным юнитом systemd.
// Приватный ключ age живёт только в памяти процесса на время расшифровки: не в логах, не в журнале, не в файлах и не в ответах.
// Расшифрованный архив содержит открытые секреты: каталог 700, файлы 600, удаляется в любом исходе.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebStream } from 'node:stream/web';
import { Decrypter } from 'age-encryption';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { controllerParts, KM_IMAGE } from '../backup/controller.ts';
import { BackupError, FILE_PATTERN } from '../backup/job.ts';
import { SECRET_RE } from '../backup/key.ts';
import { appliedTopology } from '../backup/run.ts';
import { MAX_TRANSFER_BYTES, receiveFile, transferDir } from '../backup/transfer.ts';
import { hostCommand } from '../firewall/host.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';

/** Каталог восстановления внутри dataDir Orbit; на хосте это HOST_RESTORE_DIR (dataDir смонтирован на /opt/orbit/orbit/data). */
export const RESTORE_SUBDIR = 'restore';
export const HOST_RESTORE_DIR = '/opt/orbit/orbit/data/restore';
export const RESTORE_UNIT = 'orbit-restore';
const SCRIPT = resolve(import.meta.dirname, 'controller-restore.sh');
const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../migrations');
const FIXED_FILES = new Set(['komodo.config', 'orbit.secrets', 'orbit.ca', 'orbit.data']);

export class RestoreRefusal extends BackupError {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const restoreDir = (config: Pick<Config, 'dataDir'>) => join(config.dataDir, RESTORE_SUBDIR);

// ---------------------------------------------------------------- счётчики km
/**
 * Строки km «Backed up N items [Коллекция]» и «Restored N items [Коллекция]» в одном виде «N хвост» (после снятия ANSI).
 * Формат «Restored» проверен на стенде только по тексту ТЗ (S3: «Restored N items»); хвост после items сравнивается как есть.
 * Тот же разбор делает controller-restore.sh (sed), результаты обязаны совпадать.
 */
export function normalizeKmCounts(lines: string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    // eslint-disable-next-line no-control-regex
    const m = raw.replace(/\x1b\[[0-9;]*m/g, '').match(/^.*(?:Restored|Backed up) (\d+) items?(.*)$/);
    if (m) out.push(`${m[1]} ${m[2]}`.replace(/\s+/g, ' ').trim());
  }
  return out.sort();
}

// ---------------------------------------------------------------- расшифровка и распаковка
/** Расшифровка age потоком и распаковка tar.gz в out (700). Ключ не сохраняется. */
export async function extractArchive(file: string, privateKey: string, out: string): Promise<void> {
  if (!SECRET_RE.test(privateKey.trim())) throw new RestoreRefusal('bad_key', 'Это не похоже на приватный ключ age (AGE-SECRET-KEY-1…).');
  await mkdir(out, { recursive: true, mode: 0o700 });
  await chmod(out, 0o700);
  const dec = new Decrypter();
  dec.addIdentity(privateKey.trim());
  let plain: WebStream<Uint8Array>;
  const input = createReadStream(file);
  try {
    plain = (await dec.decrypt(Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>)) as unknown as WebStream<Uint8Array>;
  } catch {
    input.destroy();
    throw new RestoreRefusal('wrong_key', 'Ключ не подходит к этому файлу или файл повреждён.');
  }
  // GNU tar по умолчанию не пишет по абсолютным путям и с ..; владельца не меняем (uid Orbit)
  const tar = spawn('tar', ['-xzf', '-', '--no-same-owner', '-p'], { cwd: out, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  tar.stderr.on('data', (c: Buffer) => { if (stderr.length < 500) stderr += c.toString(); });
  const exited = new Promise<number | null>((res, rej) => { tar.on('error', rej); tar.on('close', res); });
  exited.catch(() => undefined);
  try {
    await pipeline(Readable.fromWeb(plain), tar.stdin);
  } catch (e) {
    input.destroy();
    tar.kill();
    await exited.catch(() => undefined);
    throw new RestoreRefusal('corrupt', `Не удалось расшифровать или распаковать архив: ${msg(e)}`);
  }
  const code = await exited.catch((e: unknown) => { throw new RestoreRefusal('no_tar', `tar не запустился: ${msg(e)}`); });
  if (code !== 0) throw new RestoreRefusal('corrupt', `Не удалось распаковать архив: ${stderr.trim().slice(0, 200)}`);
}

// ---------------------------------------------------------------- проверка состава
export interface ArchiveInfo {
  file: string;
  /** Версия Komodo из compose.env архива. */
  komodoVersion: string;
  hasKeys: boolean;
  hasCa: boolean;
  /** Стеки из архива: роль, каталог на хосте, имя в архиве. */
  entries: { role: 'ingress' | 'monitoring'; path: string; name: string }[];
  /** Счётчики km из manifest.json в нормализованном виде. */
  kmExpect: string[];
  komodoHostMatches: boolean;
  warnings: string[];
}

const komodoTag = () => KM_IMAGE.match(/komodo-cli:([^@]+)@/)![1];
const envValue = (env: string, key: string): string | undefined => env.match(new RegExp(`^${key}=(?:"([^"\\n]*)"|([^\\s#]*))`, 'm'))?.slice(1).find((x) => x !== undefined);
const nonEmptyDir = (p: string) => existsSync(p) && statSync(p).isDirectory() && readdirSync(p).length > 0;

/** Проверка распакованного архива (out/backup) до любых изменений. Бросает RestoreRefusal. */
export function checkArchive(out: string, file: string, config: Pick<Config, 'komodoPublicUrl'>, registry: ModuleRegistry): ArchiveInfo {
  const src = join(out, 'backup');
  const refuse = (code: string, m: string): never => { throw new RestoreRefusal(code, m); };
  if (!existsSync(src)) refuse('not_controller', 'В архиве нет каталога backup/: это не копия Orbit.');
  let manifest: { scope?: string; km_backed_up?: unknown };
  try {
    manifest = (JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf8')) ?? {}) as typeof manifest;
  } catch {
    return refuse('no_manifest', 'В архиве нет читаемого manifest.json.');
  }
  if (manifest.scope !== 'ctl') refuse('wrong_scope', 'Это копия сервиса, а не контроллера (scope не ctl). Она восстанавливается на экране Бэкапы.');
  // дамп km: каталог km/<время>/ с файлами .gz
  const kmDir = join(src, 'km');
  const dumps = existsSync(kmDir) ? readdirSync(kmDir).filter((d) => statSync(join(kmDir, d)).isDirectory() && readdirSync(join(kmDir, d)).some((f) => f.endsWith('.gz'))) : [];
  if (!dumps.length) refuse('no_dump', 'В архиве нет дампа БД Komodo (km/<время>/*.gz).');
  const conf = join(src, 'files/komodo.config');
  let env: string;
  try {
    env = readFileSync(join(conf, 'compose.env'), 'utf8');
  } catch {
    return refuse('no_komodo_config', 'В архиве нет compose.env Komodo.');
  }
  for (const s of ['db-password', 'jwt-secret', 'webhook-secret']) {
    if (!existsSync(join(conf, 'secrets', s))) refuse('no_komodo_secrets', `В архиве нет секрета Komodo ${s}: копия сделана старой версией Orbit, восстановление невозможно.`);
  }
  const dbFile = join(src, 'files/orbit.data/orbit.db');
  if (!existsSync(dbFile)) refuse('no_orbit_db', 'В архиве нет снимка хранилища Orbit (orbit.db).');
  if (!existsSync(join(src, 'files/orbit.secrets'))) refuse('no_orbit_secrets', 'В архиве нет секретов Orbit.');
  const version = envValue(env, 'COMPOSE_KOMODO_IMAGE_TAG');
  if (!version) return refuse('no_version', 'В compose.env архива нет версии Komodo.');
  if (version !== komodoTag()) refuse('komodo_version', `Версия Komodo в архиве (${version}) не совпадает с установленной (${komodoTag()}). Установите контроллер той версии Orbit, которой сделана копия.`);

  const warnings: string[] = [];
  const hasKeys = nonEmptyDir(join(src, 'volumes/komodo.keys'));
  if (!hasKeys) warnings.push('В архиве нет ключей Komodo (том keys): серверы придётся подключить заново, после восстановления интерфейс покажет команду для каждого.');
  const host = new URL(config.komodoPublicUrl).host;
  const komodoHostMatches = (envValue(env, 'KOMODO_HOST') ?? '').replace(/^https?:\/\//, '') === host;
  if (!komodoHostMatches) warnings.push(`Домен Komodo в архиве (${envValue(env, 'KOMODO_HOST') ?? 'не указан'}) отличается от установленного (${host}): агенты серверов не найдут Core, пока домен не совпадёт.`);

  // целостность и версия схемы SQLite: Orbit стартует с этой базой
  const check = new DatabaseSync(dbFile, { readOnly: true });
  let topology: ReturnType<typeof appliedTopology> = null;
  try {
    if ((check.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') refuse('orbit_db_corrupt', 'Снимок хранилища Orbit повреждён.');
    const known = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.+\.sql$/.test(f)).length;
    if ((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version > known) refuse('orbit_db_newer', 'Копия сделана более новой версией Orbit, чем установленная.');
    try { topology = appliedTopology(check as Db); } catch { /* применённой топологии ещё не было */ }
  } finally {
    check.close();
  }

  // стеки ingress и Gatus: те же каталоги, что собирал бэкап (controllerParts по применённой топологии из архива)
  const entries: ArchiveInfo['entries'] = [];
  const ctl = topology?.servers.find((s) => s.roles.includes('controller'));
  if (topology && ctl) {
    const parts = controllerParts(topology, registry, ctl.id, existsSync(join(src, 'files/orbit.ca')));
    for (const f of parts.files) {
      if (FIXED_FILES.has(f.name) || !existsSync(join(src, 'files', f.name))) continue;
      entries.push({ role: f.name.endsWith('.ingress') ? 'ingress' : 'monitoring', path: f.path, name: f.name });
    }
  }
  if (!entries.some((e) => e.role === 'ingress')) warnings.push('В архиве нет стека ingress: ingress восстановленной топологии вернёт обычный план.');
  const kmExpect = normalizeKmCounts(Array.isArray(manifest.km_backed_up) ? (manifest.km_backed_up as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  if (!kmExpect.length) warnings.push('В manifest.json нет счётчиков km: сверка числа восстановленных записей невозможна, проверяется только вывод km на ошибки.');
  return { file, komodoVersion: version, hasKeys, hasCa: existsSync(join(src, 'files/orbit.ca')), entries, kmExpect, komodoHostMatches, warnings };
}

export interface RestorePlan {
  file: string;
  komodoVersion: string;
  hasKeys: boolean;
  /** Что будет заменено на этом контроллере. */
  replaced: string[];
  warnings: string[];
  dangerous: string;
}

export function buildPlan(info: ArchiveInfo): RestorePlan {
  const names = (role: string) => info.entries.filter((e) => e.role === role).map((e) => e.path);
  return {
    file: info.file,
    komodoVersion: info.komodoVersion,
    hasKeys: info.hasKeys,
    replaced: [
      'БД Komodo: все данные установщика удаляются (docker compose down -v), загружается дамп из архива',
      info.hasKeys ? 'Ключи Core и periphery (том keys): серверы переподключатся сами' : 'Ключи Komodo не возвращаются: создадутся новые, серверы подключаются заново',
      'Окружение и секреты Komodo (compose.env, secrets): пароли и ключ входа заменяются прежними',
      'Хранилище Orbit (orbit.db) и секреты Orbit (в том числе ключ бэкапов): Orbit перезапустится, вход прежней учётной записью',
      ...(names('ingress').length ? [`Ingress: ${names('ingress').join(', ')} (ingress установщика останавливается)`] : []),
      ...(names('monitoring').length ? [`Gatus: ${names('monitoring').join(', ')}`] : []),
    ],
    warnings: info.warnings,
    dangerous: 'Текущая установка будет заменена данными из копии. Откат невозможен.',
  };
}

// ---------------------------------------------------------------- запуск на хосте
export interface RestoreResult {
  state: 'running' | 'ok' | 'failed';
  started: string;
  updated: string;
  steps: { step: string; ok: boolean; at: string; error?: string }[];
  error: string | null;
}

export async function readResult(config: Pick<Config, 'dataDir'>): Promise<RestoreResult | null> {
  try {
    return JSON.parse(await readFile(join(restoreDir(config), 'result.json'), 'utf8')) as RestoreResult;
  } catch {
    return null;
  }
}

/** Клиент терминала Komodo: по паролю временной учётной записи установщика (служебного ключа Orbit до мастера ещё нет). */
export type TerminalClient = Pick<StackApi, 'executeTerminal'>;

/**
 * Кладёт скрипт и данные в каталог восстановления и запускает юнит. Файлы пишутся до запуска; result.json с state running создаёт Orbit,
 * чтобы перезапуск Orbit до первой записи скрипта не принял каталог за брошенный.
 * Повторный вызов при активном юните ничего не запускает (`systemctl is-active`).
 */
export async function launchRestore(config: Pick<Config, 'dataDir' | 'controller'>, info: ArchiveInfo, client: TerminalClient): Promise<void> {
  if (!config.controller) throw new RestoreRefusal('no_controller', 'Orbit не знает имя сервера контроллера (ORBIT_CONTROLLER_SERVER): запустите его установщиком.');
  const dir = restoreDir(config);
  await copyFile(SCRIPT, join(dir, 'controller-restore.sh'));
  await chmod(join(dir, 'controller-restore.sh'), 0o700);
  const w = (name: string, data: string) => writeFile(join(dir, name), data, { mode: 0o600 });
  await w('restore.env', `KM_IMAGE='${KM_IMAGE}'\nHAS_KEYS=${info.hasKeys ? 1 : 0}\n`);
  await w('km-expect.txt', info.kmExpect.map((l) => `${l}\n`).join(''));
  await w('entries.tsv', info.entries.map((e) => `${e.role}\t${e.path}\t${e.name}\n`).join(''));
  const now = new Date().toISOString();
  await w('result.json', JSON.stringify({ state: 'running', started: now, updated: now, steps: [], error: null }));
  await chmod(join(dir, 'result.json'), 0o644);
  // отдельный юнит: переживает остановку Core, periphery и Orbit (стенд S7)
  const script = [
    `systemctl is-active --quiet ${RESTORE_UNIT} && { echo "юнит ${RESTORE_UNIT} уже работает"; exit 0; }`,
    `systemd-run --unit ${RESTORE_UNIT} --collect /bin/bash ${HOST_RESTORE_DIR}/controller-restore.sh ${HOST_RESTORE_DIR}`,
  ].join('\n');
  const r = await client.executeTerminal(config.controller.serverName, hostCommand(script, true), 'orbit-restore', 60_000);
  if (r.exitCode !== 0) throw new RestoreRefusal('launch_failed', r.exitCode === null ? 'Исход запуска неизвестен: проверьте статус восстановления.' : `Не удалось запустить юнит восстановления (код ${r.exitCode}).`);
}

/** Удаляет каталог восстановления и загруженный файл копии (в них открытые секреты). */
export async function cleanupRestore(config: Pick<Config, 'dataDir'>): Promise<void> {
  await rm(restoreDir(config), { recursive: true, force: true });
  const transfer = join(config.dataDir, 'transfer');
  for (const f of await readdir(transfer).catch(() => [] as string[])) {
    if (FILE_PATTERN.test(f) && f.includes('-ctl-')) await rm(join(transfer, f), { force: true });
  }
}

export interface LastRestore {
  at: string;
  state: 'ok' | 'failed';
  error: string | null;
  steps: RestoreResult['steps'];
  hasKeys: boolean;
}

const getSetting = (db: Db, key: string) => (db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
const setSetting = (db: Db, key: string, value: string) => db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, new Date().toISOString());

/**
 * После перезапуска Orbit (а также по таймеру, пока юнит работает): итог из result.json в журнал и настройку restore.last, затем удаление
 * временных данных. state running оставляет всё как есть; каталог без result.json (мастер оборван до запуска) удаляется.
 * Возвращает true, пока восстановление ещё не завершено.
 */
export async function finalizeRestore(db: Db, config: Pick<Config, 'dataDir'>, hasKeys?: boolean): Promise<boolean> {
  if (!existsSync(restoreDir(config))) return false;
  const r = await readResult(config);
  if (!r) {
    await cleanupRestore(config);
    return false;
  }
  if (r.state === 'running') return true;
  prepared = null; // каталог будет удалён: повторный apply без новой проверки невозможен
  const env = await readFile(join(restoreDir(config), 'restore.env'), 'utf8').catch(() => '');
  const keys = hasKeys ?? /^HAS_KEYS=1$/m.test(env);
  const id = startProcedure(db, 'controller.restore', 'setup', { steps: r.steps, has_keys: keys });
  finishProcedure(db, id, r.state === 'ok' ? 'succeeded' : 'failed', r.error ?? undefined);
  addRevision(db, 'setup', r.state === 'ok' ? 'Контроллер восстановлен из бэкапа' : 'Восстановление контроллера из бэкапа не удалось', { state: r.state, error: r.error });
  setSetting(db, 'restore.last', JSON.stringify({ at: r.updated, state: r.state, error: r.error, steps: r.steps, hasKeys: keys } satisfies LastRestore));
  await cleanupRestore(config);
  return false;
}

/** Фоновая сверка: пока юнит работает, каждые 5 с проверяет итог. */
export function startRestoreWatcher(db: Db, config: Pick<Config, 'dataDir'>, log: { warn(o: object, m: string): void }): { stop(): void } {
  const tick = () => void finalizeRestore(db, config).catch((e: unknown) => log.warn({ err: msg(e) }, 'сверка восстановления контроллера'));
  tick();
  const timer = setInterval(tick, 5000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

// ---------------------------------------------------------------- маршруты мастера
export interface RestoreRouteDeps {
  config: Config;
  db: Db;
  registry: ModuleRegistry;
  /** Терминал Komodo от имени временной учётной записи установщика. */
  terminal(): Promise<TerminalClient>;
  /** Шаг 2 мастера уже начат: учётная запись установщика сменилась, восстановление недоступно. */
  wizardStarted(): boolean;
}

let prepared: ArchiveInfo | null = null;

export function registerControllerRestore(app: FastifyInstance, d: RestoreRouteDeps) {
  const err = (reply: FastifyReply, status: number, error: string, message: string) => reply.code(status).send({ error, message });
  const noStore = { 'Cache-Control': 'no-store' };
  const refusal = (reply: FastifyReply, e: unknown) => {
    if (e instanceof RestoreRefusal) return err(reply, 422, e.code, e.message);
    if (e instanceof BackupError) return err(reply, 422, 'upload_failed', e.message);
    return err(reply, 500, 'restore_failed', msg(e));
  };

  void app.register(async (sub) => {
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    // загрузка файла копии контроллера потоком на диск (предел и проверка как у receiveFile)
    sub.put<{ Querystring: { name?: string } }>('/api/setup/restore/upload', { bodyLimit: MAX_TRANSFER_BYTES }, async (request, reply) => {
      const name = request.query.name ?? '';
      if (d.wizardStarted()) return err(reply, 409, 'wizard_started', 'Мастер уже создал администратора: восстановление возможно только на чистой установке.');
      if (!name.includes('-ctl-')) return err(reply, 422, 'wrong_scope', 'Нужна копия контроллера: в имени файла должно быть «-ctl-».');
      try {
        const row = await receiveFile({ db: d.db, config: d.config }, request.body as Readable, name, 'upload');
        d.db.prepare('DELETE FROM transfers WHERE id = ?').run(row.id); // запись не нужна: файл удаляется после распаковки
        return reply.code(201).send({ file: row.file, bytes: row.bytes });
      } catch (e) {
        return refusal(reply, e);
      }
    });
  });

  // проверка: расшифровка, распаковка, состав, план. Ключ только в теле запроса (тело не логируется).
  app.post<{ Body: { file: string; key: string } }>(
    '/api/setup/restore/inspect',
    { schema: { body: { type: 'object', required: ['file', 'key'], additionalProperties: false, properties: { file: { type: 'string', maxLength: 255 }, key: { type: 'string', minLength: 1, maxLength: 256 } } } } },
    async (request, reply) => {
      const { file, key } = request.body;
      if (d.wizardStarted()) return err(reply, 409, 'wizard_started', 'Мастер уже создал администратора: восстановление возможно только на чистой установке.');
      if (!FILE_PATTERN.test(file) || !file.includes('-ctl-')) return err(reply, 422, 'bad_name', 'Имя файла не соответствует шаблону копии контроллера.');
      prepared = null;
      const src = join(transferDir(d), file);
      try {
        if ((await readResult(d.config))?.state === 'running') return err(reply, 409, 'restore_running', 'Восстановление уже выполняется.');
        await rm(restoreDir(d.config), { recursive: true, force: true }); // файл копии в каталоге передачи не трогаем
        await mkdir(restoreDir(d.config), { recursive: true, mode: 0o700 });
        await chmod(restoreDir(d.config), 0o700);
        await extractArchive(src, key, restoreDir(d.config));
        await rm(src, { force: true, maxRetries: 5, retryDelay: 50 }); // зашифрованный файл больше не нужен
        // распаковка пишет backup/ прямо в каталог восстановления
        const info = checkArchive(restoreDir(d.config), file, d.config, d.registry);
        prepared = info;
        return reply.headers(noStore).send(buildPlan(info));
      } catch (e) {
        // неверный ключ: файл остаётся, чтобы не загружать сотни МБ заново; остальные сбои убирают всё
        if (e instanceof RestoreRefusal && (e.code === 'wrong_key' || e.code === 'bad_key')) await rm(restoreDir(d.config), { recursive: true, force: true }).catch(() => undefined);
        else await cleanupRestore(d.config).catch(() => undefined);
        if (!(e instanceof RestoreRefusal)) request.log.error({ err: (e as Error).name }, 'мастер: проверка копии контроллера');
        return refusal(reply, e);
      }
    },
  );

  app.post<{ Body: { confirm_dangerous: boolean } }>(
    '/api/setup/restore/apply',
    { schema: { body: { type: 'object', required: ['confirm_dangerous'], additionalProperties: false, properties: { confirm_dangerous: { type: 'boolean' } } } } },
    async (request, reply) => {
      if (request.body.confirm_dangerous !== true) return err(reply, 400, 'confirm_required', 'Нужно отдельное подтверждение замены текущей установки.');
      if (d.wizardStarted()) return err(reply, 409, 'wizard_started', 'Мастер уже создал администратора: восстановление возможно только на чистой установке.');
      if (!prepared) return err(reply, 409, 'not_inspected', 'Сначала загрузите копию и пройдите проверку.');
      try {
        await launchRestore(d.config, prepared, await d.terminal());
        return reply.code(202).send({ ok: true });
      } catch (e) {
        if (!(e instanceof RestoreRefusal)) request.log.error({ err: (e as Error).name }, 'мастер: запуск восстановления контроллера');
        return refusal(reply, e);
      }
    },
  );

  app.get('/api/setup/restore/status', async (_request, reply) => {
    // итог из файла; после его уборки (finalizeRestore) тот же итог лежит в настройке restore.last
    const raw = getSetting(d.db, 'restore.last');
    return reply.headers(noStore).send({ prepared: !!prepared, result: await readResult(d.config), last: raw ? (JSON.parse(raw) as LastRestore) : null });
  });

  // после входа: итог последнего восстановления и серверы, которым нужна команда переподключения (нет ключей)
  app.get('/api/restore/last', async (_request, reply) => {
    const raw = getSetting(d.db, 'restore.last');
    if (!raw) return reply.send({ last: null });
    const last = JSON.parse(raw) as LastRestore;
    const t = appliedTopology(d.db);
    const servers = last.hasKeys || !t ? [] : t.servers.filter((s) => !s.roles.includes('controller')).map((s) => s.id);
    return reply.send({ last, reconnect: servers });
  });
  app.delete('/api/restore/last', async (_request, reply) => {
    d.db.prepare("DELETE FROM settings WHERE key = 'restore.last'").run();
    return reply.send({ ok: true });
  });
}

/** Для тестов: сброс подготовленного состояния. */
export const resetPrepared = () => { prepared = null; };