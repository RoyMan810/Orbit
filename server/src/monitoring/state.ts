// Итоги по связям для экрана Каскады: C1/C2/C3 по точкам.
import type { Db } from '../db/index.ts';
import type { Ctx } from '../incidents/engine.ts';
import { getSetting } from '../setup/index.ts';
import { getPointStatuses, probeMessage, probeSkipped } from './statuses.ts';

export type LinkState = 'ok' | 'fail' | 'skipped' | 'unknown';
export interface LinkCheckState {
  kind: 'c1' | 'c2' | 'c3';
  check_id: string;
  title: string;
  points: { point: string; state: LinkState; message: string; at: string | null }[];
}
export interface LinkSummary { link: string; checks: LinkCheckState[] }

export interface ObservedSpan { object: string; since: string; until: string }
/** Пропуск короче трёх опросов отрезок не рвёт. */
const GAP_INTERVALS = 3;
const OBSERVED_MS = 15 * 86_400_000;

/** Отмечает объекты, состояние которых в этом цикле известно. */
export function noteObserved(db: Db, ctx: Ctx, objects: Iterable<string>): void {
  const at = (ms: number) => new Date(ctx.now.getTime() - ms).toISOString();
  const extend = db.prepare('UPDATE observed SET until = ?1 WHERE object = ?2 AND until >= ?3 AND since = (SELECT MAX(since) FROM observed WHERE object = ?2)');
  const start = db.prepare('INSERT OR IGNORE INTO observed (object, since, until) VALUES (?, ?, ?)');
  for (const o of new Set(objects)) if (!Number(extend.run(at(0), o, at(GAP_INTERVALS * ctx.defaults.interval_s * 1000)).changes)) start.run(o, at(0), at(0));
  db.prepare('DELETE FROM observed WHERE until < ?').run(at(OBSERVED_MS));
}

export const observedSpans = (db: Db): ObservedSpan[] => db.prepare('SELECT object, since, until FROM observed ORDER BY object, since').all() as unknown as ObservedSpan[];

/** Почему проба связи C2 не выполняется: связь -> причина от хука checks; пишет цикл мониторинга. */
export const PROBE_SKIPPED = 'monitoring.probe_skipped';

interface CheckRow { id: string; source: string; object: string; depends: string; title: string; gatus_key: string | null; points: string }
interface SigRow { check_id: string; point: string; state: 'ok' | 'fail' | 'unknown'; message: string; changed_at: string }

/** Проверки объектов link:<id>. Вид (c1/c2/c3) берётся из id: `cascade.<связь>.c1|c2`, `c3.<связь>.<что>`. */
export function linksState(db: Db, ctx: Ctx): LinkSummary[] {
  const checks = db.prepare("SELECT id, source, object, depends, title, gatus_key, points FROM checks WHERE object LIKE 'link:%' ORDER BY object, id").all() as unknown as CheckRow[];
  const sigs = db.prepare('SELECT check_id, point, state, message, changed_at FROM signals').all() as unknown as SigRow[];
  const openObjects = new Set((db.prepare("SELECT object FROM incidents WHERE state IN ('open', 'absorbed')").all() as { object: string }[]).map((r) => r.object));
  const reasons = JSON.parse(getSetting(db, PROBE_SKIPPED) ?? '{}') as Record<string, string>;
  const out = new Map<string, LinkSummary>();
  for (const c of checks) {
    const kind = /(?:^|\.)(c[123])(?:\.|$)/.exec(c.id)?.[1] as LinkCheckState['kind'] | undefined;
    if (!kind) continue;
    const link = c.object.slice('link:'.length);
    // родитель с открытым инцидентом делает результат «пропущено», а не отказом связи
    const skipped = (JSON.parse(c.depends) as string[]).some((d) => openObjects.has(d));
    // точки проверки как в движке (effective): проверки, которой на точке нет, там нет и «неизвестно»
    const own = JSON.parse(c.points || '[]') as string[];
    const points = (c.source === 'gatus' ? (own.length ? ctx.points.filter((p) => own.includes(p)) : ctx.points) : ['']).map((point) => {
      const s = sigs.find((x) => x.check_id === c.id && x.point === point);
      const probe = c.source === 'gatus' ? getPointStatuses(point, 10 * ctx.defaults.interval_s * 1000, ctx.now.getTime())?.find((x) => x.key === c.gatus_key) : undefined;
      let state: LinkState = s?.state ?? 'unknown';
      if ((state === 'fail' && skipped) || (state === 'ok' && probeSkipped(probe))) state = 'skipped';
      return { point, state, message: s?.message || probeMessage(probe) || (kind === 'c2' && state !== 'ok' && Object.hasOwn(reasons, link) ? reasons[link] : ''), at: s?.changed_at ?? null };
    });
    const entry = out.get(link) ?? { link, checks: [] };
    entry.checks.push({ kind, check_id: c.id, title: c.title, points });
    out.set(link, entry);
  }
  return [...out.values()];
}
