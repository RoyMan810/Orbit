// .github/check-images.ts на копии модулей: совпадающий тег проходит, изменённый исходник нет.
import { appendFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { mismatches } from '../../.github/check-images.ts';
import { IMAGES, sourceHash } from '../../.github/images.ts';

const dir = mkdtempSync(join(tmpdir(), 'orbit-images-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('тег закреплённого образа равен хешу исходников; правка исходника даёт расхождение', () => {
  for (const image of IMAGES) {
    cpSync(resolve(import.meta.dirname, '../../modules', image.module), join(dir, image.module), { recursive: true });
    const tag = sourceHash(dir, image).slice(0, 12);
    writeFileSync(join(dir, image.module, 'images.lock'), `orbit_images:\n  ${image.name}: ghcr.io/o/orbit-${image.name}:${tag}@sha256:${'0'.repeat(64)}\n`);
  }
  expect(mismatches(dir)).toEqual([]);
  appendFileSync(join(dir, 'backup', 'orbit-backup.sh'), '\n');
  expect(mismatches(dir)).toEqual([expect.stringContaining('orbit-backup:')]);
});
