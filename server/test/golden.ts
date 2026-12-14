import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect } from 'vitest';

function listFiles(dir: string, prefix = ''): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

/** Сравнивает набор файлов с каталогом эталонов; UPDATE_GOLDEN=1 перезаписывает эталоны и удаляет лишние. */
export function expectGolden(dir: string, files: Record<string, string>): void {
  if (process.env.UPDATE_GOLDEN === '1') {
    for (const old of listFiles(dir)) if (!(old in files)) rmSync(join(dir, old));
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
    return;
  }
  const actual = Object.fromEntries(listFiles(dir).map((p) => [p, readFileSync(join(dir, p), 'utf8')]));
  expect(actual).toEqual(files);
}
