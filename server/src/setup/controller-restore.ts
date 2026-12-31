// Восстановление контроллера из бэкапа через мастер.
// Orbit проверяет архив, строит план и по подтверждению запускает на хосте скрипт controller-restore.sh отдельным юнитом systemd.
// Приватный ключ age живёт только в памяти процесса на время расшифровки: не в логах, не в журнале, не в файлах и не в ответах.
// Расшифрованный архив содержит открытые секреты: каталог 700, файлы 600, удаляется в любом исходе.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebStream } from 'node:stream/web';
import { Decrypter } from 'age-encryption';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { controllerParts } from '../backup/controller.ts';
import { controllerKomodoTag, requireKomodoCliImage } from '../updates/controller-compat.ts';
import { BackupError, FILE_PATTERN } from '../backup/job.ts';
import { SECRET_RE } from '../backup/key.ts';
import { appliedTopology } from '../backup/run.ts';
import { MAX_TRANSFER_BYTES, receiveFile, transferDir } from '../backup/transfer.ts';
import { hostCommand } from '../firewall/host.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { KomodoError, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { msg, shellQuote } from '../util.ts';
import { getSetting, setSetting } from './index.ts';

/** Каталог восстановления внутри dataDir Orbit; на хосте это HOST_RESTORE_DIR (dataDir смонтирован на /opt/orbit/orbit/data). */
export const RESTORE_SUBDIR = 'restore';
export const HOST_RESTORE_DIR = '/opt/orbit/orbit/data/restore';
export const RESTORE_UNIT = 'orbit-restore';
/** Постоянный юнит, как у обновления контроллера (updates/controller.ts): после kill и перезагрузки скрипт запускается снова и продолжает. */
const UNIT_FILE = `[Unit]
Description=Orbit controller restore
After=docker.service
ConditionPathExists=${HOST_RESTORE_DIR}/restore.env
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
ExecStart=/bin/bash ${HOST_RESTORE_DIR}/controller-restore.sh ${HOST_RESTORE_DIR}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=1

[Install]
WantedBy=multi-user.target
`;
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

export const restoreDir = (config: Pick<Config, 'dataDir'>) => join(config.dataDir, RESTORE_SUBDIR);

// ---------------------------------------------------------------- счётчики km
export interface KmCount { name: string; count: number }
/**
 * Строки km после снятия ANSI (komodo-cli 2.3.4): «2026-12-17T16:46:45Z  INFO [Server]: Backed up 6 items» и «… [Server]: Restored 6 items».
 * Имя коллекции в скобках стоит перед числом; если скобок перед числом нет, берётся последняя скобка после. Строка с «Backed up»/«Restored»,
 * которую не удалось разобрать (нет числа или имени), попадает в unparsed: это предупреждение, а не сбой. Тот же разбор делает awk в
 * controller-restore.sh; общая таблица вариантов в тестах.
 */
export function parseKmCounts(lines: string[]): { counts: KmCount[]; unparsed: string[] } {
  const counts = new Map<string, number>();
  const unparsed: string[] = [];
  const lastName = (t: string) => [...t.matchAll(/\[([^\]]+)\]/g)].at(-1)?.[1];
  for (const raw of lines) {
    // eslint-disable-next-line no-control-regex
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
    if (!/Backed up|Restored/.test(line)) continue;
    const m = /(?:Backed up|Restored)[ \t]+(\d+)[ \t]+items?/.exec(line);
    const name = m && (lastName(line.slice(0, m.index)) ?? lastName(line.slice(m.index + m[0].length)));
    if (!m || !name) unparsed.push(line.trim().slice(0, 120));
    else counts.set(name, Number(m[1]));
  }
  return { counts: [...counts].map(([name, count]) => ({ name, count })).sort((x, y) => x.name.localeCompare(y.name)), unparsed };
}

// ---------------------------------------------------------------- расшифровка и распаковка
/** Расшифровка age потоком и распаковка tar.gz в out (700). Ключ не сохраняется. */
export async function extractArchive(file: string, privateKey: string, out: string): Promise<void> {
  if (!SECRET_RE.test(privateKey.trim())) throw new RestoreRefusal('bad_key', 'Это не похоже на приватный ключ age (AGE-SECRET-KEY-1…).');
  const dec = new Decrypter();
  try {
    dec.addIdentity(privateKey.trim());
  } catch {
    // опечатка (не сошлась контрольная сумма): текст ошибки библиотеки содержит сам ключ, наружу его не отдаём
    throw new RestoreRefusal('bad_key', 'В ключе опечатка: контрольная сумма не сошлась. Скопируйте ключ целиком ещё раз.');
  }
  if (!existsSync(file)) throw new RestoreRefusal('file_missing', 'Файла копии на контроллере больше нет: загрузите его заново.');
  await mkdir(out, { recursive: true, mode: 0o700 });
  await chmod(out, 0o700);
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
  /** Версия Komodo из строки image в compose архива. */
  komodoVersion: string;
  /** Образ km (komodo-cli) этой версии по digest из compat.yaml. */
  kmImage: string;
  hasCa: boolean;
  /** Стеки из архива: роль, каталог на хосте, имя в архиве. */
  entries: { role: 'ingress' | 'monitoring'; path: string; name: string }[];
  /** Счётчики km из manifest.json. */
  kmExpect: KmCount[];
  komodoHostMatches: boolean;
  warnings: string[];
}

const envValue = (env: string, key: string): string | undefined => env.match(new RegExp(`^${key}=(?:"([^"\\n]*)"|([^\\s#]*))`, 'm'))?.slice(1).find((x) => x !== undefined);

/** Проверка распакованного архива (out/backup) до любых изменений. installed: версия Komodo этой установки. Бросает RestoreRefusal. */
export function checkArchive(out: string, file: string, config: Pick<Config, 'komodoPublicUrl' | 'orbitDomain'>, registry: ModuleRegistry, installed: string): ArchiveInfo {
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
  let env: string, compose: string;
  try {
    env = readFileSync(join(conf, 'compose.env'), 'utf8');
    compose = readFileSync(join(conf, 'ferretdb.compose.yaml'), 'utf8');
  } catch {
    return refuse('no_komodo_config', 'В архиве нет compose.env или ferretdb.compose.yaml Komodo.');
  }
  for (const s of ['db-password', 'jwt-secret', 'webhook-secret']) {
    if (!existsSync(join(conf, 'secrets', s))) refuse('no_komodo_secrets', `В архиве нет секрета Komodo ${s}: копия сделана старой версией Orbit, восстановление невозможно.`);
  }
  const dbFile = join(src, 'files/orbit.data/orbit.db');
  if (!existsSync(dbFile)) refuse('no_orbit_db', 'В архиве нет снимка хранилища Orbit (orbit.db).');
  if (!existsSync(join(src, 'files/orbit.secrets'))) refuse('no_orbit_secrets', 'В архиве нет секретов Orbit.');
  const version = compose.match(/^\s*image:\s*\S*\/komodo-core:v?(\d+\.\d+\.\d+)/m)?.[1];
  if (!version) return refuse('no_version', 'В compose архива нет версии Komodo.');
  if (version !== installed) refuse('komodo_version', `Версия Komodo в архиве (${version}) не совпадает с установленной (${installed}). Установите контроллер той версии Orbit, которой сделана копия.`);
  // без encryption.key Core не запустится: секреты в БД Komodo зашифрованы этим ключом
  if (!existsSync(join(src, 'volumes/komodo.keys/encryption.key'))) refuse('no_komodo_keys', 'В архиве нет ключа шифрования Komodo (том keys, encryption.key): прочитать базу Komodo из копии нельзя.');
  let kmImage: string;
  try {
    kmImage = requireKomodoCliImage(version);
  } catch (e) {
    return refuse('komodo_not_in_compat', msg(e));
  }

  const warnings: string[] = [];
  const host = new URL(config.komodoPublicUrl).host;
  const komodoHostMatches = (envValue(env, 'KOMODO_HOST') ?? '').replace(/^https?:\/\//, '') === host;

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

  // домены задаются только при установке; установщик применит их заново, если убрать его метки
  const agents = envValue(env, 'KOMODO_HOST')?.replace(/^https?:\/\//, '');
  const orbit = topology?.domains.controller;
  const orbitDiffers = !!orbit && !!config.orbitDomain && orbit !== config.orbitDomain;
  if (orbitDiffers || !komodoHostMatches) {
    const args = orbit && agents ? `с параметрами --orbit-domain ${orbit}${agents === orbit ? '' : ` --komodo-domain ${agents}`}` : 'с доменами прежнего контроллера';
    warnings.unshift([
      'Домены этой установки не совпадают с доменами в копии.',
      ...(orbitDiffers ? ['Войти в Orbit после восстановления не получится.'] : []),
      ...(komodoHostMatches ? [] : ['Серверы могут не подключиться.']),
      `До восстановления выполните на этом сервере: rm -f /opt/orbit/.orbit-installed /opt/orbit/ingress/.orbit-installed /opt/orbit/gatus/.orbit-installed, затем повторите установщик ${args}, остальные параметры прежние.`,
    ].join(' '));
  }

  // стеки ingress и Gatus: те же каталоги, что собирал бэкап (controllerParts по применённой топологии из архива)
  const entries: ArchiveInfo['entries'] = [];
  const ctl = topology?.servers.find((s) => s.roles.includes('controller'));
  if (topology && ctl) {
    const parts = controllerParts(topology, registry, ctl.id, existsSync(join(src, 'files/orbit.ca')), kmImage);
    for (const f of parts.files) {
      if (FIXED_FILES.has(f.name) || !existsSync(join(src, 'files', f.name))) continue;
      entries.push({ role: f.name.endsWith('.ingress') ? 'ingress' : 'monitoring', path: f.path, name: f.name });
    }
  }
  if (!entries.some((e) => e.role === 'ingress')) warnings.push('В архиве нет стека ingress: ingress из восстановленных настроек вернёт обычный план.');
  const km = parseKmCounts(Array.isArray(manifest.km_backed_up) ? (manifest.km_backed_up as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  const kmExpect = km.counts;
  if (km.unparsed.length) warnings.push(`В manifest.json не удалось разобрать строки счётчиков km (${km.unparsed.length}): сверка по ним не выполняется.`);
  if (!kmExpect.length) warnings.push('В manifest.json нет счётчиков km: сверка числа восстановленных записей невозможна, проверяется только вывод km на ошибки.');
  return { file, komodoVersion: version, kmImage, hasCa: existsSync(join(src, 'files/orbit.ca')), entries, kmExpect, komodoHostMatches, warnings };
}

export interface RestorePlan {
  file: string;
  komodoVersion: string;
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
    replaced: [
      'БД Komodo: все данные установщика удаляются (docker compose down -v), загружается дамп из архива',
      'Ключи Core и periphery (том keys): серверы переподключатся сами',
      'Окружение и секреты Komodo (compose.env, secrets): пароли и ключ входа заменяются прежними',
      'Хранилище Orbit (orbit.db) и секреты Orbit (в том числе ключ бэкапов): Orbit перезапустится, вход прежней учётной записью',
      ...(names('ingress').length ? [`Ingress: ${names('ingress').join(', ')} (ingress установщика останавливается)`] : []),
      ...(names('monitoring').length ? [`Gatus: ${names('monitoring').join(', ')}`] : []),
    ],
    warnings: info.warnings,
    dangerous: 'Текущая установка будет заменена данными из копии. При сбое установка вернётся в состояние сразу после установщика.',
  };
}

// ---------------------------------------------------------------- запуск на хосте
export interface RestoreResult {
  /** prepared: маркер Orbit после загрузки и проверки (до apply), в нём имя файла копии для очистки. */
  state: 'prepared' | 'running' | 'ok' | 'failed';
  started: string;
  updated: string;
  steps: { step: string; ok: boolean; at: string; error?: string }[];
  error: string | null;
  warnings?: string[];
  /** installer_restored: состояние установщика возвращено, можно повторить; installer_broken: нужен повторный install.sh. */
  recovery?: 'installer_restored' | 'installer_broken' | null;
  file?: string;
}

/** Маркер подготовленного восстановления: по нему сверка отличает каталог после проверки от брошенного (время жизни PREPARED_TTL_MS). */
export const PREPARED_TTL_MS = 60 * 60_000;
/** Итог running без обновлений дольше этого срока (или при неактивном юните и паузе UNIT_GRACE_MS) считается неизвестным исходом. */
export const RUNNING_TIMEOUT_MS = 60 * 60_000;
export const UNIT_GRACE_MS = 2 * 60_000;

export async function writeMarker(config: Pick<Config, 'dataDir'>, file: string): Promise<void> {
  const dir = restoreDir(config);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const now = new Date().toISOString();
  await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'prepared', started: now, updated: now, steps: [], error: null, file } satisfies RestoreResult), { mode: 0o644 });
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
  await w('restore.env', `KM_IMAGE='${info.kmImage}'\n`);
  await w('km-expect.txt', info.kmExpect.map((c) => `${c.name}\t${c.count}\n`).join(''));
  await w('entries.tsv', info.entries.map((e) => `${e.role}\t${e.path}\t${e.name}\n`).join(''));
  const now = new Date().toISOString();
  await w('result.json', JSON.stringify({ state: 'running', started: now, updated: now, steps: [], error: null, file: info.file } satisfies RestoreResult));
  await chmod(join(dir, 'result.json'), 0o644);
  // отдельный юнит: переживает остановку Core, periphery и Orbit
  const script = [
    `systemctl is-active --quiet ${RESTORE_UNIT} && { echo "юнит ${RESTORE_UNIT} уже работает"; exit 0; }`,
    'set -e',
    `printf %s ${shellQuote(UNIT_FILE)} >/etc/systemd/system/${RESTORE_UNIT}.service`,
    'systemctl daemon-reload',
    `systemctl reset-failed ${RESTORE_UNIT} 2>/dev/null || true`,
    `systemctl enable --quiet ${RESTORE_UNIT}`,
    `systemctl start --no-block ${RESTORE_UNIT}`,
  ].join('\n');
  let r;
  try {
    r = await client.executeTerminal(config.controller.serverName, hostCommand(script, true), 'orbit-restore', 60_000);
  } catch (e) {
    // обрыв потока (fetch: TypeError): скрипт уже остановил Core, через который шёл ответ. result.json running уже лежит,
    // исход решает сверка: юнит работает, пишет итог или исчез (finalizeRestore)
    if (e instanceof TypeError) return;
    // Komodo отказал: юнит не запускался, иначе running час блокировал бы повтор и кончился бы удалением архива
    if (e instanceof KomodoError) await writeMarker(config, info.file);
    throw e;
  }
  if (r.exitCode !== null && r.exitCode !== 0) await writeMarker(config, info.file);
  if (r.exitCode !== 0) throw new RestoreRefusal('launch_failed', r.exitCode === null ? 'Исход запуска неизвестен: проверьте статус восстановления.' : `Не удалось запустить юнит восстановления (код ${r.exitCode}).`);
}

/**
 * Активен ли юнит восстановления на хосте (пауза перед перезапуском, activating, тоже работа): true/false или null, если узнать нельзя (терминал недоступен, исход неизвестен).
 * Тот же путь, что запуск (терминал агента + nsenter). Не проверено: вывод маркеров через nsenter в терминале Komodo.
 */
export async function unitActive(client: TerminalClient, server: string): Promise<boolean | null> {
  try {
    const r = await client.executeTerminal(server, hostCommand(`echo "ORBIT_UNIT=$(systemctl is-active ${RESTORE_UNIT})"`, true), 'orbit-restore-check', 30_000);
    const state = /ORBIT_UNIT=(\w+)/.exec(r.lines.join('\n'))?.[1];
    return state ? !['inactive', 'failed', 'unknown'].includes(state) : null;
  } catch {
    return null;
  }
}

/** Удаляет каталог восстановления и файл копии этого восстановления (имя в result.json): в них открытые секреты. */
export async function cleanupRestore(config: Pick<Config, 'dataDir'>): Promise<void> {
  const file = (await readResult(config))?.file;
  await rm(restoreDir(config), { recursive: true, force: true });
  if (file && FILE_PATTERN.test(file) && file.includes('-ctl-')) await rm(join(config.dataDir, 'transfer', file), { force: true });
}

export interface LastRestore {
  at: string;
  /** unknown: юнит исчез или итог не обновлялся слишком долго, исход неизвестен. */
  state: 'ok' | 'failed' | 'unknown';
  error: string | null;
  steps: RestoreResult['steps'];
  warnings?: string[];
  recovery?: RestoreResult['recovery'];
}

/**
 * После перезапуска Orbit (а также по таймеру, пока юнит работает): итог из result.json в журнал и настройку restore.last, затем удаление
 * временных данных. prepared (после проверки, до apply) живёт PREPARED_TTL_MS и не удаляется раньше; running оставляет всё как есть, пока
 * юнит активен, а при неактивном юните или долгом молчании даёт итог «исход неизвестен». Каталог без result.json удаляется по возрасту.
 * uptimeMs: время работы Orbit; простой выключенного сервера молчанием скрипта не считается (иначе архив удалился бы до продолжения).
 * Возвращает true, пока восстановление ещё выполняется.
 */
export async function finalizeRestore(db: Db, config: Pick<Config, 'dataDir'>, o: { unitActive?: () => Promise<boolean | null>; now?: number; uptimeMs?: number } = {}): Promise<boolean> {
  const dir = restoreDir(config);
  if (!existsSync(dir)) return false;
  const now = o.now ?? Date.now();
  let r = await readResult(config);
  if (!r) {
    if (now - statSync(dir).mtimeMs > PREPARED_TTL_MS) { prepared = null; await cleanupRestore(config); }
    return false;
  }
  if (r.state === 'prepared') {
    if (now - Date.parse(r.updated) > PREPARED_TTL_MS) { prepared = null; await cleanupRestore(config); }
    return false;
  }
  if (r.state === 'running') {
    const idle = Math.min(now - Date.parse(r.updated), o.uptimeMs ?? Infinity);
    const lost = idle > RUNNING_TIMEOUT_MS || (idle > UNIT_GRACE_MS && (await o.unitActive?.()) === false);
    if (!lost) return true;
    // пока ждали ответ о юните, скрипт мог дописать итог и завершиться
    const fresh = await readResult(config);
    if (fresh && fresh.state !== 'running') return finalizeRestore(db, config, o);
    r = { ...r, state: 'failed', error: 'Исход восстановления неизвестен: юнит на хосте больше не работает или давно не отвечает. Проверьте контроллер: journalctl -u orbit-restore; состояние Komodo и Orbit могло измениться частично.' };
    return finishRestore(db, config, r, 'unknown');
  }
  return finishRestore(db, config, r, r.state);
}

async function finishRestore(db: Db, config: Pick<Config, 'dataDir'>, r: RestoreResult, state: LastRestore['state']): Promise<false> {
  prepared = null; // каталог будет удалён: повторный apply без новой проверки невозможен
  const id = startProcedure(db, 'controller.restore', 'setup', { steps: r.steps });
  finishProcedure(db, id, state === 'ok' ? 'succeeded' : 'failed', r.error ?? undefined);
  addRevision(db, 'setup', state === 'ok' ? 'Контроллер восстановлен из бэкапа' : state === 'unknown' ? 'Исход восстановления контроллера неизвестен' : 'Восстановление контроллера из бэкапа не удалось', { state, error: r.error });
  setSetting(db, 'restore.last', JSON.stringify({ at: r.updated, state, error: r.error, steps: r.steps, warnings: r.warnings ?? [], recovery: r.recovery ?? null } satisfies LastRestore));
  await cleanupRestore(config);
  return false;
}

/** Фоновая сверка: каждые 5 с проверяет итог; unitActive (если задан) отличает работающий юнит от исчезнувшего. */
export function startRestoreWatcher(db: Db, config: Pick<Config, 'dataDir'>, log: { warn(o: object, m: string): void }, unitActive?: () => Promise<boolean | null>): { stop(): void } {
  let busy = false; // проверка юнита бывает дольше периода: два тика записали бы итог дважды
  const tick = () => {
    if (busy) return;
    busy = true;
    void finalizeRestore(db, config, { unitActive, uptimeMs: process.uptime() * 1000 }).catch((e: unknown) => log.warn({ err: msg(e) }, 'сверка восстановления контроллера')).finally(() => { busy = false; });
  };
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
    // тело загрузки идёт потоком на диск: общие парсеры (в т.ч. JSON) снимаются, ворота мастера проверяются до чтения тела
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    sub.addHook('onRequest', async (_request, reply) => {
      if (d.wizardStarted()) return err(reply, 409, 'wizard_started', 'Мастер уже создал администратора: восстановление возможно только на чистой установке.');
    });
    // загрузка файла копии контроллера потоком на диск (предел и проверка как у receiveFile)
    sub.put<{ Querystring: { name?: string } }>('/api/setup/restore/upload', { bodyLimit: MAX_TRANSFER_BYTES }, async (request, reply) => {
      const name = request.query.name ?? '';
      if (!name.includes('-ctl-')) return err(reply, 422, 'wrong_scope', 'Нужна копия контроллера: в имени файла должно быть «-ctl-».');
      try {
        if ((await readResult(d.config))?.state === 'running') return err(reply, 409, 'restore_running', 'Восстановление уже выполняется.');
        prepared = null; // новая копия: применить прежнюю проверенную больше нельзя
        const row = await receiveFile({ db: d.db, config: d.config }, request.body as Readable, name, 'upload');
        d.db.prepare('DELETE FROM transfers WHERE id = ?').run(row.id); // записи нет: файл учтён маркером prepared и удаляется очисткой
        await writeMarker(d.config, row.file);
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
        await writeMarker(d.config, file); // до распаковки: сверка не примет каталог за брошенный и не удалит архив до apply
        await extractArchive(src, key, restoreDir(d.config));
        await rm(src, { force: true, maxRetries: 5, retryDelay: 50 }); // зашифрованный файл больше не нужен
        // распаковка пишет backup/ прямо в каталог восстановления
        const info = checkArchive(restoreDir(d.config), file, d.config, d.registry, controllerKomodoTag(d.db));
        prepared = info;
        return reply.headers(noStore).send(buildPlan(info));
      } catch (e) {
        // неверный ключ: файл остаётся, чтобы не загружать сотни МБ заново; остальные сбои убирают всё
        if (e instanceof RestoreRefusal && (e.code === 'wrong_key' || e.code === 'bad_key')) await rm(restoreDir(d.config), { recursive: true, force: true }).then(() => writeMarker(d.config, file)).catch(() => undefined);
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
      if ((await readResult(d.config))?.state === 'running') return err(reply, 409, 'restore_running', 'Восстановление уже выполняется.');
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

  // после входа: итог последнего восстановления
  app.get('/api/restore/last', async (_request, reply) => {
    const raw = getSetting(d.db, 'restore.last');
    return reply.send({ last: raw ? (JSON.parse(raw) as LastRestore) : null });
  });
  app.delete('/api/restore/last', async (_request, reply) => {
    d.db.prepare("DELETE FROM settings WHERE key = 'restore.last'").run();
    return reply.send({ ok: true });
  });
}

/** Для тестов: сброс подготовленного состояния. */
export const resetPrepared = () => { prepared = null; };