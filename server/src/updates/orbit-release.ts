// Релизы Orbit (ADR 0009, ТЗ 13 и 17). Источник истины подписанный SHA256SUMS: версия, образ и список модулей берутся из release.json,
// чья сумма в нём записана. Ответ API GitHub только подсказывает, какой тег проверять. Доверенные ключи лежат в работающем образе.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { msg } from '../util.ts';
import { enqueue } from '../notifier/queue.ts';
import { compareSemver, get, throwIfRateLimited, VersionCheckError } from './versions.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
export const ORBIT_VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const GITHUB_API = 'https://api.github.com/repos/RoyMan810/Orbit/releases';
const GITHUB_DOWNLOAD = 'https://github.com/RoyMan810/Orbit/releases';
const KEY_NAMES = ['release', 'backup'];
const MAX_FILE = 1_000_000;
const ATTEMPTS = 4;
const SETTING = 'controller.orbit_release';
const NOTIFIED = 'controller.orbit_release_notified';
/** Образ по digest; реестр может быть с портом. Значение попадает в команды shell и в compose. */
const IMAGE = /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

/** Релиз не подписан, подписан чужим ключом или его файлы не сходятся: не предлагается. */
export class UnsignedRelease extends Error {}

export interface OrbitRelease {
  version: string;
  prerelease: boolean;
  signed: boolean;
  commit: string | null;
  image: string | null;
  modules: string[];
  /** Страница релиза с описанием. */
  url: string;
}
export interface ReleaseState { checked_at: string | null; error: string | null; available: OrbitRelease | null; keys?: string }

export interface ReleaseDeps {
  db: Db;
  log: { warn(o: object, m: string): void };
  fetch?: typeof fetch;
  now?: () => Date;
  /** Подмены для тестов: версия работающего Orbit, доверенные ключи, пауза между повторами. */
  version?: string;
  releaseKeys?: string[];
  retryMs?: number;
}

/**
 * Откуда берутся релизы. ORBIT_RELEASES_URL только для стенда: <адрес>/releases отдаёт список как API GitHub,
 * <адрес>/download/v<версия>/<имя> файлы релиза. Ключей эта переменная не меняет: подпись проверяется теми же, что в образе.
 */
function source(): { list: string; files: string; page: string } {
  const base = process.env.ORBIT_RELEASES_URL?.replace(/\/+$/, '');
  if (!base) return { list: `${GITHUB_API}?per_page=50`, files: `${GITHUB_DOWNLOAD}/download`, page: `${GITHUB_DOWNLOAD}/tag` };
  return { list: `${base}/releases`, files: `${base}/download`, page: `${base}/download` };
}

const trustedKeys = (releaseKeys?: string[]) => releaseKeys ?? KEY_NAMES.map((n) => readFileSync(join(ROOT, 'installer/keys', `${n}.pub.pem`), 'utf8'));
/** Отпечаток набора доверенных ключей: сохранённое «подписано» действительно только для того набора, с которым проверялось. */
export const keysFingerprint = (releaseKeys?: string[]) => createHash('sha256').update(trustedKeys(releaseKeys).map((k) => k.trim()).sort().join('\n')).digest('hex');

/** Подпись Ed25519 от всего файла SHA256SUMS; при успехе возвращает суммы по именам файлов. */
export function verifySums(d: ReleaseDeps, sums: Buffer, signature: Buffer): Map<string, string> {
  if (!trustedKeys(d.releaseKeys).some((k) => verify(null, sums, createPublicKey(k), signature))) throw new UnsignedRelease('подпись SHA256SUMS неверна: она сделана не ключами этого Orbit или файл изменён');
  return new Map([...sums.toString('utf8').matchAll(/^([0-9a-f]{64}) {2}(\S+)$/gm)].map((m) => [m[2], m[1]]));
}

/** Ошибка скачивания, которую повтор не исправит. */
class NoRetry extends VersionCheckError {}

/** Тело с пределом размера по ходу чтения, а не после него. */
async function readLimited(res: Response, what: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_FILE) throw new NoRetry(`${what} неожиданно большой`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Файл релиза; обрывы CDN и ответы 5xx повторяются. «Не подписан» это только 404 на SHA256SUMS или подпись: прочие отказы
 * (403, 451, 5xx, обрыв) значат «не проверено», прежний результат остаётся.
 */
async function download(d: ReleaseDeps, version: string, name: string): Promise<Buffer> {
  const url = `${source().files}/v${version}/${name}`;
  for (let n = 1; ; n++) {
    let why: string;
    try {
      const res = await get(d.fetch ?? fetch, url);
      if (res.status === 404 && name.startsWith('SHA256SUMS')) throw new UnsignedRelease(`в релизе ${version} нет файла ${name}: релиз не подписан или собран не полностью`);
      if (res.ok) return await readLimited(res, `файл ${name} релиза ${version}`);
      if (res.status < 500 && res.status !== 429) throw new NoRetry(`файл ${name} релиза ${version}: ответ ${res.status}`);
      why = `ответ ${res.status}`;
    } catch (e) {
      if (e instanceof UnsignedRelease || e instanceof NoRetry) throw e;
      why = msg(e);
    }
    if (n >= ATTEMPTS) throw new VersionCheckError(`файл ${name} релиза ${version} не скачан: ${why}`);
    await new Promise((r) => setTimeout(r, (d.retryMs ?? 2000) * n));
  }
}

export async function signedSums(d: ReleaseDeps, version: string): Promise<Map<string, string>> {
  const sums = await download(d, version, 'SHA256SUMS');
  return verifySums(d, sums, await download(d, version, 'SHA256SUMS.sig'));
}

async function signedRelease(d: ReleaseDeps, version: string): Promise<Pick<OrbitRelease, 'commit' | 'image' | 'modules'>> {
  const sums = await signedSums(d, version);
  const body = await download(d, version, 'release.json');
  if (sums.get('release.json') !== createHash('sha256').update(body).digest('hex')) throw new UnsignedRelease('сумма release.json не совпала с подписанной: файл изменён');
  let r: { version?: unknown; commit?: unknown; image?: unknown; modules?: unknown };
  try {
    r = JSON.parse(body.toString('utf8')) as typeof r;
  } catch {
    throw new UnsignedRelease('release.json не читается');
  }
  if (r.version !== version) throw new UnsignedRelease(`версия в release.json (${String(r.version)}) не равна тегу релиза v${version}`);
  if (typeof r.image !== 'string' || !IMAGE.test(r.image) || !r.image.split('@')[0].endsWith(`:${version}`)) throw new UnsignedRelease('образ в release.json задан не по digest или с другой версией');
  if (!Array.isArray(r.modules) || !r.modules.every((m) => typeof (m as { id?: unknown } | null)?.id === 'string')) throw new UnsignedRelease('в release.json нет списка модулей');
  return { commit: typeof r.commit === 'string' && /^[0-9a-f]{7,64}$/.test(r.commit) ? r.commit : null, image: r.image, modules: (r.modules as { id: string }[]).map((m) => m.id) };
}

/** Последняя проверка; релиз, который не новее работающей версии (после обновления), не показывается. */
export function readRelease(db: Db, current = ORBIT_VERSION, releaseKeys?: string[]): ReleaseState {
  const s = JSON.parse(getSetting(db, SETTING) ?? 'null') as ReleaseState | null;
  if (!s || s.keys !== keysFingerprint(releaseKeys)) return { checked_at: null, error: null, available: null };
  return { ...s, available: s.available && compareSemver(s.available.version, current)! > 0 ? s.available : null };
}

/**
 * Проверка новой версии Orbit: стабильный контроллер видит стабильные релизы, на предварительной версии ещё и предварительные.
 * Проверяется только самый новый. Не бросает: true, если проверка не удалась (это «не проверено», а не «обновлений нет»).
 */
export async function checkOrbitRelease(d: ReleaseDeps): Promise<boolean> {
  const current = d.version ?? ORBIT_VERSION;
  const previous = () => readRelease(d.db, current, d.releaseKeys).available;
  const state: ReleaseState = { checked_at: (d.now ?? (() => new Date()))().toISOString(), error: null, available: previous(), keys: keysFingerprint(d.releaseKeys) };
  try {
    const { list, page } = source();
    const res = await get(d.fetch ?? fetch, list, { headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
    throwIfRateLimited(res);
    if (!res.ok) throw new VersionCheckError(`список релизов Orbit: ответ ${res.status}`);
    const rows = (await res.json().catch(() => null)) as { tag_name?: unknown; prerelease?: unknown; draft?: unknown }[] | null;
    if (!Array.isArray(rows)) throw new VersionCheckError('список релизов Orbit: неожиданный ответ');
    const newest = rows
      .flatMap((x) => {
        const version = !x.draft && typeof x.tag_name === 'string' && x.tag_name.startsWith('v') ? x.tag_name.slice(1) : '';
        if (!(compareSemver(version, current)! > 0)) return [];
        const prerelease = version.includes('-') || !!x.prerelease;
        return prerelease && !current.includes('-') ? [] : [{ version, prerelease }];
      })
      .sort((a, b) => compareSemver(b.version, a.version)!)[0];
    state.available = null;
    if (newest) {
      const shown = { ...newest, url: `${page}/v${newest.version}` };
      try {
        state.available = { ...shown, signed: true, ...(await signedRelease(d, newest.version)) };
      } catch (e) {
        if (e instanceof UnsignedRelease) state.available = { ...shown, signed: false, commit: null, image: null, modules: [] };
        else state.available = previous();
        throw e;
      }
    }
  } catch (e) {
    state.error = msg(e);
    d.log.warn({ err: state.error }, 'версия Orbit: проверка не удалась');
  }
  setSetting(d.db, SETTING, JSON.stringify(state));
  // то же событие и порядок, что у Komodo и модулей: раз на версию, только для релиза с верной подписью (ТЗ 12.2)
  const found = state.available;
  if (!state.error && found?.signed && getSetting(d.db, NOTIFIED) !== found.version) {
    enqueue(d.db, 'update.available', { module: 'orbit', current, tag: found.version, prerelease: found.prerelease });
    setSetting(d.db, NOTIFIED, found.version);
  }
  return !!state.error;
}
