// Обновление контроллера: Komodo Core и periphery контроллера, затем Orbit; periphery серверов отдельным шагом.
// Orbit не переживает собственный перезапуск, поэтому работу делает скрипт controller-upgrade.sh отдельным юнитом systemd на хосте
// (как controller-restore.ts: запуск через терминал Komodo и nsenter, итог result.json, чтение итога Orbit при старте).
// Gatus и ingress контроллера сюда не входят: они обновляются процедурой модуля (updates.sources, module-update.ts) с копией контроллера
// перед обновлением. Образы пробы и бэкапа задаёт релиз Orbit: обычный план.
// Orbit обновляется из подписанного релиза (образ по digest, orbit-release.ts) или из файла образа; compose и скрипт берутся из НОВОГО образа.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { BackupError } from '../backup/job.ts';
import { hasKey } from '../backup/key.ts';
import { anyBusy, appliedTopology, type BackupDeps } from '../backup/run.ts';
import { backupServers } from '../backup/scheduler.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { hostCommand } from '../firewall/host.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import type { KomodoClient } from '../komodo/client.ts';
import { enqueue } from '../notifier/queue.ts';
import type { ClientFactory } from '../servers.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { CONTROLLER_MODULE, controllerKomodoTag, isKomodoSameMinor, isKomodoVerified, komodoDigests, loadControllerCompat, requireKomodoCliImage } from './controller-compat.ts';
import { changing } from '../busy.ts';
import { DEFAULT_WINDOW_MIN, defaultBackup } from './module-update.ts';
import { isFloating } from './pins.ts';
import { compareSemver, fetchDigest, isOlder } from './versions.ts';
import { keysFingerprint, ORBIT_VERSION, readRelease, signedSums, UnsignedRelease, verifySums, type ReleaseDeps } from './orbit-release.ts';
import { msg, pullLines, shellQuote as q, stripV } from '../util.ts';

export const UPGRADE_SUBDIR = 'upgrade';
export const HOST_UPGRADE_DIR = '/opt/orbit/orbit/data/upgrade';
export const UPGRADE_UNIT = 'orbit-upgrade';
/**
 * Юнит постоянный: после kill (Restart) и перезагрузки (WantedBy) systemd запускает скрипт снова, и тот продолжает с места обрыва.
 * Без каталога обновления не запускается (Condition). Код 1 = скрипт записал итог сбоя, повторять нечего. After: при выключении скрипт
 * останавливается раньше Docker.
 */
const UNIT_FILE = `[Unit]
Description=Orbit controller upgrade
After=docker.service
ConditionPathExists=${HOST_UPGRADE_DIR}/upgrade.env
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
ExecStart=/bin/bash ${HOST_UPGRADE_DIR}/controller-upgrade.sh ${HOST_UPGRADE_DIR}
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=1

[Install]
WantedBy=multi-user.target
`;
/** Загруженные образы Orbit: на хосте dataDir смонтирован на /opt/orbit/orbit/data. */
export const IMAGES_SUBDIR = 'orbit-images';
export const HOST_IMAGES_DIR = '/opt/orbit/orbit/data/orbit-images';
export const MAX_IMAGE_BYTES = 3 * 1024 ** 3;
const HOST_ORBIT_COMPOSE = '/opt/orbit/orbit/compose.yaml';
const ORBIT_COMPOSE_FILE = 'orbit.compose.yaml';
/** Путь скрипта обновления внутри образа Orbit. */
const IMAGE_SCRIPT = '/app/server/src/updates/controller-upgrade.sh';
/** Тег и ID образа работающего контейнера Orbit (compose-проект orbit, служба orbit). */
const RUNNING_PROBE = `C=$(docker ps -q --filter label=com.docker.compose.project=orbit --filter label=com.docker.compose.service=orbit | head -n1); docker inspect -f 'ORBIT_RUNNING={{.Config.Image}} {{.Image}}' "$C"`;
const SCRIPT = resolve(import.meta.dirname, 'controller-upgrade.sh');
const STALE_RUNNING_MS = 60 * 60_000;

export class ControllerRefusal extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type ControllerClient = Pick<KomodoClient, 'executeTerminal' | 'listServers' | 'getVersion'>;
export interface ControllerDeps extends BackupDeps {
  config: Pick<Config, 'secretsDir' | 'komodoUrl' | 'dataDir' | 'controller'> & Partial<Pick<Config, 'orbitImage'>>;
  client: ControllerClient;
  fetch?: typeof fetch;
  /** Подмена бэкапа в тестах. */
  backup?: typeof defaultBackup;
  /** Подмены для тестов проверки релиза (orbit-release.ts). */
  version?: string;
  releaseKeys?: string[];
  retryMs?: number;
  /** Ожидание подключения periphery сервера после обновления. */
  poll?: { intervalMs?: number; timeoutMs?: number };
}

const upgradeDir = (c: Pick<Config, 'dataDir'>) => join(c.dataDir, UPGRADE_SUBDIR);
const imagesDir = (c: Pick<Config, 'dataDir'>) => join(c.dataDir, IMAGES_SUBDIR);

// ---------------------------------------------------------------- образы Orbit (загрузка файлом)
export interface OrbitImage {
  id: string; tag: string; image_id: string; bytes: number; loaded_at: string;
  /** Из package.json внутри образа, а не из тега. */
  version: string;
  /** SHA-256 загруженного файла, его подпись релизом и причина, почему подписи нет. Нет полей: образ загружен старой версией Orbit. */
  sha256?: string; signed?: boolean; signature_note?: string | null;
  /** Отпечаток ключей, с которыми проверена подпись. */
  keys?: string;
  /** id модулей, лежащих в образе. */
  modules?: string[];
}
export function readImages(db: Db, releaseKeys?: string[]): OrbitImage[] {
  let fingerprint: string | undefined;
  return (JSON.parse(getSetting(db, 'controller.orbit_images') ?? '[]') as OrbitImage[]).map((i) => (!i.signed || i.keys === (fingerprint ??= keysFingerprint(releaseKeys))
    ? i
    : { ...i, signed: false, signature_note: 'Подпись проверялась с другими доверенными ключами: приложите её заново' }));
}
const writeImages = (db: Db, v: OrbitImage[]) => setSetting(db, 'controller.orbit_images', JSON.stringify(v));

/** JSON-файл из tar без распаковки на диск. */
function tarJson<T>(file: string, gzip: boolean, entry: string): Promise<T> {
  return new Promise((res, rej) => {
    // относительное имя при cwd каталога файла: GNU tar принимает «C:/...» за удалённый хост
    const p = spawn('tar', [gzip ? '-xzOf' : '-xOf', basename(file), entry], { cwd: dirname(file), stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (c: Buffer) => { if (out.length < 1_000_000) out += c.toString(); });
    p.on('error', () => rej(new BackupError('tar недоступен на контроллере')));
    p.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(`нет ${entry}`);
        res(JSON.parse(out) as T);
      } catch {
        rej(new BackupError(`Файл не похож на tar из docker save (нет читаемого ${entry})`));
      }
    });
  });
}

/** Имя образа без префикса Docker Hub: так его называют containerd (docker.io/library/…) и manifest.json. */
const shortName = (name: string) => name.replace(/^docker\.io\/(library\/)?/, '');

/** manifest.json из docker save и имена из index.json (OCI): docker load в containerd берёт имя оттуда, оно может отличаться. */
async function archiveTags(file: string, gzip: boolean): Promise<string[]> {
  const tags = (await tarJson<{ RepoTags?: string[] | null }[]>(file, gzip, 'manifest.json')).flatMap((m) => m.RepoTags ?? []);
  // index.json есть не во всех архивах
  const index = await tarJson<{ manifests?: { annotations?: Record<string, string> }[] }>(file, gzip, 'index.json').catch(() => null);
  const named = (index?.manifests ?? []).flatMap((m) => m.annotations?.['io.containerd.image.name'] ?? []);
  if (tags.length === 1 && named.some((n) => shortName(n) !== shortName(tags[0]))) throw new BackupError(`В index.json архива другое имя образа (${named.join(', ').slice(0, 200)}), чем в manifest.json (${tags[0]}): сохраните образ заново одним docker save`);
  return tags;
}

const hasUstar = (head: Buffer) => head.length >= 512 && head.subarray(257, 262).toString() === 'ustar';

/** Файл это tar или tar.gz (как orbit-image-<версия>.tar.gz релиза). Распакованный размер gzip ограничен тем же пределом. */
async function checkArchive(file: string): Promise<{ gzip: boolean }> {
  const fh = await open(file, 'r');
  const head = Buffer.alloc(512);
  await fh.read(head, 0, 512, 0).finally(() => fh.close());
  const bad = () => new BackupError('Файл не tar и не tar.gz: нужен результат docker save');
  if (head[0] !== 0x1f || head[1] !== 0x8b) {
    if (!hasUstar(head)) throw bad();
    return { gzip: false };
  }
  let total = 0;
  const first: Buffer[] = [];
  await pipeline(createReadStream(file), createGunzip(), async (source: AsyncIterable<Buffer>) => {
    for await (const chunk of source) {
      if (total < 512) first.push(chunk);
      total += chunk.length;
      if (total > MAX_IMAGE_BYTES) throw new BackupError(`Распакованный файл больше предела ${MAX_IMAGE_BYTES} байт`);
    }
  }).catch((e: unknown) => { throw e instanceof BackupError ? e : new BackupError('Файл gzip повреждён или неполон'); });
  if (!hasUstar(Buffer.concat(first))) throw bad();
  return { gzip: true };
}

/**
 * Версия и модули из образа "$ID" без запуска его кода: docker create и docker cp. Образ непроверенный, а читает хост от root:
 * только обычные файлы, не ссылки (ни сами, ни каталоги над ними; FIFO не проходит -f), с пределом размера и временем.
 */
const INSPECT_IMAGE = [
  'T=$(mktemp -d) || exit 1',
  'C=$(docker create "$ID" 2>"$T/err") || { echo "ORBIT_CREATE_FAILED=$(tail -n1 "$T/err" | cut -c1-200)"; rm -rf "$T"; exit 0; }',
  'timeout 60 docker cp "$C:/app/package.json" "$T/package.json"; timeout 120 docker cp "$C:/app/modules" "$T/modules"',
  'docker rm -v "$C" >/dev/null',
  'plain() { [ -f "$1" ] && [ ! -L "$1" ]; }; dir() { [ -d "$1" ] && [ ! -L "$1" ]; }',
  'read_file() { plain "$1" && timeout 10 head -c 65536 "$1"; }',
  `echo "ORBIT_VERSION=$(read_file "$T/package.json" | sed -n 's/^[[:space:]]*"version":[[:space:]]*"\\([0-9A-Za-z.+-]*\\)".*/\\1/p' | head -n1)"`,
  `echo "ORBIT_MODULES=$(if dir "$T/modules"; then for m in "$T"/modules/*; do dir "$m" && read_file "$m/module.yaml" | sed -n "s/^id:[[:space:]]*[\\"']\\{0,1\\}\\([a-z0-9._-]*\\).*/\\1/p" | head -n1; done; fi | head -n 200 | tr '\\n' ' ')"`,
  'rm -rf "$T"',
].join('\n');

/** Идёт docker load: обновление и вторая загрузка ждут, иначе тег сменился бы под ними. */
let loading = false;

/** Подпись файла: его SHA-256 записан в подписанном SHA256SUMS релиза его версии. */
function matchSums(sums: Map<string, string>, version: string, sha256: string): { signed: boolean; signature_note: string | null } {
  const expected = sums.get(`orbit-image-${version}.tar.gz`);
  if (expected === sha256) return { signed: true, signature_note: null };
  return { signed: false, signature_note: expected ? `Сумма файла не совпала с подписанной в релизе ${version}` : `В подписанном SHA256SUMS нет файла образа версии ${version}` };
}

const releaseDeps = (d: Pick<ControllerDeps, 'db' | 'now' | 'fetch' | 'version' | 'releaseKeys' | 'retryMs'> & { log?: ReleaseDeps['log'] }): ReleaseDeps =>
  ({ db: d.db, log: d.log ?? { warn: () => undefined }, fetch: d.fetch, now: d.now, version: d.version, releaseKeys: d.releaseKeys, retryMs: d.retryMs });

/**
 * Загрузка образа потоком: предел размера, проверка заголовка tar (ustar на смещении 257) или gzip, manifest.json с тегом, `docker load` на хосте
 * контроллера (терминал агента и nsenter), сверка тега и ID образа. Файл после загрузки удаляется: образ уже в Docker.
 * Образ без тега или с плавающим `latest` отвергается: прежний образ остался бы без тега и откат стал бы невозможен.
 */
export async function uploadOrbitImage(d: Pick<ControllerDeps, 'db' | 'config' | 'client' | 'now' | 'fetch' | 'version' | 'releaseKeys' | 'retryMs'>, stream: Readable, author: string): Promise<OrbitImage> {
  if (!d.config.controller) throw new ControllerRefusal('no_controller', 'Orbit не знает имя сервера контроллера (ORBIT_CONTROLLER_SERVER).');
  const refuseBusy = () => {
    if (isUpgrading(d.db) || loading) throw new ControllerRefusal('busy', 'Идёт обновление контроллера или загрузка другого образа: повторите после.');
  };
  refuseBusy();
  let locked = false;
  let undo: string | null = null;
  const dir = imagesDir(d.config);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = randomBytes(8).toString('hex');
  const part = join(dir, `${name}.tar.part`);
  const file = join(dir, `${name}.tar`);
  let bytes = 0;
  const hash = createHash('sha256');
  const meter = new Transform({
    transform(chunk: Buffer, _e, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      cb(bytes > MAX_IMAGE_BYTES ? new BackupError(`Файл больше предела ${MAX_IMAGE_BYTES} байт`) : null, chunk);
    },
  });
  try {
    await pipeline(stream, meter, createWriteStream(part, { mode: 0o600 }));
    const { gzip } = await checkArchive(part);
    const sha256 = hash.digest('hex');
    await rename(part, file);
    const tags = await archiveTags(file, gzip);
    if (tags.length !== 1) throw new BackupError(tags.length ? 'В tar несколько образов: сохраните один (docker save <образ:тег>)' : 'В tar нет тега образа: сохраните образ с тегом (docker save <образ:тег>)');
    const tag = tags[0];
    if (!/^[A-Za-z0-9./_-]+:[A-Za-z0-9._-]+$/.test(tag)) throw new BackupError(`Некорректный тег образа: ${tag}`);
    if (isFloating(tag.split(':').pop()!)) throw new BackupError(`Тег ${tag} плавающий: нужен уникальный тег версии, иначе откат на прежний образ невозможен`);
    // за время приёма файла могло начаться обновление; дальше блокировка до конца загрузки
    refuseBusy();
    loading = locked = true;
    if (readImages(d.db).some((i) => i.tag === tag)) throw new BackupError(`Образ с тегом ${tag} уже загружен: сначала удалите его из списка`);
    // тот же тег, что у работающего образа: docker load перетёр бы его, прежний образ остался бы без тега и откат стал бы невозможен
    // работающий образ читается из контейнера orbit (старая установка без ORBIT_IMAGE в окружении тоже защищена); не проверено: метки compose
    const probe = await d.client.executeTerminal(d.config.controller.serverName, hostCommand(RUNNING_PROBE, true), 'orbit-image-load', 60_000).catch(() => null);
    const seen = probe?.exitCode === 0 ? /ORBIT_RUNNING=(\S+) (sha256:[0-9a-f]{64})/.exec(probe.lines.join('\n')) : null;
    const running = seen?.[1] ?? d.config.orbitImage ?? null;
    const same = 'Этот образ уже работает: откат был бы невозможен. Загрузите образ с другим тегом версии.';
    if (running && (tag === running || tag === running.replace(/@sha256:[0-9a-f]{64}$/, ''))) throw new BackupError(`Тег ${tag} совпадает с тегом работающего образа Orbit. ${same}`);
    // ID работающего образа берётся до загрузки (после неё тег мог бы указывать уже на новый)
    const pre = seen ? `R=${seen[2]}; ` : running ? `R=$(docker image inspect -f '{{.Id}}' '${running}' 2>/dev/null); ` : 'R=; ';
    // пустая строка раз в минуту: молчащий ответ терминала fetch обрывает через 300 с
    const bare = running?.replace(/@sha256:[0-9a-f]{64}$/, '');
    const script = [
      // P: что было под тегом до загрузки (вернуть при отказе); Q: образ под тегом работающего Orbit (вернуть, если загрузка его перевесит)
      `${pre}P=$(docker image inspect -f '{{.Id}}' '${tag}' 2>/dev/null); Q=${bare ? `$(docker image inspect -f '{{.Id}}' '${bare}' 2>/dev/null)` : ''}`,
      '( while sleep 60 </dev/null >/dev/null 2>&1; do echo; done ) & H=$!',
      `OUT=$(docker load -i ${HOST_IMAGES_DIR}/${name}.tar 2>&1); RC=$?; kill $H`,
      `printf '%s\\n' "$OUT" | tail -n 3`,
      ...(bare ? [`[ -z "$Q" ] || [ "$(docker image inspect -f '{{.Id}}' '${bare}' 2>/dev/null)" = "$Q" ] || docker tag "$Q" '${bare}'`] : []),
      `printf '%s\\n' "$OUT" | sed -n 's/^Loaded image: /ORBIT_LOADED=/p'`,
      'echo "ORBIT_PREV_ID=$P"',
      `[ $RC = 0 ] && ID=$(docker image inspect -f '{{.Id}}' '${tag}') && echo "ORBIT_IMAGE_ID=$ID" && echo "ORBIT_RUNNING_ID=$R" || exit 1`,
      INSPECT_IMAGE,
    ].join('\n');
    const r = await d.client.executeTerminal(d.config.controller.serverName, hostCommand(script, true), 'orbit-image-load', 15 * 60_000);
    if (r.exitCode === null) throw new BackupError('Исход docker load неизвестен: проверьте образы на хосте контроллера');
    const info = /ORBIT_IMAGE_ID=(sha256:[0-9a-f]{64})/.exec(r.lines.join('\n'));
    // образ мог загрузиться и при ошибке дальше: при отказе под тегом остаётся то, что было до загрузки
    const before = /ORBIT_PREV_ID=(sha256:[0-9a-f]{64})?/.exec(r.lines.join('\n'));
    const prev = before?.[1];
    undo = !before ? null : !prev ? `docker rmi '${tag}'` : prev !== info?.[1] ? `docker tag ${prev} '${tag}'` : null;
    if (r.exitCode !== 0 && info) throw new BackupError(`Образ ${tag} загружен, но проверить его на хосте контроллера не удалось (код ${r.exitCode}): загрузка отменена`);
    if (!info) throw new BackupError(`docker load не удался (код ${r.exitCode}): ${r.lines.filter((l) => !l.startsWith('ORBIT_')).slice(-3).join(' ').slice(0, 200)}`);
    const extra = r.lines.flatMap((l) => /^ORBIT_LOADED=(\S+)/.exec(l.trim())?.[1] ?? []).filter((n) => shortName(n) !== shortName(tag));
    if (extra.length) throw new BackupError(`docker load загрузил образы с другими именами (${extra.join(', ').slice(0, 200)}): проверьте их на хосте контроллера, файл не принят`);
    if (info[1] === /ORBIT_RUNNING_ID=(sha256:[0-9a-f]{64})/.exec(r.lines.join('\n'))?.[1]) throw new BackupError(`Тег ${tag} указывает на тот же образ (ID), что работает сейчас. ${same}`);
    const createFailed = /^ORBIT_CREATE_FAILED=(.*)$/m.exec(r.lines.join('\n'))?.[1];
    if (createFailed !== undefined) throw new BackupError(`Не удалось создать контейнер из образа ${tag} для проверки (docker create): ${createFailed.trim()}`);
    const version = /^ORBIT_VERSION=(\S+)/m.exec(r.lines.join('\n'))?.[1] ?? '';
    const current = d.version ?? ORBIT_VERSION;
    const order = compareSemver(version, current);
    if (order === null) throw new BackupError(`В образе ${tag} нет версии Orbit (/app/package.json): это не образ Orbit`);
    if (order < 0) throw new BackupError(`В образе ${tag} версия ${version}, работает ${current}: понижение версии запрещено`);
    const modules = (/^ORBIT_MODULES=(.*)$/m.exec(r.lines.join('\n'))?.[1] ?? '').split(' ').filter(Boolean);
    // подписанные суммы берутся из релиза; без интернета их можно приложить отдельно (attachSignature)
    const signature = await signedSums(releaseDeps(d), version).then(
      (sums) => matchSums(sums, version, sha256),
      (e: unknown) => ({ signed: false, signature_note: msg(e) }),
    );
    const row: OrbitImage = { id: name, tag, image_id: info[1], version, bytes, sha256, ...signature, keys: keysFingerprint(d.releaseKeys), modules, loaded_at: (d.now ?? (() => new Date()))().toISOString() };
    writeImages(d.db, [...readImages(d.db, d.releaseKeys), row]);
    undo = null;
    addRevision(d.db, author, `Обновления: загружен образ Orbit ${tag}`, { image_id: row.image_id, bytes });
    return row;
  } catch (e) {
    if (undo) await d.client.executeTerminal(d.config.controller.serverName, hostCommand(undo, true), 'orbit-image-load', 2 * 60_000).catch(() => undefined);
    throw e instanceof BackupError || e instanceof ControllerRefusal ? e : new BackupError(`Загрузка образа не удалась: ${msg(e)}`);
  } finally {
    if (locked) loading = false;
    await rm(part, { force: true }).catch(() => undefined);
    await rm(file, { force: true }).catch(() => undefined);
  }
}

/** Проверка загруженного файла по SHA256SUMS и подписи, принесённым вручную (контроллер без доступа к GitHub). */
export function attachSignature(d: Pick<ControllerDeps, 'db' | 'now' | 'version' | 'releaseKeys'>, id: string, sums: string, signature: string, author: string): OrbitImage {
  const img = readImages(d.db, d.releaseKeys).find((i) => i.id === id);
  if (!img) throw new ControllerRefusal('not_found', 'Образ не найден.');
  if (!img.sha256) throw new ControllerRefusal('reupload', 'Образ загружен прежней версией Orbit: загрузите файл заново.');
  let signed: Map<string, string>;
  try {
    signed = verifySums(releaseDeps(d), Buffer.from(sums, 'utf8'), Buffer.from(signature, 'base64'));
  } catch (e) {
    if (!(e instanceof UnsignedRelease)) throw e;
    throw new ControllerRefusal('bad_signature', msg(e));
  }
  const row: OrbitImage = { ...img, ...matchSums(signed, img.version, img.sha256), keys: keysFingerprint(d.releaseKeys) };
  if (!row.signed) throw new ControllerRefusal('bad_signature', row.signature_note!);
  writeImages(d.db, readImages(d.db, d.releaseKeys).map((i) => (i.id === id ? row : i)));
  addRevision(d.db, author, `Обновления: проверена подпись образа Orbit ${img.tag}`, { image_id: img.image_id });
  return row;
}

/** Удаление записи и образа на хосте (docker rmi без -f: образ запущенного контейнера Docker не отдаст). Сбой rmi не мешает убрать запись. */
export async function deleteOrbitImage(d: Pick<ControllerDeps, 'db' | 'config' | 'client'>, id: string, author: string): Promise<{ removed: boolean; note?: string }> {
  const img = readImages(d.db).find((i) => i.id === id);
  if (!img) throw new ControllerRefusal('not_found', 'Образ не найден.');
  if (isUpgrading(d.db)) throw new ControllerRefusal('busy', 'Идёт обновление контроллера.');
  let note: string | undefined;
  try {
    const r = await d.client.executeTerminal(d.config.controller!.serverName, hostCommand(`docker rmi '${img.tag}'`, true), 'orbit-image-load', 2 * 60_000);
    if (r.exitCode !== 0) note = 'Образ остался на хосте (используется или уже удалён): запись убрана';
  } catch (e) {
    note = `Образ на хосте не удалён (${msg(e)}): запись убрана`;
  }
  writeImages(d.db, readImages(d.db).filter((i) => i.id !== id));
  addRevision(d.db, author, `Обновления: удалён образ Orbit ${img.tag}`, { note });
  return { removed: true, note };
}

// ---------------------------------------------------------------- образы Orbit на диске контроллера
export interface HostImage {
  id: string; name: string; version: string | null; bytes: number; created: string;
  /** Почему образ остаётся: работает; работал до последнего обновления; не старее работающего; предыдущий неизвестен. null: можно удалить. */
  keep: 'running' | 'previous' | 'newer' | 'unknown' | null;
}
const HOST_IMAGES = [
  RUNNING_PROBE,
  `docker image ls -q --no-trunc | sort -u | while read -r I; do docker image inspect -f 'ORBIT_IMG={"id":{{json .Id}},"created":{{json .Created}},"size":{{json .Size}},"tags":{{json .RepoTags}},"digests":{{json .RepoDigests}},"labels":{{json .Config.Labels}}}' "$I"; done`,
].join('\n');
interface RawImage { id: string; created: string; size: number; tags: string[] | null; digests: string[] | null; labels: Record<string, string> | null }
const repoOf = (ref: string) => shortName(ref).replace(/@.*$/, '').replace(/:[^:/]*$/, '');

/**
 * Образ, работавший до текущего, по журналу успешных обновлений: дата сборки и версия этого не говорят (образ скачивает уже план,
 * который могли не применить). null: обновление было одно (образ установщика в журнал не записан) или образ сменили в обход Orbit.
 */
function previousImage(db: Db, running: string): string | null {
  const ids = (db.prepare("SELECT json_extract(details, '$.plan.orbit.image_id') AS image FROM procedures WHERE kind = 'controller.update' AND status = 'succeeded' ORDER BY id DESC").all() as { image: string | null }[]).flatMap((r) => r.image ?? []);
  return ids[0] === running ? ids.find((id) => id !== running) ?? null : null;
}

async function hostImages(d: Pick<ControllerDeps, 'db' | 'config' | 'client'>): Promise<(HostImage & { tags: string[] })[]> {
  if (!d.config.controller) throw new ControllerRefusal('no_controller', 'Orbit не знает имя сервера контроллера (ORBIT_CONTROLLER_SERVER).');
  const r = await d.client.executeTerminal(d.config.controller.serverName, hostCommand(HOST_IMAGES, true), 'orbit-image-load', 2 * 60_000)
    .catch((e: unknown) => { throw new ControllerRefusal('komodo_unavailable', `Komodo не ответил: ${msg(e)}`); });
  const lines = r.lines.map((l) => l.trim());
  const running = /^ORBIT_RUNNING=(\S+) (sha256:[0-9a-f]{64})$/m.exec(lines.join('\n'));
  const all = lines.flatMap((l) => {
    if (!l.startsWith('ORBIT_IMG=')) return [];
    try { return [JSON.parse(l.slice('ORBIT_IMG='.length)) as RawImage]; } catch { return []; }
  });
  const current = running && all.find((i) => i.id === running[2]);
  // без работающего образа не понять, что старое: ничего не предлагаем
  if (r.exitCode !== 0 || !current) throw new ControllerRefusal('images_unknown', 'Список образов Orbit на контроллере не получен: работающий образ не определён.');
  const own = all.filter((i) => [...(i.tags ?? []), ...(i.digests ?? [])].some((ref) => repoOf(ref) === repoOf(running[1])));
  const at = (i: RawImage) => Date.parse(i.created);
  const versionOf = (i: RawImage) => i.labels?.['org.opencontainers.image.version'] ?? null;
  const previous = previousImage(d.db, current.id);
  const known = own.some((i) => i.id === previous);
  const keep = (i: RawImage): HostImage['keep'] => {
    if (i.id === current.id) return 'running';
    if (i.id === previous) return 'previous';
    // версии нет или она не ниже: образ могли загрузить для установки
    const order = compareSemver(versionOf(i) ?? '', versionOf(current) ?? '');
    return order === null || order >= 0 ? 'newer' : known ? null : 'unknown';
  };
  return own.sort((a, b) => at(b) - at(a)).map((i) => ({
    id: i.id, name: i.tags?.[0] ?? i.digests?.[0] ?? i.id, version: versionOf(i), bytes: i.size, created: i.created, tags: i.tags ?? [],
    keep: keep(i),
  }));
}
export const listHostImages = async (d: Pick<ControllerDeps, 'db' | 'config' | 'client'>): Promise<HostImage[]> => (await hostImages(d)).map(({ id, name, version, bytes, created, keep }) => ({ id, name, version, bytes, created, keep }));

/** Удаляет старые образы из показанных администратору. Список перечитывается: работающий и предыдущий не удаляются, даже если их id передан. */
export async function removeOldImages(d: Pick<ControllerDeps, 'db' | 'config' | 'client'>, ids: string[], author: string): Promise<{ removed: string[]; left: string[] }> {
  const refuse = () => { if (isUpgrading(d.db) || loading) throw new ControllerRefusal('busy', 'Идёт обновление контроллера или загрузка образа: повторите после.'); };
  refuse();
  const old = (await hostImages(d)).filter((i) => i.keep === null && ids.includes(i.id));
  if (!old.length) throw new ControllerRefusal('nothing', 'Удалять нечего: список образов изменился, обновите его.');
  refuse();
  // без -f: образ, занятый контейнером, Docker не отдаст. Теги снимаются первыми: образ с несколькими тегами по id не удаляется
  const script = old.map((i) => [...i.tags.map((x) => `docker rmi ${q(x)}`), `docker image inspect ${i.id} >/dev/null 2>&1 && docker rmi ${i.id}`, `docker image inspect ${i.id} >/dev/null 2>&1 || echo ORBIT_REMOVED=${i.id}`].join('\n')).join('\n');
  const r = await d.client.executeTerminal(d.config.controller!.serverName, hostCommand(script, true), 'orbit-image-load', 5 * 60_000)
    .catch((e: unknown) => { throw new ControllerRefusal('outcome_unknown', `Исход удаления неизвестен, обновите список: ${msg(e)}`); });
  const gone = r.lines.flatMap((l) => /^ORBIT_REMOVED=(\S+)$/.exec(l.trim())?.[1] ?? []);
  const names = (removed: boolean) => old.filter((i) => gone.includes(i.id) === removed).map((i) => i.name);
  writeImages(d.db, readImages(d.db).filter((i) => !gone.includes(i.image_id)));
  if (gone.length) addRevision(d.db, author, `Обновления: удалены старые образы Orbit (${gone.length})`, { images: names(true) });
  // вывод оборван: про остальные образы сказать «остались» нельзя
  if (r.exitCode === null) throw new ControllerRefusal('outcome_unknown', 'Исход удаления неизвестен: связь с контроллером оборвалась, обновите список.');
  return { removed: names(true), left: names(false) };
}

/** shortcut: предел один на все обновления (образ, копия и дамп базы вместе); считать по размеру образа, если станет мешать. */
const MIN_FREE_KB = 3 * 1024 ** 2;
/** Образ уже на диске (его скачал показ плана): нужно место только под копию, иначе подтверждение отказало бы из-за самого скачивания. */
const MIN_FREE_LOADED_KB = 1024 ** 2;
/** Свободное место там, где Docker держит образы (в том числе хранилище containerd), и в каталоге контроллера: наименьшее. null: узнать не удалось. */
export const FREE_SPACE = `for P in "$(docker info -f '{{.DockerRootDir}}')" /var/lib/containerd /opt/orbit; do [ -d "$P" ] && df -Pk "$P" | tail -n1; done | awk '$4 ~ /^[0-9]+$/ && (m == "" || $4 < m) { m = $4 } END { if (m != "") print "ORBIT_FREE_KB=" m }'`;
async function requireDisk(d: ControllerDeps, image: string | null): Promise<boolean> {
  const r = await d.client.executeTerminal(d.config.controller!.serverName, hostCommand(`${FREE_SPACE}${image ? `\ndocker image inspect ${q(image)} >/dev/null 2>&1 && echo ORBIT_LOADED_IMAGE` : ''}\nexit 0`, true), 'orbit-image-load', 60_000).catch(() => null);
  const kb = /^ORBIT_FREE_KB=(\d+)$/m.exec(r?.lines.map((l) => l.trim()).join('\n') ?? '')?.[1];
  if (kb === undefined) return false;
  const min = r!.lines.some((l) => l.trim() === 'ORBIT_LOADED_IMAGE') ? MIN_FREE_LOADED_KB : MIN_FREE_KB;
  if (Number(kb) < min) throw new ControllerRefusal('no_space', `На контроллере свободно ${(Number(kb) / 1024 ** 2).toFixed(1)} ГБ, для обновления нужно не меньше ${min / 1024 ** 2} ГБ. Освободите место (например, удалите старые образы Orbit на этом экране) и повторите. Ничего не менялось.`);
  return true;
}

// ---------------------------------------------------------------- план
export interface ControllerRequest {
  komodo_tag?: string;
  /** id загруженного образа Orbit. */
  orbit_image?: string;
  /** Версия из подписанного релиза (GET /api/updates/controller, orbit.available). */
  orbit_release?: string;
  confirm_unverified?: boolean;
  /** Установка образа из файла без подписи релиза. */
  confirm_unsigned?: boolean;
}
export interface ControllerPlan {
  komodo: { from: string; to: { tag: string; core: string; periphery: string }; verified: boolean; km_image: string } | null;
  orbit: {
    to: { id: string; tag: string; image_id: string; version: string };
    source: 'release' | 'file';
    signed: boolean;
    /** Отличия compose сверх строк образа («поле: было → стало», секреты скрыты). */
    compose_diff: string[];
    /** Новый compose.yaml целиком: в ответ API не отдаётся. */
    compose: string;
  } | null;
  server: string;
  window_minutes: number;
  steps: { id: string; summary: string; dangerous: boolean }[];
  hash: string;
}

export interface Pending { procedure_id: number; window_id: number | null; komodo_tag: string | null; orbit_tag: string | null; backup_id: number | null }
const pending = (db: Db): Pending | null => JSON.parse(getSetting(db, 'controller.upgrade_pending') ?? 'null') as Pending | null;
const setPending = (db: Db, p: Pending | null) => (p ? setSetting(db, 'controller.upgrade_pending', JSON.stringify(p)) : void db.prepare("DELETE FROM settings WHERE key = 'controller.upgrade_pending'").run());
let starting = false;
export const isUpgrading = (db: Db): boolean => starting || !!pending(db);

/** Предел вывода рендера: compose и отличия. */
const MAX_RENDER = 65536;
/**
 * Подготовка нового образа на контроллере, служба при этом не меняется: скачивание по digest с повтором (без expected) и рендер compose.yaml
 * из НОВОГО образа по действующему файлу. Запускается по ID, и только после того, как ID сверен с expected (ID загруженного файла):
 * тег мог перевесить другой docker load. --user 0:0: compose после обновления принадлежит root с правами 600.
 */
async function prepareImage(d: ControllerDeps, ref: string, expected: string | null): Promise<{ image_id: string; compose: string; diff: string[] }> {
  const pull = !expected;
  const image = q(ref);
  const script = [
    `[ -f ${HOST_ORBIT_COMPOSE} ] || { echo "нет файла ${HOST_ORBIT_COMPOSE}"; exit 1; }`,
    ...(pull ? pullLines(ref) : []),
    `ID=$(docker image inspect -f '{{.Id}}' ${image}) || exit 1; echo "ORBIT_IMAGE_ID=$ID"`,
    ...(expected ? [`[ "$ID" = ${q(expected)} ] || exit 0`] : []),
    'T=$(mktemp -d) || exit 1',
    `timeout 120 docker run --rm --name orbit-render-$$ --pull never --network none --user 0:0 --cap-drop ALL --security-opt no-new-privileges --read-only --memory 256m -v ${HOST_ORBIT_COMPOSE}:/in/compose.yaml:ro "$ID" node server/src/cli/render-controller-orbit.ts --from /in/compose.yaml --image ${image} >"$T/out" 2>"$T/err"; RC=$?`,
    // timeout завершает только клиент docker: контейнер убирается отдельно
    '[ $RC != 124 ] || { docker rm -f orbit-render-$$ >/dev/null 2>&1; echo "рендер не уложился в 120 с" >"$T/err"; }',
    `echo ORBIT_ERR_BEGIN; head -c ${MAX_RENDER} "$T/err" | base64; echo ORBIT_ERR_END`,
    `[ "$(wc -c <"$T/err")" -le ${MAX_RENDER} ] || echo ORBIT_ERR_CUT`,
    `echo ORBIT_OUT_BEGIN; head -c ${MAX_RENDER} "$T/out" | base64; echo ORBIT_OUT_END`,
    `[ "$(wc -c <"$T/out")" -le ${MAX_RENDER} ] || RC=1`,
    'rm -rf "$T"; echo "ORBIT_RENDER_RC=$RC"',
  ].join('\n');
  let r: { lines: string[]; exitCode: number | null };
  try {
    r = await d.client.executeTerminal(d.config.controller!.serverName, hostCommand(script, true), 'orbit-image-load', 15 * 60_000);
  } catch (e) {
    throw new ControllerRefusal('komodo_unavailable', `Komodo не ответил: ${msg(e)}`);
  }
  const lines = r.lines.map((l) => l.trim());
  const image_id = /^ORBIT_IMAGE_ID=(sha256:[0-9a-f]{64})$/m.exec(lines.join('\n'))?.[1];
  if (r.exitCode !== 0 || !image_id) {
    throw new ControllerRefusal(pull ? 'pull_failed' : 'image_missing', `Образ ${ref} ${pull ? 'не скачан на контроллер' : 'не найден на контроллере'}: ${lines.filter(Boolean).slice(-3).join(' ').slice(0, 300)}. Ничего не менялось, повтор безопасен.`);
  }
  if (expected && image_id !== expected) throw new ControllerRefusal('image_changed', `Тег ${ref} на контроллере указывает на другой образ: удалите запись и загрузите файл заново.`);
  const block = (name: string): string => {
    const [a, b] = [lines.indexOf(`ORBIT_${name}_BEGIN`), lines.indexOf(`ORBIT_${name}_END`)];
    return a < 0 || b < a ? '' : Buffer.from(lines.slice(a + 1, b).join(''), 'base64').toString('utf8');
  };
  const [compose, errors] = [block('OUT'), block('ERR').split('\n').filter(Boolean)];
  if (!lines.includes('ORBIT_RENDER_RC=0') || !compose) {
    // только первая строка: разбор YAML цитирует файл, а в нём могут быть секреты администратора
    throw new ControllerRefusal('render_failed', `Новый образ не смог собрать compose.yaml, обновление невозможно: ${(errors[0] ?? 'причина не получена').slice(0, 1000)}`);
  }
  const diff = errors.filter((l) => l.startsWith('services.'));
  if (lines.includes('ORBIT_ERR_CUT')) diff.push('показаны не все отличия: вывод рендера длиннее предела');
  return { image_id, compose, diff };
}

/** Модули, роли которых стоят в применённой топологии. */
function usedModules(registry: ModuleRegistry, t: Topology): string[] {
  const names = t.servers.flatMap((s) => [...s.roles, ...(s.adopted ?? []).flatMap((p) => Object.keys(p.roles)), ...(s.adopted_static ?? []).map((a) => a.role)]
    .flatMap((role) => (role === 'ingress' ? (s.ingress && s.ingress !== 'external' ? [`ingress-${s.ingress}`] : []) : registry.roleOwner(role)?.module.id ?? [])));
  return [...new Set(names)].sort();
}

function requireModules(d: ControllerDeps, t: Topology, offered: string[], version: string): void {
  const lost = usedModules(d.registry, t).filter((m) => !offered.includes(m));
  if (lost.length) throw new ControllerRefusal('modules_missing', `В Orbit ${version} нет модулей, роли которых стоят на серверах: ${lost.join(', ')}. Уберите эти роли или установите образ с этими модулями.`);
}

async function planOrbit(d: ControllerDeps, t: Topology, req: ControllerRequest, disk: (image: string) => Promise<boolean>): Promise<{ orbit: NonNullable<ControllerPlan['orbit']>; steps: ControllerPlan['steps'] }> {
  const current = d.version ?? ORBIT_VERSION;
  const steps: ControllerPlan['steps'] = [];
  let to: NonNullable<ControllerPlan['orbit']>['to'];
  let signed = true;
  let prepared: Awaited<ReturnType<typeof prepareImage>>;
  if (req.orbit_release) {
    const { available } = readRelease(d.db, current, d.releaseKeys);
    if (compareSemver(req.orbit_release, current)! <= 0) throw new ControllerRefusal('downgrade', `Работает Orbit ${current}: установить можно только более новую версию.`);
    if (!available?.signed || !available.image || available.version !== req.orbit_release) throw new ControllerRefusal('no_release', `Подписанного релиза ${req.orbit_release} нет среди найденных: проверьте версии заново.`);
    requireModules(d, t, available.modules, available.version);
    await disk(available.image);
    prepared = await prepareImage(d, available.image, null);
    to = { id: available.version, tag: available.image, image_id: prepared.image_id, version: available.version };
    steps.push({ id: 'download', summary: `Образ Orbit ${available.version} скачан по digest на контроллер (подпись релиза проверена, коммит ${available.commit ?? 'не указан'})`, dangerous: false });
  } else {
    const img = readImages(d.db, d.releaseKeys).find((i) => i.id === req.orbit_image);
    if (!img) throw new ControllerRefusal('no_image', 'Образ Orbit не найден среди загруженных.');
    if (!img.modules) throw new ControllerRefusal('reupload', 'Образ загружен прежней версией Orbit: удалите его и загрузите файл заново.');
    if (compareSemver(img.version, current)! < 0) throw new ControllerRefusal('downgrade', `В образе версия ${img.version}, работает ${current}: понижение версии запрещено.`);
    signed = !!img.signed;
    // до подтверждения код неподписанного образа не запускается (рендер compose это уже запуск)
    if (!signed && !req.confirm_unsigned) throw new ControllerRefusal('unsigned', `Происхождение образа ${img.tag} не проверено: ${img.signature_note ?? 'подписи релиза нет'}. Для установки нужен confirm_unsigned.`);
    requireModules(d, t, img.modules, img.version);
    await disk(img.tag);
    prepared = await prepareImage(d, img.tag, img.image_id);
    to = { id: img.id, tag: img.tag, image_id: img.image_id, version: img.version };
    if (!signed) steps.push({ id: 'unsigned', summary: `Происхождение образа ${img.tag} НЕ проверено (${img.signature_note ?? 'подписи релиза нет'}). Код из него получит управление всеми серверами: продолжайте, только если сами знаете, откуда файл`, dangerous: true });
  }
  steps.push({ id: 'orbit', summary: `Orbit: образ ${to.tag} (${to.version}), compose.yaml по шаблону нового образа${prepared.diff.length ? `, отличий сверх образа: ${prepared.diff.length}` : ''}. Orbit перезапустится, интерфейс потеряет связь; при сбое возвращаются прежние compose, образ и снимок базы`, dangerous: true });
  return { orbit: { to, source: req.orbit_release ? 'release' : 'file', signed, compose_diff: prepared.diff, compose: prepared.compose }, steps };
}

export async function planController(d: ControllerDeps, req: ControllerRequest): Promise<ControllerPlan> {
  if (!d.config.controller) throw new ControllerRefusal('no_controller', 'Orbit не знает имя сервера контроллера (ORBIT_CONTROLLER_SERVER).');
  const t = appliedTopology(d.db);
  const ctl = t?.servers.find((s) => s.roles.includes('controller'));
  if (!t || !ctl) throw new ControllerRefusal('not_applied', 'План ещё ни разу не применяли: копия контроллера перед обновлением невозможна.');
  if (!req.komodo_tag && !req.orbit_image && !req.orbit_release) throw new ControllerRefusal('nothing', 'Не выбрано, что обновлять.');
  if (req.orbit_image && req.orbit_release) throw new ControllerRefusal('nothing', 'Выберите что-то одно: релиз или загруженный образ Orbit.');
  if (isUpgrading(d.db)) throw new ControllerRefusal('busy', 'Обновление контроллера уже идёт.');
  // без роли или ключа копия точно не сделается: отказ до скачивания образа и подтверждения, а не после
  if (!backupServers(d).includes(ctl.id)) throw new ControllerRefusal('no_backup_role', 'Перед обновлением нужна копия контроллера, а бэкапы не настроены. Включите «Делать бэкапы» на экране «Бэкапы», примените план и повторите обновление.');
  if (!hasKey(d.db)) throw new ControllerRefusal('no_backup_key', 'Перед обновлением нужна копия контроллера, а ключа шифрования бэкапов нет. Создайте его на экране «Настройки» и повторите обновление.');
  const steps: ControllerPlan['steps'] = [{ id: 'backup', summary: `Копия контроллера (pre_update) сервера ${ctl.id}; без успешной копии обновление не начинается`, dangerous: false }];
  let komodo: ControllerPlan['komodo'] = null;
  if (req.komodo_tag) {
    const tag = stripV(req.komodo_tag);
    if (!/^\d+\.\d+\.\d+$/.test(tag)) throw new ControllerRefusal('bad_tag', 'Версия Komodo должна быть вида X.Y.Z.');
    let from: string;
    try {
      from = stripV((await d.client.getVersion()).version);
    } catch (e) {
      throw new ControllerRefusal('komodo_unavailable', `Komodo не ответил, версия Core неизвестна: ${msg(e)}`);
    }
    if (from === tag) throw new ControllerRefusal('same_version', `Core уже версии ${tag}.`);
    // откат Komodo на младший патч официально не подтверждён
    if (isOlder(tag, from)) throw new ControllerRefusal('downgrade', `Core версии ${from}: вернуться на более раннюю ${tag} нельзя.`);
    // дамп и откат БД идут утилитой km версии работающего Core (from), а не новой
    let kmImage: string;
    try {
      kmImage = requireKomodoCliImage(from);
    } catch (e) {
      throw new ControllerRefusal('compat_unknown', msg(e));
    }
    const verified = isKomodoVerified(tag);
    // другая minor (например 2.4: меняет шифрование БД и ключей) не подтверждается флагом: только после проверки и записи в compat.yaml
    if (!verified && !isKomodoSameMinor(tag)) throw new ControllerRefusal('incompatible', `Версия Komodo ${tag} несовместима: её minor отличается от проверенных в installer/compat.yaml, подтвердить установку нельзя.`);
    if (!verified && !req.confirm_unverified) throw new ControllerRefusal('unverified', `Версия Komodo ${tag} не проверена Orbit (нет в installer/compat.yaml). Для установки нужен confirm_unverified.`);
    const c = loadControllerCompat().sources.komodo.images;
    let core: string, periphery: string;
    try {
      const release = komodoDigests(tag);
      [core, periphery] = await Promise.all([release?.core ?? fetchDigest(d.fetch ?? fetch, c.core, tag), release?.periphery ?? fetchDigest(d.fetch ?? fetch, c.periphery, tag)]);
    } catch (e) {
      throw new ControllerRefusal('digest_unknown', `Digest образов Komodo ${tag} не получен: ${msg(e)}`);
    }
    komodo = { from, to: { tag, core, periphery }, verified, km_image: kmImage };
    steps.push({ id: 'komodo', summary: `Komodo Core и periphery контроллера ${from} → ${tag} (образы по digest; новая версия сама обновит свою базу, перед этим снимаются дамп и ключи для отката). Всем придётся войти заново. Core и интерфейс Komodo недоступны несколько минут${verified ? '' : `. Версии ${tag} нет в compat.yaml: копия контроллера после обновления будет отказывать, пока версию не добавят (digest образа cli)`}`, dangerous: true });
  }
  // один раз на план: после отказов, которым сервер не нужен, но до скачивания образа
  let checked: Promise<boolean> | undefined;
  // образы Komodo ещё не скачаны: с ними предел полный
  const disk = (image: string | null = null) => (checked ??= requireDisk(d, komodo ? null : image));
  let orbit: ControllerPlan['orbit'] = null;
  if (req.orbit_image || req.orbit_release) {
    const planned = await planOrbit(d, t, req, disk);
    orbit = planned.orbit;
    steps.push(...planned.steps);
  }
  // число свободных ГБ в план не пишется: от него менялся бы hash
  if (!(await disk())) steps.push({ id: 'disk', summary: 'Свободное место на контроллере узнать не удалось: проверьте его командой df -h /', dangerous: false });
  steps.push({ id: 'after', summary: 'Periphery на серверах обновляются отдельным шагом после успеха (по кнопке, по одному серверу)', dangerous: false });
  const plan: ControllerPlan = { komodo, orbit, server: ctl.id, window_minutes: t.maintenance?.update_window_minutes ?? DEFAULT_WINDOW_MIN, steps, hash: '' };
  plan.hash = createHash('sha256').update(JSON.stringify({ ...plan, hash: undefined })).digest('hex');
  return plan;
}

// ---------------------------------------------------------------- запуск
/** Перезапуск Core или агентов оборвал бы идущие выкатки, восстановление и бэкапы. */
function refuseChanging(db: Db): void {
  const why = changing(db) ?? (anyBusy() ? 'бэкап или другая операция с копиями' : null);
  if (why) throw new ControllerRefusal('busy', `Идёт ${why}: обновление можно начать после.`);
}

/**
 * Окно обслуживания и копия контроллера, затем скрипт на хосте. Возвращает id процедуры сразу; дальше идёт фоном, итог пишет finalizeUpgrade
 * (после перезапуска Orbit или по таймеру). Без успешной копии юнит не запускается.
 */
export function startControllerUpdate(d: ControllerDeps, plan: ControllerPlan, author: string): { id: number; done: Promise<void> } {
  if (isUpgrading(d.db)) throw new ControllerRefusal('busy', 'Обновление контроллера уже идёт.');
  if (loading) throw new ControllerRefusal('busy', 'Идёт загрузка образа Orbit: обновление после неё.');
  refuseChanging(d.db);
  starting = true;
  const id = startProcedure(d.db, 'controller.update', author, { plan: { komodo: plan.komodo, orbit: plan.orbit?.to ?? null }, stage: 'backup' });
  const stage = (s: string) => d.db.prepare("UPDATE procedures SET details = json_set(details, '$.stage', ?) WHERE id = ?").run(s, id);
  const w = d.db.prepare('INSERT INTO maintenance_windows (title, starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('Обновление контроллера', (d.now ?? (() => new Date()))().toISOString(), plan.window_minutes, 'none', JSON.stringify([`server:${plan.server}`]), new Date().toISOString());
  const windowId = Number(w.lastInsertRowid);
  const abort = (error: string, status: 'failed' | 'unknown' = 'failed') => {
    d.db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(windowId);
    finishProcedure(d.db, id, status, error);
    // итог для экрана: без controller.upgrade_last опрос интерфейса не узнал бы, что процедура закончилась до запуска юнита
    setSetting(d.db, 'controller.upgrade_last', JSON.stringify({ at: new Date().toISOString(), state: status, error, steps: [], komodo: plan.komodo?.to.tag ?? null, orbit: plan.orbit?.to.tag ?? null, procedure_id: id } satisfies LastUpgrade));
    enqueue(d.db, 'controller.update', { result: status, error, steps: [], komodo: plan.komodo?.to.tag ?? null, orbit: plan.orbit?.to.tag ?? null, procedure_id: id });
  };
  const done = (async () => {
    try {
      const b = await (d.backup ?? defaultBackup)(d, plan.server, author, 'controller');
      if (!b.ok) return abort(`Копия контроллера не сделана, обновление не начато: ${b.error}`);
      setPending(d.db, { procedure_id: id, window_id: windowId, komodo_tag: plan.komodo?.to.tag ?? null, orbit_tag: plan.orbit?.to.tag ?? null, backup_id: b.backupId });
      stage('upgrade');
      try {
        await launchUpgrade(d, plan);
      } catch (e) {
        // отказ до запуска юнита: ничего не менялось; неизвестный исход запуска оставляет итог за скриптом (finalize сверит result.json)
        if (e instanceof ControllerRefusal && e.code === 'launch_unknown') return void d.log.warn({ err: e.message }, 'обновление контроллера: исход запуска неизвестен');
        setPending(d.db, null);
        return abort(msg(e));
      }
    } catch (e) {
      abort(`исход неизвестен: ${msg(e)}`, 'unknown');
    } finally {
      starting = false;
    }
  })();
  return { id, done };
}

/** Кладёт скрипт и параметры в каталог обновления и запускает юнит. Повторный запуск при активном юните ничего не запускает. */
export async function launchUpgrade(d: Pick<ControllerDeps, 'config' | 'client'>, plan: ControllerPlan): Promise<void> {
  const dir = upgradeDir(d.config);
  // каталог удаляется только когда юнит не работает: иначе у живого скрипта пропали бы файлы
  const active = await d.client.executeTerminal(d.config.controller!.serverName, hostCommand(`systemctl is-active --quiet ${UPGRADE_UNIT}`, true), 'orbit-upgrade', 60_000).catch(() => null);
  if (!active || active.exitCode === null) throw new ControllerRefusal('launch_failed', 'Состояние юнита обновления не определено: ничего не менялось.');
  if (active.exitCode === 0) throw new ControllerRefusal('busy', `Юнит ${UPGRADE_UNIT} уже работает: дождитесь его завершения.`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // обновление Orbit выполняет скрипт нового образа (копируется на хосте ниже), только Komodo: свой
  if (plan.orbit) await writeFile(join(dir, ORBIT_COMPOSE_FILE), plan.orbit.compose, { mode: 0o600 });
  else {
    await copyFile(SCRIPT, join(dir, 'controller-upgrade.sh'));
    await chmod(join(dir, 'controller-upgrade.sh'), 0o700);
  }
  const env = [
    `DO_KOMODO=${plan.komodo ? 1 : 0}`, `DO_ORBIT=${plan.orbit ? 1 : 0}`,
    ...(plan.komodo ? [`KM_IMAGE=${q(plan.komodo.km_image)}`, `CORE_VERSION=${q(plan.komodo.to.tag)}`, `FROM_VERSION=${q(plan.komodo.from)}`, `CORE_IMAGE=${q(`${loadControllerCompat().sources.komodo.images.core}:${plan.komodo.to.tag}@${plan.komodo.to.core}`)}`, `PERIPHERY_IMAGE=${q(`${loadControllerCompat().sources.komodo.images.periphery}:${plan.komodo.to.tag}@${plan.komodo.to.periphery}`)}`] : []),
    ...(plan.orbit ? [`ORBIT_IMAGE=${q(plan.orbit.to.tag)}`, `ORBIT_IMAGE_ID=${q(plan.orbit.to.image_id)}`, `ORBIT_COMPOSE_FILE=${q(ORBIT_COMPOSE_FILE)}`] : []),
  ].join('\n');
  await writeFile(join(dir, 'upgrade.env'), `${env}\n`, { mode: 0o600 });
  const now = new Date().toISOString();
  await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'running', started: now, updated: now, steps: [], error: null }), { mode: 0o644 });
  const script = [
    `systemctl is-active --quiet ${UPGRADE_UNIT} && { echo "юнит ${UPGRADE_UNIT} уже работает"; exit 0; }`,
    'set -e',
    ...(plan.orbit ? [
      `[ "$(docker image inspect -f '{{.Id}}' ${q(plan.orbit.to.tag)})" = ${q(plan.orbit.to.image_id)} ]`,
      `C=$(docker create ${q(plan.orbit.to.image_id)})`,
      `docker cp "$C:${IMAGE_SCRIPT}" ${HOST_UPGRADE_DIR}/controller-upgrade.sh || { docker rm -v "$C" >/dev/null; exit 1; }`,
      'docker rm -v "$C" >/dev/null',
      `[ -f ${HOST_UPGRADE_DIR}/controller-upgrade.sh ] && [ ! -L ${HOST_UPGRADE_DIR}/controller-upgrade.sh ]`,
    ] : []),
    `printf %s ${q(UNIT_FILE)} >/etc/systemd/system/${UPGRADE_UNIT}.service`,
    'systemctl daemon-reload',
    `systemctl reset-failed ${UPGRADE_UNIT} 2>/dev/null || true`,
    `systemctl enable --quiet ${UPGRADE_UNIT}`,
    `systemctl start --no-block ${UPGRADE_UNIT}`,
  ].join('\n');
  const r = await d.client.executeTerminal(d.config.controller!.serverName, hostCommand(script, true), 'orbit-upgrade', 60_000).catch((e: unknown) => {
    // обрыв терминала мог случиться уже после запуска юнита: исход неизвестен, итог покажет result.json
    throw new ControllerRefusal('launch_unknown', `Исход запуска юнита неизвестен: ${msg(e)}`);
  });
  if (r.exitCode === null) throw new ControllerRefusal('launch_unknown', 'Исход запуска юнита неизвестен.');
  if (r.exitCode !== 0) throw new ControllerRefusal('launch_failed', `Не удалось запустить юнит обновления (код ${r.exitCode}): ничего не менялось.`);
}

// ---------------------------------------------------------------- итог
export interface UpgradeResult { state: 'running' | 'ok' | 'failed'; started: string; updated: string; steps: { step: string; ok: boolean; at: string; error?: string; rolled_back?: boolean; note?: string }[]; error: string | null }
export async function readUpgradeResult(config: Pick<Config, 'dataDir'>): Promise<UpgradeResult | null> {
  try {
    return JSON.parse(await readFile(join(upgradeDir(config), 'result.json'), 'utf8')) as UpgradeResult;
  } catch {
    return null;
  }
}
export interface LastUpgrade { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: UpgradeResult['steps']; komodo: string | null; orbit: string | null; procedure_id: number }

/**
 * После перезапуска Orbit (и по таймеру, пока юнит работает): итог result.json в журнал, настройку controller.upgrade_last, Telegram,
 * закрытие окна, удаление каталога. state running оставляет всё как есть; running дольше часа без записей скрипта = «исход неизвестен».
 * uptimeMs: время работы Orbit; простой выключенного сервера молчанием скрипта не считается (иначе каталог удалился бы до продолжения).
 * Возвращает true, пока обновление ещё идёт.
 */
let finalizing = false;
export async function finalizeUpgrade(db: Db, config: Pick<Config, 'dataDir'>, getVersion?: () => Promise<string>, uptimeMs = Infinity): Promise<boolean> {
  // флаг до первого await: два параллельных вызова (таймер и старт) не завершат процедуру и не отправят сообщение дважды
  if (finalizing) return true;
  finalizing = true;
  try {
    return await finalizeOnce(db, config, getVersion, uptimeMs);
  } finally {
    finalizing = false;
  }
}
async function finalizeOnce(db: Db, config: Pick<Config, 'dataDir'>, getVersion: (() => Promise<string>) | undefined, uptimeMs: number): Promise<boolean> {
  const p = pending(db);
  if (!p) {
    if (existsSync(upgradeDir(config)) && !starting) await rm(upgradeDir(config), { recursive: true, force: true });
    return false;
  }
  const r = await readUpgradeResult(config);
  let state: LastUpgrade['state'];
  let error: string | null;
  let steps: UpgradeResult['steps'] = [];
  if (!r) {
    if (starting) return true; // скрипт ещё не положен
    state = 'unknown'; error = 'Файл итога не найден: исход обновления неизвестен, проверьте контейнеры контроллера.';
  } else if (r.state === 'running') {
    if (Math.min(Date.now() - Date.parse(r.updated), uptimeMs) < STALE_RUNNING_MS) return true;
    state = 'unknown'; error = 'Скрипт обновления давно не писал итог: исход неизвестен. Если обновлялся Komodo, дамп его базы может лежать на контроллере в /opt/orbit/upgrade-tmp или /opt/orbit/komodo-dump-*: не удаляйте его, пока не проверите Komodo.'; steps = r.steps;
  } else {
    state = r.state; error = r.error; steps = r.steps;
  }
  // сверка версии Core через API (служебным ключом) после старта Orbit: «подтверждена» или «не подтверждена» в итоге процедуры
  if (p.komodo_tag && steps.some((s) => s.step === 'komodo' && s.ok)) {
    let note: string;
    let ok = false;
    try {
      const v = getVersion ? stripV(await getVersion()) : null;
      ok = v === p.komodo_tag;
      note = v === null ? 'версия не проверялась' : ok ? `версия Core ${v} подтверждена через API` : `Core отвечает версией ${v}, ожидалась ${p.komodo_tag}: версия не подтверждена`;
    } catch (e) {
      note = `версия Core не подтверждена: GetVersion не ответил (${msg(e)})`;
    }
    steps = [...steps, { step: 'version', ok, at: new Date().toISOString(), note }];
  }
  setPending(db, null);
  if (p.window_id) db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(p.window_id);
  const done = steps.some((s) => s.step === 'komodo' && s.ok);
  if ((state === 'ok' || done) && p.komodo_tag) setSetting(db, 'controller.komodo_tag', p.komodo_tag); // Komodo мог быть обновлён, сбой позже (Orbit)
  db.prepare('UPDATE procedures SET details = json_set(details, \'$.steps\', json(?), \'$.stage\', \'done\') WHERE id = ?').run(JSON.stringify(steps), p.procedure_id);
  finishProcedure(db, p.procedure_id, state === 'ok' ? 'succeeded' : state, error ?? undefined, true);
  addRevision(db, 'controller-upgrade', state === 'ok' ? 'Контроллер обновлён' : 'Обновление контроллера не удалось', { state, error, steps });
  setSetting(db, 'controller.upgrade_last', JSON.stringify({ at: new Date().toISOString(), state, error, steps, komodo: p.komodo_tag, orbit: p.orbit_tag, procedure_id: p.procedure_id } satisfies LastUpgrade));
  enqueue(db, 'controller.update', { result: state, error, steps, komodo: p.komodo_tag, orbit: p.orbit_tag, procedure_id: p.procedure_id, backup_id: p.backup_id });
  await rm(upgradeDir(config), { recursive: true, force: true });
  return false;
}

export function startUpgradeWatcher(db: Db, config: Pick<Config, 'dataDir'>, log: { warn(o: object, m: string): void }, getVersion?: () => Promise<string>): { stop(): void } {
  const tick = () => void finalizeUpgrade(db, config, getVersion, process.uptime() * 1000).catch((e: unknown) => log.warn({ err: msg(e) }, 'сверка обновления контроллера'));
  tick();
  // файл образа, загрузку которого оборвал перезапуск Orbit: до 3 ГиБ, продолжить её нельзя
  void rm(imagesDir(config), { recursive: true, force: true }).catch((e: unknown) => log.warn({ err: msg(e) }, 'уборка недогруженных образов'));
  const timer = setInterval(tick, 5000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

// ---------------------------------------------------------------- periphery серверов
export interface ServerOutcome { server: string; state: 'updated' | 'current' | 'skipped' | 'failed' | 'unknown'; detail?: string }
let serversRunning = false;
export const serversUpdating = () => serversRunning;

/** Официальный скрипт установки periphery нужной версии (не проверено). Не конвейер: иначе сбой curl даёт код 0, и ошибка видна лишь по таймауту. */
export const peripheryCommand = (tag: string) =>
  `S=; [ "$(id -u)" = 0 ] || S=sudo; P=$(curl -fsSL https://raw.githubusercontent.com/moghtech/komodo/v${tag}/scripts/setup-periphery.py) && [ -n "$P" ] && printf '%s\\n' "$P" | $S python3 - --version v${tag}`;

/**
 * Серверы по одному: скрипт `setup-periphery.py --version` через терминал Komodo. Скрипт перезапускает periphery, терминал при этом закрывается:
 * обрыв (exitCode null или ошибка запроса) ожидаем и сбоем не считается, как и ответ, который так и не закрылся; успех определяется по версии сервера в Komodo после переподключения.
 * Недоступный сервер пропускается с предупреждением, остальные обновляются.
 */
export async function updateServers(d: ControllerDeps, author: string): Promise<{ id: number; done: Promise<ServerOutcome[]> }> {
  if (serversRunning) throw new ControllerRefusal('busy', 'Обновление серверов уже идёт.');
  refuseChanging(d.db);
  const t = appliedTopology(d.db);
  if (!t) throw new ControllerRefusal('not_applied', 'План ещё ни разу не применяли.');
  serversRunning = true; // до первого await: два запроса подряд не пройдут оба
  const target = stripV((await d.client.getVersion().catch((e: unknown) => { serversRunning = false; throw new ControllerRefusal('komodo_unavailable', `Komodo не ответил: ${msg(e)}`); })).version);
  const names = t.servers.filter((s) => !s.roles.includes('controller')).map((s) => s.id);
  const id = startProcedure(d.db, 'controller.servers', author, { target, servers: names });
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const done = (async () => {
    const out: ServerOutcome[] = [];
    try {
      const list = async () => new Map((await d.client.listServers()).map((s) => [s.name, s.info]));
      for (const name of names) {
        const info = (await list()).get(name);
        if (!info) { out.push({ server: name, state: 'skipped', detail: 'сервера нет в Komodo' }); continue; }
        if (info.state !== 'Ok') { out.push({ server: name, state: 'skipped', detail: `сервер недоступен (${info.state ?? 'состояние неизвестно'}): обновите позже` }); continue; }
        if (stripV(info.version ?? '') === target) { out.push({ server: name, state: 'current' }); continue; }
        // ответ терминала может не закрыться после перезапуска periphery: версию опрашиваем сразу, терминал сообщает лишь о сбое скрипта
        const run: { exit: number | null } = { exit: null };
        void d.client.executeTerminal(name, peripheryCommand(target), 'orbit-periphery-update', 5 * 60_000).then((r) => { run.exit = r.exitCode; }, () => undefined);
        const deadline = Date.now() + (d.poll?.timeoutMs ?? 10 * 60_000);
        let ok = false;
        while (Date.now() < deadline && !ok && !run.exit) {
          await sleep(d.poll?.intervalMs ?? 5000);
          const i = (await list().catch(() => new Map<string, { state?: string; version?: string }>())).get(name);
          ok = i?.state === 'Ok' && stripV(i.version ?? '') === target;
        }
        if (!ok && run.exit) { out.push({ server: name, state: 'failed', detail: `скрипт setup-periphery.py завершился с кодом ${run.exit}` }); continue; }
        out.push(ok ? { server: name, state: 'updated' } : { server: name, state: 'unknown', detail: `версия ${target} в Komodo не подтверждена за отведённое время` });
      }
    } catch (e) {
      out.push({ server: '*', state: 'unknown', detail: `исход неизвестен: ${msg(e)}` });
    } finally {
      serversRunning = false;
    }
    const bad = out.filter((o) => o.state !== 'updated' && o.state !== 'current');
    const status = out.some((o) => o.state === 'unknown') ? 'unknown' : bad.length ? 'failed' : 'succeeded';
    d.db.prepare("UPDATE procedures SET details = json_set(details, '$.outcomes', json(?)) WHERE id = ?").run(JSON.stringify(out), id);
    finishProcedure(d.db, id, status, bad.map((o) => `${o.server}: ${o.state}${o.detail ? ` (${o.detail})` : ''}`).join('; ') || undefined);
    return out;
  })();
  return { id, done };
}

// ---------------------------------------------------------------- маршруты
function orbitState(d: Pick<ControllerRouteDeps, 'db' | 'config' | 'version' | 'releaseKeys'>) {
  const version = d.version ?? ORBIT_VERSION;
  const s = { ...readRelease(d.db, version, d.releaseKeys), keys: undefined };
  return { image: d.config.orbitImage ?? null, version, ...s, status: !s.checked_at || s.error ? 'unknown' : s.available ? 'update_available' : 'current' };
}

export type ControllerRouteDeps = Omit<ControllerDeps, 'client'> & { clientFor: ClientFactory };

export function registerControllerUpdates(app: FastifyInstance, d: ControllerRouteDeps) {
  const clientOf = (request: { session?: { jwt: string } }) => d.clientFor(request.session!.jwt) as unknown as ControllerClient;
  const deps = (request: { session?: { jwt: string } }): ControllerDeps => ({ ...d, client: clientOf(request) });
  const HTTP: Record<string, number> = { busy: 409, komodo_unavailable: 502, launch_failed: 502, outcome_unknown: 504 };
  const fail = (e: unknown, reply: { code(n: number): { send(b: object): unknown } }) => {
    if (e instanceof ControllerRefusal) return reply.code(HTTP[e.code] ?? 422).send({ error: e.code, message: e.message });
    if (e instanceof BackupError) return reply.code(422).send({ error: 'upload_failed', message: e.message });
    throw e;
  };

  /**
   * Состояние раздела «Контроллер». Orbit в нём:
   * orbit: { image, version (работающая), status: 'current' | 'update_available' | 'unknown' (не проверялось или проверка не удалась),
   *   checked_at, error (причина последней неудачной проверки, в том числе неверной подписи),
   *   available: null | { version, prerelease, signed, commit, image, modules, url (описание релиза) } }. Ставить можно только signed
   *   при status 'update_available'. Проверка: раз в сутки и POST /api/updates/check.
   * images[]: { id, tag, image_id, version, bytes, loaded_at, sha256, signed, signature_note, modules }.
   * POST /api/updates/controller: { orbit_release: версия | orbit_image: id, komodo_tag?, confirm_unsigned?, confirm_unverified? },
   * ответ { plan: { ..., orbit: { to, source: 'release' | 'file', signed, compose_diff: string[] } } }; отказ { error, message }:
   * downgrade, no_release, unsigned, modules_missing, pull_failed, render_failed, image_changed, image_missing, reupload, no_backup_role, no_backup_key.
   * План с релизом скачивает образ на контроллер и может идти несколько минут. Затем тот же запрос с confirm, hash, confirm_dangerous.
   * POST /api/updates/controller/orbit-image/:id/signature { sha256sums: текст файла, signature: base64 SHA256SUMS.sig }: подпись без интернета.
   */
  app.get('/api/updates/controller', async (request) => {
    const client = clientOf(request);
    const core = await client.getVersion().then((v) => stripV(v.version), (e: unknown) => ({ error: msg(e) }));
    const target = typeof core === 'string' ? core : null;
    // ошибка listServers не «всё хорошо»: серверы в статусе «неизвестно»
    let serversError = null as string | null;
    const servers = await client.listServers().then((l) => l.map((s) => ({ name: s.name, state: s.info?.state ?? null, version: s.info?.version ? stripV(s.info.version) : null })), (e: unknown) => { serversError = msg(e); return []; });
    const ctl = d.config.controller?.serverName;
    const v = d.db.prepare('SELECT * FROM versions WHERE module = ?').get(CONTROLLER_MODULE) as { available_tag: string | null; available_digest: string | null; verified: number; checked_at: string; error: string | null } | undefined;
    const available = v?.available_tag ?? null;
    const last = getSetting(d.db, 'controller.upgrade_last');
    const p = pending(d.db);
    return {
      komodo: {
        current: typeof core === 'string' ? core : null, current_error: typeof core === 'string' ? null : core.error, recorded: controllerKomodoTag(d.db),
        available, verified: !!v?.verified, compatible: !available || !!v?.verified || isKomodoSameMinor(available), checked_at: v?.checked_at ?? null, error: v?.error ?? null,
        status: !v || v.error || !target ? 'unknown' : available && available !== target ? 'update_available' : 'current',
      },
      images: readImages(d.db, d.releaseKeys),
      orbit: orbitState(d),
      running: isUpgrading(d.db), procedure_id: p?.procedure_id ?? null,
      last: last ? (JSON.parse(last) as LastUpgrade) : null,
      // серверы с periphery не той версии, что Core (после обновления контроллера: «устарело»)
      servers_error: serversError,
      servers: servers.filter((s) => s.name !== ctl).map((s) => ({ ...s, behind: target && s.version ? s.version !== target : null })),
    };
  });

  void app.register(async (sub) => {
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    sub.post('/api/updates/controller/orbit-image', { bodyLimit: MAX_IMAGE_BYTES }, async (request, reply) => {
      try {
        return reply.code(201).send(await uploadOrbitImage(deps(request), request.body as Readable, request.session!.username));
      } catch (e) {
        return fail(e, reply);
      }
    });
  });

  app.post<{ Params: { id: string }; Body: { sha256sums: string; signature: string } }>(
    '/api/updates/controller/orbit-image/:id/signature',
    { schema: { body: { type: 'object', required: ['sha256sums', 'signature'], additionalProperties: false, properties: { sha256sums: { type: 'string', maxLength: 20_000 }, signature: { type: 'string', maxLength: 200 } } } } },
    async (request, reply) => {
      try {
        return attachSignature(d, request.params.id, request.body.sha256sums, request.body.signature, request.session!.username);
      } catch (e) {
        return fail(e, reply);
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/updates/controller/orbit-image/:id', async (request, reply) => {
    try {
      return await deleteOrbitImage(deps(request), request.params.id, request.session!.username);
    } catch (e) {
      return fail(e, reply);
    }
  });

  /** Образы Orbit на диске контроллера; отдельно от состояния раздела: читаются с хоста и только по запросу. */
  app.get('/api/updates/controller/host-images', async (request, reply) => {
    try {
      return { images: await listHostImages(deps(request)) };
    } catch (e) {
      return fail(e, reply);
    }
  });
  app.post<{ Body: { ids: string[] } }>(
    '/api/updates/controller/host-images/remove',
    { schema: { body: { type: 'object', required: ['ids'], additionalProperties: false, properties: { ids: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' } } } } } },
    async (request, reply) => {
      try {
        return await removeOldImages(deps(request), request.body.ids, request.session!.username);
      } catch (e) {
        return fail(e, reply);
      }
    },
  );

  app.post<{ Body: ControllerRequest & { confirm?: boolean; hash?: string; confirm_dangerous?: boolean } }>(
    '/api/updates/controller',
    { schema: { body: { type: 'object', additionalProperties: false, properties: {
      komodo_tag: { type: 'string', maxLength: 32 }, orbit_image: { type: 'string', maxLength: 64 }, orbit_release: { type: 'string', maxLength: 64 },
      confirm_unverified: { type: 'boolean' }, confirm_unsigned: { type: 'boolean' },
      confirm: { type: 'boolean' }, hash: { type: 'string' }, confirm_dangerous: { type: 'boolean' },
    } } } },
    async (request, reply) => {
      const b = request.body;
      try {
        const x = deps(request);
        const plan = await planController(x, b);
        if (!b.confirm) return { plan: { ...plan, orbit: plan.orbit && { ...plan.orbit, compose: undefined } }, needs_confirm: ['confirm', 'hash', 'confirm_dangerous'] };
        if (!b.hash) return reply.code(400).send({ error: 'hash_required', message: 'Для запуска передайте hash плана.' });
        if (b.hash !== plan.hash) return reply.code(409).send({ error: 'plan_stale', message: 'План устарел, обновите.' });
        if (!b.confirm_dangerous) return reply.code(400).send({ error: 'confirm_dangerous', message: 'Обновление перезапускает Komodo и Orbit: нужно отдельное подтверждение.' });
        return reply.code(202).send({ procedure_id: startControllerUpdate(x, plan, request.session!.username).id });
      } catch (e) {
        return fail(e, reply);
      }
    },
  );

  app.post('/api/updates/controller/servers', async (request, reply) => {
    try {
      return reply.code(202).send({ procedure_id: (await updateServers(deps(request), request.session!.username)).id });
    } catch (e) {
      return fail(e, reply);
    }
  });
}
