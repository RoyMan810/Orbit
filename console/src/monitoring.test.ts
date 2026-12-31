import { describe, expect, it } from 'vitest';
import type { Incident, Limits, Topology } from './lib.ts';
import { dayStrip, dropLimits, limitsView, loadRows, loadState, objectOptions, overLimit, setLimit, toWatch, type LoadServer } from './monitoring.ts';

const DEFAULTS: Limits = { cpu: { warning: 90, critical: 99 }, mem: { warning: 75, critical: 95 }, disk: { warning: 75, critical: 95 } };
const other: Limits = { ...DEFAULTS, mem: { warning: 60, critical: 80 } };
const topo = (more: object = {}) => ({ version: 1, servers: [{ id: 'a', roles: [] }, { id: 'b', roles: [] }], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] }, ...more }) as Topology;
const server = (name: string, more: Partial<LoadServer> = {}): LoadServer => ({ name, limits: DEFAULTS, state: 'fresh', at: '2026-12-31T09:00:00Z', cpu: 10, mem: 20, disk: 30, disks: [{ mount: '/', percent: 30 }], ...more });
const live = (a: Limits | null, b: Limits | null) => [server('чужой', { limits: other }), server('a', { limits: a }), server('b', { limits: b })];

describe('нагрузка серверов', () => {
  it('сервер из настроек, которого нет в ответе, неизвестен; чужие серверы не показаны', () => {
    const rows = loadRows(topo(), [server('чужой'), server('b')]);
    expect(rows.map((r) => [r.name, loadState(r).kind])).toEqual([['a', 'unknown'], ['b', 'ok']]);
  });
  it('порог достигнут: внимание, «Срочно» названо, но это не отказ', () => {
    expect(loadState(server('a', { mem: 75 }))).toEqual({ kind: 'warn', label: 'внимание' });
    expect(loadState(server('a', { mem: 80, disk: 95 }))).toEqual({ kind: 'warn', label: 'срочно' });
    expect(loadState(server('a', { mem: 74.9 }))).toEqual({ kind: 'ok', label: 'в норме' });
  });
  it('не зелёные: устаревший замер, нет замера, неизвестны пороги или одно из значений', () => {
    expect(loadState(server('a', { state: 'stale' })).kind).toBe('stale');
    expect(loadState(server('a', { state: 'stale', mem: 99 })).kind).toBe('stale');
    expect(overLimit(server('a', { state: 'stale', mem: 99 }), 'mem')).toBe(false);
    for (const more of [{ state: 'unknown' as const }, { limits: null }, { disk: null }]) expect(loadState(server('a', more)).kind).toBe('unknown');
    expect(loadState(server('a', { disk: null, mem: 80 })).kind).toBe('warn');
  });
  it('сначала открыт сервер выше порога, иначе первый', () => {
    expect(toWatch([server('a'), server('b', { cpu: 95 })])).toBe('b');
    expect(toWatch([server('a'), server('b')])).toBe('a');
  });
});

describe('пороги нагрузки', () => {
  it('не заданы в Orbit: показаны действующие', () => {
    expect(limitsView(topo(), live(DEFAULTS, DEFAULTS))).toEqual({ limits: DEFAULTS, own: false, from: 'a', differ: false, unknown: [] });
  });
  it('у серверов разные: сказано, чьи показаны', () => {
    expect(limitsView(topo(), live(DEFAULTS, other))).toMatchObject({ limits: DEFAULTS, from: 'a', differ: true });
  });
  it('пороги части серверов неизвестны: названы; неизвестны все: показать нечего', () => {
    expect(limitsView(topo(), live(null, other))).toEqual({ limits: other, own: false, from: 'b', differ: false, unknown: ['a'] });
    expect(limitsView(topo(), [])).toMatchObject({ limits: null, unknown: ['a', 'b'] });
    expect(limitsView(topo(), null)).toMatchObject({ limits: null, unknown: [] });
  });
  it('заданы в Orbit: действующие не важны', () => {
    expect(limitsView(topo({ monitoring: { resources: other } }), live(DEFAULTS, null))).toEqual({ limits: other, own: true, differ: false, unknown: [] });
  });
  it('правка одного записывает все шесть и не трогает остальной мониторинг', () => {
    const next = setLimit(topo({ monitoring: { interval_seconds: 60 } }), DEFAULTS, 'mem', 'warning', 70);
    expect(next.monitoring).toEqual({ interval_seconds: 60, resources: { ...DEFAULTS, mem: { warning: 70, critical: 95 } } });
  });
  it('очищенное поле остаётся пустым, а не нулём: проверка попросит его заполнить', () => {
    expect(JSON.parse(JSON.stringify(setLimit(topo(), DEFAULTS, 'cpu', 'critical', undefined).monitoring!.resources!.cpu))).toEqual({ warning: 90 });
  });
  it('перестать задавать: остальное на месте, пустой раздел исчезает', () => {
    expect(dropLimits(topo({ monitoring: { resources: other, interval_seconds: 60 } })).monitoring).toEqual({ interval_seconds: 60 });
    expect(dropLimits(topo({ monitoring: { resources: other } }))).not.toHaveProperty('monitoring');
  });
});

describe('полоса за 14 дней', () => {
  const now = new Date(2026, 11, 31, 12).getTime();
  /** Местное время, сколько-то дней назад. */
  const at = (daysAgo: number, hour = 6) => new Date(2026, 11, 31 - daysAgo, hour).toISOString();
  const inc = (object: string, from: string, to: string | null) => ({ object, started_at: from, closed_at: to, state: to ? 'closed' : 'open' }) as Incident;
  const seen = (object: string, from: string, to = at(0, 12)) => ({ object, since: from, until: to });
  const strip = (id: string, incidents: Incident[], spans: ReturnType<typeof seen>[], since = 0) => dayStrip(id, incidents, spans, now, since).map((d) => d.state);

  it('без данных не зелёный: до начала наблюдения и в перерыве', () => {
    const days = strip('server:a', [], [seen('server:a', at(9, 0), at(7, 0)), seen('server:a', at(2, 0))]);
    expect(days).toHaveLength(14);
    expect(days).toEqual(['none', 'none', 'none', 'none', 'ok', 'ok', 'none', 'none', 'none', 'none', 'none', 'ok', 'ok', 'ok']);
    expect(strip('server:a', [], []).every((x) => x === 'none')).toBe(true);
  });
  it('зелёный день только при наблюдении не меньше 90 % его прошедшей части; сколько наблюдали, известно', () => {
    const last = (from: string, to?: string) => dayStrip('server:a', [], [seen('server:a', from, to)], now).at(-1)!;
    const yesterday = (from: string, to: string) => { const d = dayStrip('server:a', [], [seen('server:a', from, to)], now).at(-2)!; return [d.state, d.seen]; };
    // один опрос за сутки
    expect(yesterday(at(1, 9), at(1, 9))).toEqual(['none', 0]);
    // первый день наблюдения считается с полуночи
    expect(yesterday(at(1, 6), at(0, 0))).toEqual(['none', 75]);
    expect(yesterday(at(1, 1), at(1, 23))).toEqual(['ok', 91]);
    // сегодня в 12:00
    expect(last(at(0, 1))).toMatchObject({ state: 'ok', seen: 91 });
    expect(last(at(0, 6))).toMatchObject({ state: 'none', seen: 50 });
  });
  it('последний опрос был только что: время до следующего не пробел', () => {
    const early = new Date(2026, 11, 31, 0, 5).getTime();
    const spans = [seen('server:a', at(3), new Date(early - 90_000).toISOString())];
    expect(dayStrip('server:a', [], spans, early).at(-1)!.state).toBe('ok');
    expect(dayStrip('server:a', [], [seen('server:a', at(3), new Date(early - 200_000).toISOString())], early).at(-1)!.state).toBe('none');
    // опросы раз в час
    expect(dayStrip('server:a', [], [seen('server:a', at(3), at(0, 10))], now, 0, 3600).at(-1)!.state).toBe('ok');
  });
  it('частые опросы: день не мигает, пока экран ждёт следующего чтения', () => {
    const early = new Date(2026, 11, 31, 0, 10).getTime();
    const ago = (s: number) => dayStrip('server:a', [], [seen('server:a', at(3), new Date(early - s * 1000).toISOString())], early, 0, 30).at(-1)!.state;
    expect([ago(95), ago(200)]).toEqual(['ok', 'none']);
  });
  it('перекрытые отрезки наблюдения не складываются дважды', () => {
    const evening = new Date(2026, 11, 31, 20).getTime();
    const spans = [seen('server:a', at(0, 6), at(0, 20)), seen('server:a', at(0, 9), at(0, 20)), seen('server:a', at(0, 10), at(0, 11))];
    expect(dayStrip('server:a', [], spans, evening).at(-1)).toMatchObject({ state: 'none', seen: 70 });
  });
  it('день со сбоем остаётся красным при любом покрытии', () => {
    expect(strip('server:a', [inc('server:a', at(1), at(1, 7))], []).at(-2)).toBe('fail');
  });
  it('сбой закрашивает все свои дни, нагрузка это внимание, отказ важнее', () => {
    const all = [seen('server:a', at(20))];
    expect(strip('server:a', [inc('service:a:m.panel', at(3), at(2))], all).slice(-5)).toEqual(['ok', 'fail', 'fail', 'ok', 'ok']);
    expect(strip('server:a', [inc('resource:a:mem', at(1), null)], all).slice(-3)).toEqual(['ok', 'warn', 'warn']);
    expect(strip('server:a', [inc('resource:a:mem', at(1), null), inc('server:a', at(0), null)], all).slice(-2)).toEqual(['warn', 'fail']);
  });
  it('чужие сбои не считаются, каскад с именем сервера не путается с ним', () => {
    const all = [seen('server:a', at(20)), seen('link:a', at(20))];
    expect(strip('server:a', [inc('server:ab', at(0), null), inc('link:a', at(0), null)], all).at(-1)).toBe('ok');
    expect(strip('link:a', [inc('link:a', at(0), null), inc('server:a', at(1), null)], all).slice(-2)).toEqual(['ok', 'fail']);
  });
  it('список сбоев получен не весь: более ранние дни не зелёные', () => {
    expect(strip('server:a', [], [seen('server:a', at(20))], Date.parse(at(1))).slice(-3)).toEqual(['none', 'none', 'ok']);
  });
});

it('объекты обслуживания: понятные названия, прежние идентификаторы', () => {
  const title = (role: string) => (role === 'panel' ? 'Панель' : role);
  expect(objectOptions(['server:a', 'service:a:m.panel', 'link:a-b'], title)).toEqual([
    { value: 'server:a', label: 'Сервер a' }, { value: 'service:a:m.panel', label: 'Панель на a' }, { value: 'link:a-b', label: 'Каскад a-b' },
  ]);
});
