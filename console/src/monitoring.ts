// Чистая логика экрана «Мониторинг»: пороги нагрузки, полоса сбоев за 14 дней, объекты обслуживания.
import { patchMonitoring, sameJson, type Incident, type Limits, type RoleTitle, type Topology } from './lib.ts';
import { isLoad, objectName } from './overview.ts';
import { text } from './text.ts';
import type { StatusKind } from './ui/ui.tsx';

export const METRICS = ['cpu', 'mem', 'disk'] as const;
export type Metric = (typeof METRICS)[number];
/** Сервер из GET /api/monitoring/load. limits: пороги, которые сейчас действуют в Komodo. disk: самый заполненный из disks. */
export type LoadServer = { name: string; limits: Limits | null; state: 'fresh' | 'stale' | 'unknown'; at: string | null; disks: { mount: string; percent: number }[] } & Record<Metric, number | null>;

/** Нагрузка применённых серверов. Кого Komodo не назвал, о том ничего не известно. */
export const loadRows = (t: Topology, live: LoadServer[]): LoadServer[] =>
  t.servers.map((s) => live.find((l) => l.name === s.id) ?? { name: s.id, limits: null, state: 'unknown', at: null, cpu: null, mem: null, disk: null, disks: [] });

const reached = (s: LoadServer, k: Metric, level: 'warning' | 'critical') => s.state === 'fresh' && s[k] !== null && s.limits !== null && s[k] >= s.limits[k][level];
export const overLimit = (s: LoadServer, k: Metric): boolean => reached(s, k, 'warning');

/** «В норме» только когда свежи все три значения и известны пороги. */
export function loadState(s: LoadServer): { kind: StatusKind; label: string } {
  const t = text.monitoring;
  if (s.state === 'stale') return { kind: 'stale', label: t.stale };
  if (METRICS.some((k) => reached(s, k, 'critical'))) return { kind: 'warn', label: t.urgent };
  if (METRICS.some((k) => overLimit(s, k))) return { kind: 'warn', label: t.attention };
  if (s.state === 'unknown' || !s.limits || METRICS.some((k) => s[k] === null)) return { kind: 'unknown', label: t.unknown };
  return { kind: 'ok', label: t.normal };
}

/** Чьи графики открыть сначала: сервер выше порога, иначе первый. */
export const toWatch = (rows: LoadServer[]): string | undefined => (rows.find((s) => METRICS.some((k) => overLimit(s, k))) ?? rows[0])?.name;

/** Какие пороги показать. own: заданы в Orbit. from: чьи действующие показаны. unknown: серверы, пороги которых не прочитаны. */
export interface LimitsView { limits: Limits | null; own: boolean; from?: string; differ: boolean; unknown: string[] }
/** live null: нагрузка не загружена. */
export function limitsView(t: Topology, live: LoadServer[] | null): LimitsView {
  const own = t.monitoring?.resources;
  if (own) return { limits: own, own: true, differ: false, unknown: [] };
  const all = t.servers.map((s) => ({ id: s.id, limits: live?.find((l) => l.name === s.id)?.limits ?? null }));
  const known = all.filter((x) => x.limits);
  return { limits: known[0]?.limits ?? null, own: false, from: known[0]?.id, differ: known.some((x) => !sameJson(x.limits, known[0].limits)), unknown: live ? all.filter((x) => !x.limits).map((x) => x.id) : [] };
}

/** Правка одного порога записывает все шесть: Orbit хранит их только вместе. Пустое поле остаётся незаполненным. */
export const setLimit = (t: Topology, shown: Limits, key: keyof Limits, level: 'warning' | 'critical', value: number | undefined): Topology =>
  patchMonitoring(t, { resources: { ...shown, [key]: { ...shown[key], [level]: value } } });

export const dropLimits = (t: Topology): Topology => patchMonitoring(t, { resources: undefined });

/** Отрезок времени, когда Orbit знал состояние объекта. */
export interface ObservedSpan { object: string; since: string; until: string }
/** seen: сколько процентов прошедшей части дня Orbit знал состояние. */
export interface Day { at: Date; state: 'ok' | 'warn' | 'fail' | 'none'; seen: number }
const DAYS = 14;
/** Меньше этой доли дня: о дне сказать нечего. */
const ENOUGH = 90;

/** Дни сервера или каскада, последний сегодня. Зелёный только день, который Orbit наблюдал почти целиком. from: раньше этого момента (мс) список сбоев неполон. interval: секунд между опросами. */
export function dayStrip(id: string, incidents: Incident[], spans: ObservedSpan[], now: number, from = 0, interval = 60): Day[] {
  const [kind, name] = id.split(':');
  // к серверу относятся и его сервисы, нагрузка и точка наблюдения
  const mine = incidents.filter((i) => (kind === 'link' ? i.object === id : !i.object.startsWith('link:') && i.object.split(':')[1] === name));
  // последний опрос был только что: время до следующего не пробел (сервер рвёт отрезок после трёх пропущенных; экран читает раз в минуту, полминуты запас на сам опрос)
  const fresh = Math.max(3 * interval, interval + 90) * 1000;
  const seen = spans.filter((s) => s.object === id).map((s) => ({ since: Date.parse(s.since), until: now - Date.parse(s.until) <= fresh ? now : Date.parse(s.until) })).sort((a, b) => a.since - b.since);
  const today = new Date(now);
  return Array.from({ length: DAYS }, (_, n) => {
    const day = (k: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - DAYS + 1 + k);
    const at = day(n);
    const during = (since: string, until: string | null) => Date.parse(since) < day(n + 1).getTime() && (until ? Date.parse(until) : now) >= at.getTime();
    const bad = mine.filter((i) => during(i.started_at, i.closed_at));
    const start = at.getTime();
    const end = Math.min(now, day(n + 1).getTime());
    let covered = 0;
    let reach = start; // досюда уже посчитано: перекрытые отрезки не складываются дважды
    for (const s of seen) {
      covered += Math.max(0, Math.min(s.until, end) - Math.max(s.since, reach));
      reach = Math.max(reach, s.until);
    }
    const share = Math.floor((covered / Math.max(1, end - start)) * 100);
    return { at, seen: share, state: bad.some((i) => !isLoad(i.object)) ? 'fail' : bad.length ? 'warn' : start >= from && share >= ENOUGH ? 'ok' : 'none' };
  });
}

export const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
/** Что можно обслуживать: в списке названия, в запрос уходят идентификаторы. */
export const objectOptions = (objects: string[], title: RoleTitle) => objects.map((value) => ({ value, label: capital(objectName(value, title)) }));
