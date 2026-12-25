// Состояние ротации секретов (CR-48) в settings: когда перевыпущен и ждущая смена секрета Gatus. Значений секретов здесь нет.
import type { Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles, variableName } from '../render/context.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import type { Topology } from '../topology/types.ts';

const ROTATED = 'secrets.rotated';
export const readRotatedAt = (db: Db): Record<string, string> => JSON.parse(getSetting(db, ROTATED) ?? '{}') as Record<string, string>;
/** id: имя Variable или id записи списка секретов. */
export function noteRotated(db: Db, id: string, author: string): void {
  setSetting(db, ROTATED, JSON.stringify({ ...readRotatedAt(db), [id]: new Date().toISOString() }));
  addRevision(db, author, `Секрет перевыпущен: ${id}`);
}

/** create: план должен выдать новое значение; deploy: значение в Variable, Gatus ещё не передеплоен. */
export type HookRotation = 'create' | 'deploy';
const HOOK = 'secrets.hook_rotation';
export const readHookRotation = (db: Db): HookRotation | null => (getSetting(db, HOOK) || null) as HookRotation | null;
export const writeHookRotation = (db: Db, v: HookRotation | null) => setSetting(db, HOOK, v ?? '');

/** Секрет приёмника Gatus и стеки, которые получают его значение; null: мониторинга Orbit в топологии нет. */
export function gatusHook(registry: ModuleRegistry, topology: Topology) {
  const placed = placedRoles(topology, registry);
  const moduleId = placed.find((p) => p.name === 'monitoring' && p.moduleId && registry.get(p.moduleId)?.monitoring?.hook_secret)?.moduleId;
  const secret = moduleId ? registry.get(moduleId)!.monitoring!.hook_secret! : undefined;
  if (!moduleId || !secret) return null;
  const roles = placed.filter((p) => p.moduleId === moduleId && p.role.stack?.core_secrets?.includes(secret));
  return { variable: variableName(moduleId, secret), roles, stacks: roles.map((p) => `${p.server.id}-${p.name}`) };
}
