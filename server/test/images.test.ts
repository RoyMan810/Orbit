// .github/check-images.ts на копии модулей с подменённым реестром.
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { check, mismatches, registryMismatches } from '../../.github/check-images.ts';
import { IMAGES, sourceHash } from '../../.github/images.ts';

const modules = resolve(import.meta.dirname, '../../modules');
const digest = `sha256:${'0'.repeat(64)}`;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-images-'));
  for (const image of IMAGES) {
    cpSync(join(modules, image.module), join(dir, image.module), { recursive: true });
    writeFileSync(join(dir, image.module, 'images.lock'), `orbit_images:\n  ${image.name}: ghcr.io/o/orbit-${image.name}:${sourceHash(dir, image).slice(0, 12)}@${digest}\n`);
  }
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** ghcr.io: по закреплённому digest индекс (образ и аттестация), в конфиге образа метка label(имя). */
const registry = (label: (name: string) => string | undefined) =>
  vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/token?')) return Response.json({ token: 't' });
    const [, name, kind, ref] = /\/v2\/o\/orbit-(\w+)\/(manifests|blobs)\/(.+)$/.exec(url)!;
    if (kind === 'blobs') return Response.json({ config: { Labels: label(name) ? { [`orbit.${name}.sha256`]: label(name) } : {} } });
    if (ref === digest) return Response.json({ manifests: [{ digest: 'sha256:amd', platform: { os: 'linux' } }, { digest: 'sha256:att', platform: { os: 'unknown' } }] });
    if (ref === 'sha256:amd') return Response.json({ config: { digest: 'sha256:cfg' } });
    return new Response('', { status: 404 });
  });
const right = (name: string) => sourceHash(dir, IMAGES.find((i) => i.name === name)!);

it('метки совпадают с исходниками: код 0', async () => {
  expect(await check(dir, true, registry(right))).toBe(0);
});

it('по digest лежит образ других исходников или образ без метки: ошибка', async () => {
  expect(await registryMismatches(dir, registry(() => 'f'.repeat(64)))).toEqual([expect.stringContaining(`метка orbit.probe.sha256 ${'f'.repeat(64)}`), expect.stringContaining('orbit-backup')]);
  expect(await registryMismatches(dir, registry(() => undefined))).toEqual([expect.stringContaining('отсутствует'), expect.stringContaining('отсутствует')]);
});

it('реестр недоступен: с --strict ошибка, без него сеть не трогается', async () => {
  const down = vi.fn().mockRejectedValue(new Error('ENOTFOUND'));
  expect(await check(dir, false, down)).toBe(0);
  expect(down).not.toHaveBeenCalled();
  expect(await check(dir, true, down)).toBe(1);
  expect(await registryMismatches(dir, down)).toEqual([expect.stringContaining('ENOTFOUND'), expect.stringContaining('ENOTFOUND')]);
});

it('правка исходника: расхождение тега, с --strict код 1', async () => {
  const published = Object.fromEntries(IMAGES.map((i) => [i.name, sourceHash(dir, i)]));
  appendFileSync(join(dir, 'backup', 'orbit-backup.sh'), '\n');
  expect(mismatches(dir)).toEqual([expect.stringContaining('orbit-backup: тег')]);
  expect(await check(dir, false)).toBe(0);
  expect(await check(dir, true, registry((n) => published[n]))).toBe(1);
});

it('всё, что Dockerfile копирует из контекста, входит в список файлов хеша', () => {
  for (const image of IMAGES) {
    const dockerfile = image.files.find((f) => f.endsWith('Dockerfile'))!;
    const context = dockerfile.slice(0, -'Dockerfile'.length);
    const sources = [...readFileSync(join(modules, image.module, dockerfile), 'utf8').matchAll(/^\s*(?:COPY|ADD)\s+(.*)$/gim)]
      .map((m) => m[1].trim().split(/\s+/))
      .filter((args) => !args.some((a) => a.startsWith('--from=')))
      .flatMap((args) => args.filter((a) => !a.startsWith('--')).slice(0, -1));
    expect(sources.length, image.name).toBeGreaterThan(0);
    for (const s of sources) expect(image.files, image.name).toContain(context + s);
  }
});
