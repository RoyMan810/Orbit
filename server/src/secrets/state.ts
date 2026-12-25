// Состояние ротации секретов (CR-48) в settings: когда перевыпущен, какие токены выпустил этот контроллер и ждущая смена секрета Gatus. Значений секретов здесь нет.
import type { Db } from '../db/index.ts';
import type { GrantInput, TokenRef } from '../hooks/runner.ts';
import { addRevision } from '../journal.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles, variableName } from '../render/context.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import type { Topology } from '../topology/types.ts';

const ROTATED = 'secrets.rotated';
export const readRotatedAt = (db: Db): Record<string, string> => JSON.parse(getSetting(db, ROTATED) ?? '{}') as Record<string, string>;
/** id: имя Variable или id записи списка секретов. note: оговорка, если прежний ключ ещё жив. */
export function noteRotated(db: Db, id: string, author: string, note?: string): void {
  setSetting(db, ROTATED, JSON.stringify({ ...readRotatedAt(db), [id]: new Date().toISOString() }));
  addRevision(db, author, `Секрет перевыпущен: ${id}${note ? ` (${note})` : ''}`);
}

/** Токены одной Variable, выпущенные этим контроллером: uuid -> имя. Удалять в панели можно только их. */
export interface TokenRecord {
  /** Тот, что записан в Variable. */
  current?: string;
  ids: Record<string, string>;
  /** Отозванные: копия панели старше отзыва вернёт их к жизни. */
  gone?: Record<string, string>;
  /** Последняя замена убрала из Variable токен с неизвестным uuid (его ввёл администратор или выпустил другой контроллер). */
  foreign?: boolean;
  /** То же для ещё не завершённого перевыпуска: станет foreign при успехе. */
  foreignPending?: boolean;
}
export const FOREIGN_TOKEN = 'Прежний токен выпустил не этот Orbit. Удалите его в панели сами, если он больше не нужен';
/** Имя и начало uuid: по ним администратор найдёт токен в панели. */
export const tokenLabel = (ids: Record<string, string>, id: string) => `${ids[id]} (${id.slice(0, 8)})`;
const TOKENS = 'secrets.tokens';
const GONE_KEEP = 20;
export const readTokens = (db: Db): Record<string, TokenRecord> => JSON.parse(getSetting(db, TOKENS) ?? '{}') as Record<string, TokenRecord>;
function editTokens(db: Db, variable: string, edit: (r: TokenRecord) => void): void {
  const all = readTokens(db);
  const r = all[variable] ?? { ids: {} };
  edit(r);
  setSetting(db, TOKENS, JSON.stringify({ ...all, [variable]: r }));
}
const isRef = (x: unknown): x is TokenRef => !!x && typeof (x as TokenRef).id === 'string' && typeof (x as TokenRef).name === 'string';

/** До записи значения: выпущенный токен уже числится за нами, даже если запись не пройдёт. */
export function tokenIssued(db: Db, variable: string, token: unknown, also: unknown[] = []): void {
  if (!isRef(token)) return;
  editTokens(db, variable, (r) => {
    for (const t of [token, ...also].filter(isRef)) r.ids[t.id] = t.name;
  });
}
/** После записи значения: этот токен действующий. */
export function tokenCurrent(db: Db, variable: string, token: unknown): void {
  const id = isRef(token) ? token.id : typeof token === 'string' ? token : undefined;
  editTokens(db, variable, (r) => (id ? (r.current = id) : delete r.current));
}
/** Выпущенные и не отозванные, кроме действующего. */
export const unrevoked = (r: TokenRecord | undefined): string[] => Object.keys(r?.ids ?? {}).filter((x) => x !== r!.current);

/** Идёт перевыпуск, а uuid действующего токена неизвестен. */
export const tokenForeignPending = (db: Db, variable: string) => editTokens(db, variable, (r) => (r.foreignPending = true));
/** Замена удалась: новый действует. foreign заменяет прежнее напоминание; неудачный перевыпуск сюда не доходит. */
export function tokenReplaced(db: Db, variable: string, foreign?: boolean): boolean {
  let result = false;
  editTokens(db, variable, (r) => {
    result = r.foreign = foreign ?? !!r.foreignPending;
    delete r.foreignPending;
  });
  return result;
}

/** Поля grant для отзыва: all включает действующий и когда-то отозванные (обычный grant заменяет всё), rest только прежние (перевыпуск). */
export function tokenCleanup(db: Db, variable: string, mode: 'all' | 'rest'): Pick<GrantInput, 'revoke' | 'keep'> {
  const r = readTokens(db)[variable] ?? { ids: {} };
  const revoke = mode === 'all' ? Object.keys({ ...r.gone, ...r.ids }) : r.current ? [...unrevoked(r), ...Object.keys(r.gone ?? {})] : [];
  return { revoke, ...(mode === 'rest' && r.current ? { keep: r.current } : {}) };
}

/** Итог отзыва по ответу хука. */
export function tokenRevoked(db: Db, variable: string, revoked: string[] = []): void {
  editTokens(db, variable, (r) => {
    const gone = { ...r.gone };
    for (const id of revoked) {
      if (r.ids[id]) gone[id] = r.ids[id];
      delete r.ids[id];
    }
    r.gone = Object.fromEntries(Object.entries(gone).slice(-GONE_KEEP));
    if (r.current && !r.ids[r.current]) delete r.current;
  });
}

/** Панель восстановлена из копии: отозванные позже неё токены могли ожить, снова числим их неотозванными. */
export function tokensRevived(db: Db, variables: string[]): void {
  for (const v of variables) {
    if (!Object.keys(readTokens(db)[v]?.gone ?? {}).length) continue;
    editTokens(db, v, (r) => {
      r.ids = { ...r.gone, ...r.ids };
      delete r.gone;
    });
  }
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
