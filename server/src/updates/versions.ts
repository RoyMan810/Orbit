// Проверка новых версий образов модулей: GitHub Releases задают последний тег, HEAD манифеста в реестре даёт его digest.
// Формы запросов по документации GitHub REST (releases/latest) и Docker Registry HTTP API v2; живым реестрам и GitHub из Orbit
// ещё не предъявлялись. Источники объявляет манифест модуля (updates.sources).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { enqueue } from '../notifier/queue.ts';
import { knownVersions } from '../adoption/version.ts';
import { appliedTopology } from '../backup/run.ts';
import { setSetting } from '../setup/index.ts';
import { CONTROLLER_MODULE, controllerKomodoTag, isKomodoVerified, komodoDigests, loadControllerCompat } from './controller-compat.ts';
import { stacksUsing } from './module-update.ts';
import { currentOf, readLock } from './pins.ts';

type Fetch = typeof fetch;
export interface VersionDeps {
  db: Db;
  registry: ModuleRegistry;
  log: { warn(o: object, m: string): void };
  fetch?: Fetch;
  now?: () => Date;
  /** Фактическая версия Core (GetVersion); не ответил или не задан: записанная Orbit (controllerKomodoTag). */
  komodoVersion?: () => Promise<string>;
}

/** Ошибка источника: проверка не удалась, это «неизвестно», а не «обновлений нет». */
export class VersionCheckError extends Error {}
/** Лимит GitHub (403/429 или X-RateLimit-Remaining: 0): остальные запросы этого прогона не делаются. */
export class RateLimitError extends VersionCheckError {}

const TIMEOUT_MS = 15_000;
const UA = 'orbit-version-check';
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export const get = (f: Fetch, url: string, init: RequestInit = {}) =>
  f(url, { ...init, headers: { 'user-agent': UA, ...init.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((e: unknown) => {
    throw new VersionCheckError(`${new URL(url).host}: ${e instanceof Error ? e.message : String(e)}`);
  });

/** Отказ GitHub по лимиту запросов. */
export function throwIfRateLimited(res: Response): void {
  if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))) {
    throw new RateLimitError(`GitHub: лимит запросов исчерпан (${res.status})`);
  }
}

/** Последний релиз GitHub (без prerelease и черновиков): tag_name. */
export async function latestRelease(f: Fetch, repo: string): Promise<string> {
  const res = await get(f, `https://api.github.com/repos/${repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
  throwIfRateLimited(res);
  if (res.status === 404) throw new VersionCheckError(`GitHub ${repo}: нет опубликованных релизов`);
  if (!res.ok) throw new VersionCheckError(`GitHub ${repo}: ответ ${res.status}`);
  const tag = ((await res.json().catch(() => ({}))) as { tag_name?: unknown }).tag_name;
  if (typeof tag !== 'string' || !tag) throw new VersionCheckError(`GitHub ${repo}: в ответе нет tag_name`);
  return tag;
}

/**
 * Релиз Komodo для контроллера: самый новый релиз той же minor, что current, если он новее текущего; иначе самый новый релиз вообще
 * (интерфейс покажет его несовместимым). Смотрятся первые 100 релизов; prerelease, черновики и теги не вида vX.Y.Z пропускаются.
 */
export async function latestControllerRelease(f: Fetch, repo: string, current: string): Promise<string> {
  const res = await get(f, `https://api.github.com/repos/${repo}/releases?per_page=100`, { headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
  throwIfRateLimited(res);
  if (!res.ok) throw new VersionCheckError(`GitHub ${repo}: ответ ${res.status}`);
  const tags = ((await res.json().catch(() => [])) as { tag_name?: unknown; prerelease?: unknown; draft?: unknown }[])
    .filter((x) => !x.prerelease && !x.draft && typeof x.tag_name === 'string' && /^v\d+\.\d+\.\d+$/.test(x.tag_name))
    .map((x) => x.tag_name as string)
    .sort(newestFirst);
  if (!tags.length) throw new VersionCheckError(`GitHub ${repo}: нет опубликованных релизов`);
  // current не вида X.Y.Z (например 2.3 или 2.3.4-rc1): сравнивать не с чем, возвращается самый новый релиз
  if (!/^v?\d+\.\d+\.\d+$/.test(current)) return tags[0];
  const [cj, cn, cp] = semver(current);
  const same = tags.find((t) => { const [j, n] = semver(t); return j === cj && n === cn; });
  return same && semver(same)[2] > cp ? same : tags[0];
}

/**
 * Старший семвер-тег репозитория (X.Y.Z, с ведущим v или без; пре-релизы пропускаются). Для репозиториев без Releases
 * (remnawave/subscription-page публикует только теги, проверено по api.github.com). Смотрятся первые 100 тегов (GitHub отдаёт их от новых к старым).
 */
export async function latestTag(f: Fetch, repo: string): Promise<string> {
  const res = await get(f, `https://api.github.com/repos/${repo}/tags?per_page=100`, { headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
  throwIfRateLimited(res);
  if (!res.ok) throw new VersionCheckError(`GitHub ${repo}: ответ ${res.status}`);
  const names = ((await res.json().catch(() => [])) as { name?: unknown }[]).map((x) => x.name).filter((n): n is string => typeof n === 'string' && /^v?\d+\.\d+\.\d+$/.test(n));
  const best = names.sort(newestFirst)[0];
  if (!best) throw new VersionCheckError(`GitHub ${repo}: нет семвер-тегов`);
  return best;
}

/** `ghcr.io/o/r` и `postgres` (Docker Hub, library/) в реестр и репозиторий. */
export function parseImage(image: string): { registry: 'ghcr.io' | 'docker.io'; repo: string } {
  if (image.startsWith('ghcr.io/')) return { registry: 'ghcr.io', repo: image.slice('ghcr.io/'.length) };
  const hub = image.replace(/^docker\.io\//, '');
  if (/^[^/]*[.:][^/]*\//.test(hub)) throw new VersionCheckError(`реестр образа ${image} не поддерживается (только Docker Hub и ghcr.io)`);
  return { registry: 'docker.io', repo: hub.includes('/') ? hub : `library/${hub}` };
}

/** Digest тега по HEAD манифеста (анонимный токен); индекс multi-arch отдаёт digest индекса, как в images.lock. */
export async function fetchDigest(f: Fetch, image: string, tag: string): Promise<string> {
  const { registry, repo } = parseImage(image);
  const tokenUrl = registry === 'ghcr.io' ? `https://ghcr.io/token?scope=repository:${repo}:pull` : `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`;
  const tr = await get(f, tokenUrl);
  if (!tr.ok) throw new VersionCheckError(`${registry}: токен не выдан (${tr.status})`);
  const tj = (await tr.json().catch(() => ({}))) as { token?: string; access_token?: string };
  const token = tj.token ?? tj.access_token;
  if (!token) throw new VersionCheckError(`${registry}: в ответе токена нет token`);
  const base = registry === 'ghcr.io' ? 'https://ghcr.io' : 'https://registry-1.docker.io';
  const res = await get(f, `${base}/v2/${repo}/manifests/${encodeURIComponent(tag)}`, { method: 'HEAD', headers: { accept: MANIFEST_ACCEPT, authorization: `Bearer ${token}` } });
  if (res.status === 404) throw new VersionCheckError(`${image}:${tag}: тега нет в реестре`);
  if (res.status === 429) throw new VersionCheckError(`${registry}: лимит запросов (429)`);
  if (!res.ok) throw new VersionCheckError(`${image}:${tag}: реестр ответил ${res.status}`);
  const digest = res.headers.get('docker-content-digest');
  if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new VersionCheckError(`${image}:${tag}: в ответе нет Docker-Content-Digest`);
  return digest;
}

const stripV = (t: string) => t.replace(/^v/, '');
const semver = (t: string) => stripV(t).split('.').map(Number);
const newestFirst = (a: string, b: string) => { const [x, y] = [semver(a), semver(b)]; return (y[0] - x[0]) || (y[1] - x[1]) || (y[2] - x[2]); };
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
/** Старшинство по SemVer 2.0 (п. 11): отрицательное, если a старше b; null, если одна из строк не версия. */
export function compareSemver(a: string, b: string): number | null {
  const [x, y] = [SEMVER.exec(a), SEMVER.exec(b)];
  if (!x || !y) return null;
  for (const i of [1, 2, 3]) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  // предварительная версия старше релиза с тем же X.Y.Z
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const [p, q] = [x[4].split('.'), y[4].split('.')];
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const [n, m] = [/^\d+$/.test(p[i]), /^\d+$/.test(q[i])];
    if (n && m) return Number(p[i]) - Number(q[i]);
    if (n !== m) return n ? -1 : 1;
    return p[i] < q[i] ? -1 : 1;
  }
  return p.length - q.length;
}
/**
 * Тег образа, который можно сравнивать: X.Y.Z, -dev или предварительная версия с номером отдельным полем (-rc.N). Прочие суффиксы
 * (вариант образа 7.4.1-alpine, -rc10 без точки: по SemVer он старше -rc2) несравнимы, как раньше.
 */
const comparable = (t: string) => /^v?\d+\.\d+\.\d+(-(dev|(dev|alpha|beta|pre|rc)\.\d+))?$/.test(t);
/** a старше b; прочие теги сравнить нельзя: false. */
export const isOlder = (a: string, b: string) => comparable(a) && comparable(b) && compareSemver(a, b)! < 0;

/**
 * Проверенная версия: тег есть в images.lock модуля для этого образа или совпадает со значением ключа `compat_key` источника образа
 * в одной из записей `verified` compat.yaml (тег node 3.4.11 не «проверен» оттого, что панель 3.4.11 проверена). Без compat_key только images.lock.
 */
export function isVerified(registry: ModuleRegistry, moduleId: string, image: string, tag: string): boolean {
  if (readLock(registry, moduleId).some((i) => i.image === image && i.tag === tag)) return true;
  const rel = registry.get(moduleId)?.compatibility;
  const key = registry.get(moduleId)?.updates?.sources.find((s) => s.image === image)?.compat_key;
  if (!rel || !key) return false;
  const doc = parse(readFileSync(join(registry.dirOf(moduleId), rel), 'utf8')) as { verified?: Record<string, unknown>[] } | null;
  return (doc?.verified ?? []).some((e) => e[key] !== undefined && typeof e[key] !== 'object' && stripV(String(e[key])) === stripV(tag));
}

/** Digest тега из images.lock: тег в реестре могли перевыпустить, проверенным остаётся то, что вошло в релиз Orbit. */
export const releaseDigest = (registry: ModuleRegistry, moduleId: string, image: string, tag: string): string | undefined =>
  readLock(registry, moduleId).find((i) => i.image === image && i.tag === tag)?.digest;

/** Модули применённой топологии (включённые) с объявленными источниками. */
export function updatableModules(db: Db, registry: ModuleRegistry): string[] {
  const t = appliedTopology(db);
  return Object.keys(t?.modules ?? {}).filter((m) => registry.get(m)?.updates?.sources.length);
}

/** Версия, с которой сравнивается доступная: у образа только принятых ролей самая старая из работающих, иначе та, что ставит Orbit. */
function inUse(d: VersionDeps, moduleId: string, image: string) {
  const cur = currentOf(d.db, d.registry, moduleId, image);
  const t = appliedTopology(d.db);
  if (!cur || !t || stacksUsing(t, d.registry, moduleId, image).length) return cur;
  const seen = knownVersions(d.db, d.registry, t, moduleId, image).flatMap((i) => i.current ?? []);
  return seen.length ? { ...cur, ...seen.reduce((a, b) => (isOlder(b.tag, a.tag) ? b : a)) } : cur;
}

export interface CheckSummary { checked: number; errors: number; rate_limited: boolean }

/** Проверка всех образов с источником. Ошибка одного образа не мешает остальным; лимит GitHub прекращает обращения к GitHub. */
export async function checkVersions(d: VersionDeps): Promise<CheckSummary> {
  const f = d.fetch ?? fetch;
  const at = (d.now ?? (() => new Date()))().toISOString();
  const releases = new Map<string, Promise<string>>(); // один запрос на репозиторий и способ за прогон
  const sum: CheckSummary = { checked: 0, errors: 0, rate_limited: false };
  for (const moduleId of updatableModules(d.db, d.registry)) {
    for (const src of d.registry.get(moduleId)!.updates!.sources) {
      const cur = inUse(d, moduleId, src.image);
      if (!cur) {
        d.log.warn({ module: moduleId, image: src.image }, 'версии: образ источника не найден в images.lock');
        continue;
      }
      sum.checked++;
      let tag: string | null;
      let digest: string | null;
      let error: string | null = null;
      try {
        if (sum.rate_limited) throw new RateLimitError('GitHub: лимит запросов исчерпан раньше в этом прогоне');
        const mode = src.version_from ?? 'releases';
        const k = `${mode}:${src.github}`;
        if (!releases.has(k)) releases.set(k, mode === 'tags' ? latestTag(f, src.github) : latestRelease(f, src.github));
        const rel = await releases.get(k)!;
        tag = `${src.tag_prefix ?? ''}${stripV(src.release_prefix && rel.startsWith(src.release_prefix) ? rel.slice(src.release_prefix.length) : rel)}`;
        // последним по дате бывает релиз старой ветки: он не обновление; для того же тега digest не запрашиваем
        if (isOlder(tag, cur.tag)) tag = cur.tag;
        digest = tag === cur.tag ? cur.digest : releaseDigest(d.registry, moduleId, src.image, tag) ?? (await fetchDigest(f, src.image, tag));
      } catch (e) {
        if (e instanceof RateLimitError) sum.rate_limited = true;
        error = e instanceof Error ? e.message : String(e);
        sum.errors++;
        tag = digest = null;
        d.log.warn({ module: moduleId, image: src.image, err: error }, 'версии: проверка не удалась');
      }
      const verified = tag ? isVerified(d.registry, moduleId, src.image, tag) : false;
      // при ошибке прежние доступная версия и «уведомлено» остаются, статус показывает error и checked_at
      d.db.prepare(
        `INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (module, image) DO UPDATE SET role = excluded.role, current_tag = excluded.current_tag, current_digest = excluded.current_digest,
           available_tag = COALESCE(excluded.available_tag, available_tag), available_digest = COALESCE(excluded.available_digest, available_digest),
           verified = CASE WHEN excluded.available_tag IS NULL THEN verified ELSE excluded.verified END, checked_at = excluded.checked_at, error = excluded.error`,
      ).run(moduleId, cur.role ?? '', src.image, cur.tag, cur.digest, tag, digest, verified ? 1 : 0, at, error);
      notifyAvailable(d.db, moduleId, src.image);
    }
  }
  // Komodo могли обновить не через Orbit: записанная версия тогда устарела бы и предложила не тот релиз
  const live = d.komodoVersion ? await d.komodoVersion().then(stripV, () => null) : null;
  if (live) setSetting(d.db, 'controller.komodo_tag', live); // новый Orbit знает лишь версию своего установщика, а Core мог остаться прежним
  // после лимита GitHub больше не спрашиваем, но контроллер получает ошибку, а не прежнее «актуально»; проверенной версии GitHub не нужен
  const limited: Fetch = (url, init) => (String(url).startsWith('https://api.github.com/') ? Promise.resolve(new Response(null, { status: 429 })) : f(url, init));
  if ((await checkController(d, live ?? controllerKomodoTag(d.db), sum.rate_limited ? limited : f)).error) sum.errors++;
  return sum;
}

/** Один и тот же образ под разными тегами (stable = v5.38.0): обновления нет. Пустой digest = неизвестен. */
export const sameDigest = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a === b;

/** «Доступно обновление»: один раз на новый тег (проверка идёт раз в сутки, повтор не шлётся). */
function notifyAvailable(db: Db, module: string, image: string): void {
  const v = db.prepare('SELECT * FROM versions WHERE module = ? AND image = ?').get(module, image) as { current_tag: string; current_digest: string | null; available_digest: string | null; available_tag: string | null; verified: number; notified_tag: string | null; error: string | null };
  if (v.error || !v.available_tag || v.available_tag === v.current_tag || v.available_tag === v.notified_tag || sameDigest(v.current_digest, v.available_digest)) return;
  enqueue(db, 'update.available', { module, image, current: v.current_tag, tag: v.available_tag, verified: !!v.verified });
  db.prepare('UPDATE versions SET notified_tag = ? WHERE module = ? AND image = ?').run(v.available_tag, module, image);
}

/**
 * Версии Komodo контроллера (Core и periphery одной версии): та же проверка, что у модулей. Строка versions: module controller, образ Core.
 * Текущая версия берётся из настройки controller.komodo_tag (её ставит процедура обновления) или из закреплённого образа km, пока обновлений не было.
 * Digest текущего образа Orbit не знает: пустая строка (интерфейс показывает «—»).
 */
export async function checkController(d: VersionDeps, current: string, f: Fetch = d.fetch ?? fetch): Promise<{ error: boolean }> {
  const c = loadControllerCompat();
  const image = c.sources.komodo.images.core;
  const at = (d.now ?? (() => new Date()))().toISOString();
  let tag: string | null;
  let digest: string | null;
  let error: string | null = null;
  try {
    // проверенная версия новее текущей предлагается раньше самого свежего релиза: для непроверенной нет km, и копии контроллера перестали бы делаться
    const verified = c.verified.map((v) => stripV(String(v.komodo))).filter((v) => isOlder(current, v)).sort(newestFirst)[0];
    tag = verified ?? stripV(await latestControllerRelease(f, c.sources.komodo.github, current));
    if (isOlder(tag, current)) tag = current;
    digest = tag === current ? '' : komodoDigests(tag, c)?.core ?? (await fetchDigest(f, image, tag));
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    tag = digest = null;
    d.log.warn({ image, err: error }, 'версии контроллера: проверка не удалась');
  }
  d.db.prepare(
    `INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at, error) VALUES (?, 'komodo', ?, ?, '', ?, ?, ?, ?, ?)
     ON CONFLICT (module, image) DO UPDATE SET current_tag = excluded.current_tag, available_tag = COALESCE(excluded.available_tag, available_tag), available_digest = COALESCE(excluded.available_digest, available_digest),
       verified = CASE WHEN excluded.available_tag IS NULL THEN verified ELSE excluded.verified END, checked_at = excluded.checked_at, error = excluded.error`,
  ).run(CONTROLLER_MODULE, image, current, tag, digest, tag && isKomodoVerified(tag, c) ? 1 : 0, at, error);
  notifyAvailable(d.db, CONTROLLER_MODULE, image);
  return { error: !!error };
}

