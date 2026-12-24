// Настройки из settings.yaml (CR-44): различия и их применение отдельным подтверждённым запросом до плана.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from '../db/index.ts';
import type { ExportSettings } from '../export/build.ts';
import { addRevision } from '../journal.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { TOPIC_KEYS } from '../notifier/topics.ts';
import { placedRoles } from '../render/context.ts';
import { setSetting } from '../setup/index.ts';
import { appliedTopology, isAdopted, type Topology } from '../topology/types.ts';
import { changedSnapshot, isFloating, readLock, removePin, setPin } from '../updates/pins.ts';
import { isVerified } from '../updates/versions.ts';

export interface SettingsInput {
  db: Db;
  registry: ModuleRegistry;
  file: ExportSettings;
  /** Действующие настройки этого контроллера. */
  current: ExportSettings;
  /** Модули: разрешение latest. */
  modules: Topology['modules'];
  rename: { from: string; to: string } | null;
}

export function settingsDiff({ db, registry, file, current, modules, rename }: SettingsInput) {
  const changes: { key: string; from: unknown; to: unknown }[] = [];
  // пустое значение файла нынешнее не стирает
  const add = (key: string, from: unknown, to: unknown) => {
    if (to !== undefined && to !== null && from !== to) changes.push({ key, from, to });
  };
  add('telegram.chat_id', current.telegram.chat_id, file.telegram.chat_id);
  add('telegram.topic_id', current.telegram.topic_id, file.telegram.topic_id);
  for (const k of TOPIC_KEYS) add(`telegram.topic_${k}`, current.telegram.topics[k], file.telegram.topics?.[k]);
  add('backup.notify_success', current.notifications.backup_success, file.notifications.backup_success);

  const applied = appliedTopology(db);
  const stacked = new Set(applied ? placedRoles(applied, registry).filter((p) => p.role.stack && !isAdopted(p.server, p.name)).map((p) => p.moduleId) : []);
  const versions = Object.entries(file.versions.modules).flatMap(([module, images]) => Object.entries(images).flatMap(([image, to]) => {
    const from = current.versions.modules[module]?.[image];
    if (isDeepStrictEqual(from, to)) return [];
    const lock = readLock(registry, module).find((i) => i.image === image)!;
    // digest, не совпадающий с images.lock при том же теге, проверенным не считается
    const verified = isVerified(registry, module, image, to.tag) && (to.tag !== lock.tag || to.digest === lock.digest);
    const reason = stacked.has(module) ? 'у модуля есть стеки: версия меняется на экране «Обновления»'
      : isFloating(to.tag) && to.tag !== lock.tag && !modules[module]?.allow_latest ? 'плавающий тег без allow_latest' : null;
    return [{ module, image, from: from ?? null, to, verified, apply: !reason, reason }];
  }));

  const scopeId = (x: string) => (rename ? x.replace(new RegExp(`^(server|service):${rename.from}(?=:|$)`), `$1:${rename.to}`) : x);
  const windows = file.windows
    .map((w) => ({ ...w, scope: w.scope.map(scopeId) }))
    .filter((w) => !current.windows.some((x) => isDeepStrictEqual({ ...x }, w)));

  const diff = { changes, versions, windows, shown: { admin_allow: file.admin_allow, age_public: file.age_public ?? null } };
  return { ...diff, hash: createHash('sha256').update(JSON.stringify(diff)).digest('hex') };
}

export function applySettings(input: SettingsInput, diff: ReturnType<typeof settingsDiff>, author: string): void {
  const { db, registry } = input;
  for (const c of diff.changes) setSetting(db, c.key, typeof c.to === 'boolean' ? (c.to ? '1' : '0') : String(c.to));
  for (const v of diff.versions.filter((x) => x.apply)) {
    const lock = readLock(registry, v.module).find((i) => i.image === v.image)!;
    if (lock.tag === v.to.tag && lock.digest === v.to.digest) removePin(db, v.module, v.image);
    else setPin(db, { module: v.module, role: lock.role ?? '', image: v.image, ...v.to, prev: v.from, verified: v.verified, author });
  }
  const insert = db.prepare('INSERT INTO maintenance_windows (title, starts_at, duration_minutes, repeat, scope, created_at, admin) VALUES (?, ?, ?, ?, ?, ?, 1)');
  for (const w of diff.windows) insert.run(w.title, w.starts_at, w.duration_minutes, w.repeat, JSON.stringify(w.scope), new Date().toISOString());
  if (!diff.changes.length && !diff.windows.length && !diff.versions.some((v) => v.apply)) return;
  addRevision(db, author, 'Настройки: импорт', { changes: diff.changes, versions: diff.versions.filter((v) => v.apply), windows: diff.windows }, changedSnapshot(db, registry));
}
