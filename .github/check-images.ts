// Сверка исходников пробы и бэкапа с образом, закреплённым в images.lock модуля.
// Без флага сверяется только тег и расхождение это предупреждение: исходники сначала сливаются в main, потом публикуется images-<N>, потом обновляется digest. Сеть не нужна.
// С --strict (выпуск релиза) расхождение это ошибка, и образ по закреплённому digest читается из ghcr.io: его метка должна нести полный хеш исходников.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { IMAGES, sourceHash } from './images.ts';

type Image = (typeof IMAGES)[number];
type Fetch = typeof fetch;

const ACCEPT = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';

function pinned(modules: string, image: Image): { repo: string; tag: string; digest: string } | undefined {
  const lock = readFileSync(join(modules, image.module, 'images.lock'), 'utf8');
  const m = new RegExp(`^  ${image.name}: ghcr\\.io/(\\S+/orbit-${image.name}):([0-9a-f]{12})@(sha256:[0-9a-f]{64})\\s*$`, 'm').exec(lock);
  return m ? { repo: m[1], tag: m[2], digest: m[3] } : undefined;
}

export function mismatches(modules: string): string[] {
  return IMAGES.flatMap((image) => {
    const tag = pinned(modules, image)?.tag;
    const actual = sourceHash(modules, image).slice(0, 12);
    return tag === actual
      ? []
      : [`orbit-${image.name}: тег закреплённого образа ${tag ?? 'не найден'}, хеш исходников ${actual}. Опубликуйте образ (тег images-<N>) и обновите digest в modules/${image.module}/images.lock`];
  });
}

interface Manifest {
  manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[];
  config?: { digest: string };
}

/** Метки orbit.<имя>.sha256 образа по digest (анонимный доступ); у индекса по одной на платформу. */
async function labels(f: Fetch, name: string, repo: string, digest: string): Promise<(string | undefined)[]> {
  const get = async <T>(url: string, headers: Record<string, string> = {}): Promise<T> => {
    const res = await f(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${url}: ответ ${res.status}`);
    return (await res.json()) as T;
  };
  const { token } = await get<{ token?: string }>(`https://ghcr.io/token?scope=repository:${repo}:pull`);
  const v2 = <T>(path: string) => get<T>(`https://ghcr.io/v2/${repo}/${path}`, { authorization: `Bearer ${token}`, accept: ACCEPT });
  const top = await v2<Manifest>(`manifests/${digest}`);
  // os "unknown" это записи аттестаций сборки, а не платформы
  const platforms = top.manifests ? await Promise.all(top.manifests.filter((m) => m.platform?.os !== 'unknown').map((m) => v2<Manifest>(`manifests/${m.digest}`))) : [top];
  if (!platforms.length) throw new Error('в индексе нет образов');
  return Promise.all(platforms.map(async (m) => (await v2<{ config?: { Labels?: Record<string, string> } }>(`blobs/${m.config!.digest}`)).config?.Labels?.[`orbit.${name}.sha256`]));
}

export async function registryMismatches(modules: string, f: Fetch): Promise<string[]> {
  const found = await Promise.all(IMAGES.map(async (image) => {
    const pin = pinned(modules, image);
    if (!pin) return []; // об этом уже сказал mismatches
    const sha = sourceHash(modules, image);
    try {
      const bad = (await labels(f, image.name, pin.repo, pin.digest)).filter((l) => l !== sha);
      return bad.map((l) => `orbit-${image.name}: у образа ${pin.digest} метка orbit.${image.name}.sha256 ${l ?? 'отсутствует'}, хеш исходников ${sha}`);
    } catch (e) {
      return [`orbit-${image.name}: не удалось проверить образ ${pin.digest} в реестре: ${(e as Error).message}`];
    }
  }));
  return found.flat();
}

/** Печатает найденное аннотациями GitHub Actions и возвращает код выхода. */
export async function check(modules: string, strict: boolean, f: Fetch = fetch): Promise<number> {
  const found = [...mismatches(modules), ...(strict ? await registryMismatches(modules, f) : [])];
  for (const m of found) console.log(`::${strict ? 'error' : 'warning'}::${m}`);
  return strict && found.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await check(resolve(import.meta.dirname, '../modules'), process.argv.includes('--strict'));
