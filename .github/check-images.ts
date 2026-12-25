// Сверка исходников пробы и бэкапа с тегом образа, закреплённого в images.lock модуля.
// Без флага расхождение это предупреждение: исходники сначала сливаются в main, потом публикуется images-<N>, потом обновляется digest.
// С --strict (выпуск релиза) это ошибка.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { IMAGES, sourceHash } from './images.ts';

export function mismatches(modules: string): string[] {
  return IMAGES.flatMap((image) => {
    const lock = readFileSync(join(modules, image.module, 'images.lock'), 'utf8');
    const pinned = new RegExp(`^  ${image.name}: \\S+/orbit-${image.name}:([0-9a-f]{12})@sha256:[0-9a-f]{64}\\s*$`, 'm').exec(lock)?.[1];
    const actual = sourceHash(modules, image).slice(0, 12);
    return pinned === actual
      ? []
      : [`orbit-${image.name}: тег закреплённого образа ${pinned ?? 'не найден'}, хеш исходников ${actual}. Опубликуйте образ (тег images-<N>) и обновите digest в modules/${image.module}/images.lock`];
  });
}

if (import.meta.main) {
  const strict = process.argv.includes('--strict');
  const found = mismatches(resolve(import.meta.dirname, '../modules'));
  // формат аннотаций GitHub Actions
  for (const m of found) console.log(`::${strict ? 'error' : 'warning'}::${m}`);
  if (strict && found.length) process.exitCode = 1;
}
