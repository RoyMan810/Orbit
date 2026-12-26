// Настройки из settings.yaml: различия и их применение отдельным подтверждённым запросом до плана.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Db } from '../db/index.ts';
import type { ExportSettings } from '../export/build.ts';
import { addRevision } from '../journal.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { TOPIC_KEYS } from '../notifier/topics.ts';
import { readOrbitStacks } from '../apply/apply.ts';
import { objectsOf } from '../incidents/routes.ts';
import { placedRoles } from '../render/context.ts';
import { setSetting } from '../setup/index.ts';
import { appliedTopology, isAdopted, type Topology } from '../topology/types.ts';
import { changedSnapshot, isFloating, readLock, removePin, setPin } from '../updates/pins.ts';

export interface SettingsInput {
  db: Db;
  registry: ModuleRegistry;
  file: ExportSettings;
  /** Действующие настройки этого контроллера. */
  current: ExportSettings;
  /** Модули: разрешение latest. */
  modules: Topology['modules'];
  rename: { from: string; to: string } | null;
  /** Топология из файла и черновик: объекты окон могут ещё не быть применены. */
  topologies: { file: Topology; draft: Topology };
  /** Топология контроллера от установщика: её стеки стоят и без применения; null: ставил не он. */
  controller: Topology | null;
}

/** Модули, у которых есть стеки: применённые, поставленные установщиком и созданные оборванным первым применением. */
function stackedModules({ db, registry, controller }: SettingsInput): Set<string | null> {
  const applied = appliedTopology(db);
  const placed = [applied, controller].flatMap((t) => (t ? placedRoles(t, registry).filter((p) => p.role.stack && !isAdopted(p.server, p.name)) : []));
  const out = new Set(placed.map((p) => p.moduleId));
  // имя стека <сервер>-<роль>; роль ingress есть у нескольких модулей, тогда все они считаются со стеками
  const stacks = readOrbitStacks(db);
  for (const m of registry.list()) {
    if (Object.entries(m.roles).some(([name, r]) => r.stack && stacks.some((s) => s.endsWith(`-${name}`)))) out.add(m.id);
  }
  return out;
}

export function settingsDiff(input: SettingsInput) {
  const { db, registry, file, current, modules, rename, topologies } = input;
  const changes: { key: string; from: unknown; to: unknown }[] = [];
  // пустое значение файла нынешнее не стирает
  const add = (key: string, from: unknown, to: unknown) => {
    if (to !== undefined && to !== null && from !== to) changes.push({ key, from, to });
  };
  add('telegram.chat_id', current.telegram.chat_id, file.telegram.chat_id);
  add('telegram.topic_id', current.telegram.topic_id, file.telegram.topic_id);
  for (const k of TOPIC_KEYS) add(`telegram.topic_${k}`, current.telegram.topics[k], file.telegram.topics?.[k]);
  add('backup.notify_success', current.notifications.backup_success, file.notifications.backup_success);

  const stacked = stackedModules(input);
  const versions = Object.entries(file.versions.modules).flatMap(([module, images]) => Object.entries(images).flatMap(([image, to]) => {
    const from = current.versions.modules[module]?.[image];
    if (isDeepStrictEqual(from, to)) return [];
    const lock = readLock(registry, module).find((i) => i.image === image);
    // проверенным считается только digest из images.lock: compat.yaml хранит лишь теги, а digest пришёл из файла
    const verified = to.tag === lock?.tag && to.digest === lock.digest;
    const reason = !lock ? 'такого модуля или образа здесь нет' : stacked.has(module) ? 'у модуля есть стеки: версия меняется на экране «Обновления»'
      : isFloating(to.tag) && to.tag !== lock.tag && !modules[module]?.allow_latest ? 'плавающий тег без allow_latest' : null;
    return [{ module, image, from: from ?? null, to, verified, apply: !reason, reason }];
  }));

  const scopeId = (x: string) => (rename ? x.replace(new RegExp(`^(server|service):${rename.from}(?=:|$)`), `$1:${rename.to}`) : x);
  const applied = appliedTopology(db);
  const known = new Set([applied, topologies.draft, topologies.file].flatMap((t) => (t ? [...objectsOf(t, registry)].map(scopeId) : [])));
  const fresh = file.windows
    .map((w) => ({ ...w, scope: w.scope.map(scopeId) }))
    .filter((w) => !current.windows.some((x) => isDeepStrictEqual({ ...x }, w)));
  const windows = fresh.filter((w) => w.scope.every((x) => known.has(x)));
  const windows_skipped = fresh.filter((w) => !windows.includes(w)).map((w) => ({ title: w.title, reason: `нет объектов: ${w.scope.filter((x) => !known.has(x)).join(', ')}` }));

  const diff = { changes, versions, windows, windows_skipped, shown: { admin_allow: topologies.file.firewall.admin_allow_from, age_public: file.age_public ?? null } };
  return { ...diff, hash: createHash('sha256').update(JSON.stringify(diff)).digest('hex') };
}

export function applySettings(input: SettingsInput, diff: ReturnType<typeof settingsDiff>, author: string): void {
  const { db } = input;
  // всё или ничего: половина настроек без ревизии не должна остаться
  db.exec('BEGIN');
  try {
    write(input, diff, author);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function write({ db, registry }: SettingsInput, diff: ReturnType<typeof settingsDiff>, author: string): void {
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
