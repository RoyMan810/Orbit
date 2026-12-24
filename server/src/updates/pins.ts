// Закрепления версий образов (таблица image_pins, ТЗ 13) и текущая версия по images.lock.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { readAdoptedPins } from '../adoption/stacks.ts';
import type { Db } from '../db/index.ts';
import type { Snapshot } from '../journal.ts';
import { appliedTopology } from '../topology/types.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { ImagePin } from '../render/render.ts';

export interface PinRow extends ImagePin {
  id: number;
  role: string;
  prev_tag: string | null;
  prev_digest: string | null;
  verified: number;
  author: string;
  created_at: string;
}
export interface LockImage {
  image: string;
  tag: string;
  digest: string;
  role?: string;
}

export const readPins = (db: Db): PinRow[] => db.prepare('SELECT * FROM image_pins ORDER BY id').all() as unknown as PinRow[];

/** Образы из images.lock модуля; пусто, если файла нет. */
export function readLock(registry: ModuleRegistry, moduleId: string): LockImage[] {
  const rel = registry.get(moduleId)?.images;
  if (!rel) return [];
  return ((parse(readFileSync(join(registry.dirOf(moduleId), rel), 'utf8')) as { images?: LockImage[] }).images ?? []);
}

/** Версия, которую сейчас рендерит Orbit: закрепление, иначе images.lock. */
export function currentOf(db: Db, registry: ModuleRegistry, moduleId: string, image: string): (LockImage & { pinId?: number }) | undefined {
  const lock = readLock(registry, moduleId).find((i) => i.image === image);
  const pin = readPins(db).find((x) => x.module === moduleId && x.image === image);
  return pin ? { image, tag: pin.tag, digest: pin.digest, role: pin.role, pinId: pin.id } : lock;
}

/** Версии образов в ревизии (ADR 0009): модуль → образ → версия Orbit; принятые установки: стек → закреплённая версия. */
export interface RevisionVersions {
  modules: Record<string, Record<string, { tag: string; digest: string }>>;
  adopted: Record<string, { image: string; tag: string; digest: string }>;
}

/** Действующие версии всех образов: закрепление, иначе images.lock; у принятых adoption.pins. */
export function effectiveVersions(db: Db, registry: ModuleRegistry): RevisionVersions {
  const pins = readPins(db);
  const modules: RevisionVersions['modules'] = {};
  for (const m of registry.list()) {
    for (const lock of readLock(registry, m.id)) {
      const v = pins.find((x) => x.module === m.id && x.image === lock.image) ?? lock;
      (modules[m.id] ??= {})[lock.image] = { tag: v.tag, digest: v.digest };
    }
  }
  return { modules, adopted: Object.fromEntries(Object.entries(readAdoptedPins(db)).map(([stack, { image, tag, digest }]) => [stack, { image, tag, digest }])) };
}

/** Снимок для ревизии решения, принятого вне применения: только если действующие версии не те, что в последнем снимке. */
export function changedSnapshot(db: Db, registry: ModuleRegistry): Snapshot | undefined {
  const topology = appliedTopology(db);
  const versions = effectiveVersions(db, registry);
  const last = db.prepare('SELECT versions FROM revisions WHERE versions IS NOT NULL ORDER BY id DESC LIMIT 1').get() as { versions: string } | undefined;
  return topology && !(last && isDeepStrictEqual(JSON.parse(last.versions), versions)) ? { topology, versions } : undefined;
}

export function setPin(db: Db, p: { module: string; role: string; image: string; tag: string; digest: string; prev?: { tag: string; digest: string } | null; verified: boolean; author: string; at?: string }): void {
  db.prepare(
    `INSERT INTO image_pins (module, role, image, tag, digest, prev_tag, prev_digest, verified, author, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (module, image) DO UPDATE SET role = excluded.role, tag = excluded.tag, digest = excluded.digest, prev_tag = excluded.prev_tag, prev_digest = excluded.prev_digest, verified = excluded.verified, author = excluded.author, created_at = excluded.created_at`,
  ).run(p.module, p.role, p.image, p.tag, p.digest, p.prev?.tag ?? null, p.prev?.digest ?? null, p.verified ? 1 : 0, p.author, p.at ?? new Date().toISOString());
}

export const removePin = (db: Db, module: string, image: string): void => void db.prepare('DELETE FROM image_pins WHERE module = ? AND image = ?').run(module, image);

/** Плавающий тег: digest запоминается, но ставить его можно только при allow_latest модуля. */
export const isFloating = (tag: string): boolean => /^(latest|stable|edge|main|master|nightly|dev|develop|beta|rc)$/i.test(tag);
