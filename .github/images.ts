// Теги и метки образов пробы и бэкапа для images.yml: хеш исходников. Файлы перечислены здесь: это всё, что копирует Dockerfile, и он сам.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const IMAGES = [
  { name: 'probe', module: 'monitoring-gatus', files: ['probe/Dockerfile', 'probe/lib.ts', 'probe/probe.ts'] },
  { name: 'backup', module: 'backup', files: ['Dockerfile', 'orbit-backup.sh'] },
];

/** sha256 содержимого файлов подряд, после каждого байт 0. */
export function sourceHash(modules: string, image: (typeof IMAGES)[number]): string {
  const h = createHash('sha256');
  for (const f of image.files) h.update(readFileSync(join(modules, image.module, f))).update('\0');
  return h.digest('hex');
}

if (import.meta.main) {
  for (const image of IMAGES) {
    const sha = sourceHash(resolve(import.meta.dirname, '../modules'), image);
    console.log(`${image.name}_tag=${sha.slice(0, 12)}\n${image.name}_sha=${sha}`);
  }
}
