import { describe, expect, it } from 'vitest';
import type { Incident, LinkSummary, TLink, Topology } from './lib.ts';
import { draftDiffers, failReasons, failures, layout, mapLinks, mapServers, objectName, verdict, type Check, type KServer } from './overview.ts';

const link = (id: string, from: string, to: string) => ({ id, from, to, kind: 'cascade', outbound: 'vless', bridge_port: 1, expected_exit_ip: '' }) as TLink;
const topo = (servers: Record<string, string[]>, links: TLink[] = []) => ({ version: 1, servers: Object.entries(servers).map(([id, roles]) => ({ id, roles })), modules: {}, domains: {}, links, firewall: { admin_allow_from: [] } }) as Topology;
const check = (id: string, object: string, state: Check['state'], warning = false): Check => ({ id, object, title: id, state, observation_warning: warning, signals: [] });
const online = (...n: string[]): KServer[] => n.map((name) => ({ id: name, name, status: 'online' }));
const incident = (object: string) => ({ object, state: 'open' }) as Incident;
const summary = (l: string, state: 'ok' | 'fail' | 'skipped' | 'unknown'): LinkSummary => ({ link: l, checks: [{ kind: 'c2', check_id: `${l}.c2`, title: '', points: [{ point: 'ctl', state, message: '', at: null }] }] });

const see = (o: { applied: Topology | null; servers?: KServer[] | null; checks?: Check[] | null; links?: LinkSummary[]; incidents?: Incident[]; failed?: boolean }) => {
  const { applied, checks = [], incidents = [], failed = false } = o;
  const servers = applied ? mapServers(applied, o.servers ?? null, checks, incidents) : [];
  const links = applied ? mapLinks(applied, o.links ?? [], checks, incidents) : [];
  return { servers, links, verdict: verdict({ applied, servers, links, checks, incidents, failed }) };
};

describe('вывод Обзора', () => {
  const applied = topo({ main: ['panel'] });
  const good = { applied, servers: online('main'), checks: [check('p', 'service:main:remnawave.panel', 'ok')] };
  it('«Всё работает» только когда есть данные обо всём', () => {
    expect(see(good).verdict.kind).toBe('ok');
    expect(see({ ...good, failed: true }).verdict.kind).toBe('unknown');
    expect(see({ ...good, checks: [] }).verdict.kind).toBe('unknown');
    expect(see({ ...good, checks: [check('p', 'service:main:remnawave.panel', 'unknown')] }).verdict.kind).toBe('unknown');
    expect(see({ ...good, checks: [check('p', 'service:main:remnawave.panel', 'ok', true)] }).verdict.kind).toBe('unknown');
    expect(see({ ...good, servers: null }).verdict.kind).toBe('unknown');
    expect(see({ applied: null }).verdict.kind).toBe('none');
  });
  it('каскад без итогов проверок не считается работающим', () => {
    const t = topo({ a: [], b: [] }, [link('a-b', 'a', 'b')]);
    const r = see({ applied: t, servers: online('a', 'b'), checks: [check('x', 'monitoring:a', 'ok')] });
    expect(r.links[0].status).toBe('unknown');
    expect(r.verdict.kind).toBe('unknown');
  });
  it('инцидент называет объект, даже если остальное не загрузилось', () => {
    const v = see({ ...good, incidents: [incident('link:ru1-de1')], failed: true }).verdict;
    expect(v.kind).toBe('fail');
    expect(v.title).toContain('каскад ru1-de1');
  });
  it('падающая проверка сервиса видна до открытия инцидента и не повторяется после', () => {
    const checks = [check('p', 'service:main:remnawave.panel', 'fail')];
    expect(see({ ...good, checks }).verdict.title).toContain('panel на main');
    expect(see({ ...good, checks, incidents: [incident('service:main:remnawave.panel')] }).verdict.title.match(/panel/g)).toHaveLength(1);
  });
  it('сервисы недоступного сервера пропущены, роль без проверки не выдаётся за работающую', () => {
    const r = see({ applied: topo({ main: ['panel', 'controller'] }), servers: [{ id: '1', name: 'main', status: 'offline' }], checks: [check('p', 'service:main:remnawave.panel', 'fail')] });
    expect(r.servers[0].services.map((s) => s.status)).toEqual(['skipped', 'disabled']);
  });
  it('пропущенная проверка каскада не сбой и не ок', () => {
    const r = see({ applied: topo({ a: [], b: [] }, [link('a-b', 'a', 'b')]), servers: online('a', 'b'), checks: [check('a-b.c2', 'link:a-b', 'fail')], links: [summary('a-b', 'skipped')] });
    expect(r.links[0].status).toBe('skipped');
  });
});

describe('Обзор не противоречит сам себе', () => {
  const applied = topo({ main: ['panel'] });
  const ok = check('p', 'service:main:remnawave.panel', 'ok');
  it('выключенный в Komodo сервер не считается работающим', () => {
    expect(see({ applied, servers: [{ id: '1', name: 'main', status: 'disabled' }], checks: [ok] }).verdict.kind).toBe('unknown');
  });
  it('неизвестные проверки сервера и точки наблюдения не дают «Всё работает»', () => {
    for (const object of ['server:main', 'monitoring:main']) expect(see({ applied, servers: online('main'), checks: [ok, check('x', object, 'unknown')] }).verdict.kind).toBe('unknown');
  });
  it('падающие сервис и каскад без инцидента перечислены, с инцидентом нет', () => {
    const t = topo({ a: ['panel'], b: [] }, [link('a-b', 'a', 'b')]);
    const checks = [check('p', 'service:a:remnawave.panel', 'fail'), check('a-b.c2', 'link:a-b', 'fail')];
    const r = see({ applied: t, servers: online('a', 'b'), checks, links: [summary('a-b', 'fail')] });
    expect(failures(r.servers, r.links, []).filter((x) => x.orphan).map((x) => x.object)).toEqual(['link:a-b', 'service:a:panel']);
    expect(failures(r.servers, r.links, [incident('link:a-b'), incident('service:a:remnawave.panel')]).filter((x) => x.orphan)).toEqual([]);
  });
});

describe('раскладка схемы', () => {
  it('вход, выход и серверы без каскадов', () => {
    const l = layout(topo({ ctl: [], ru: [], de: [], nl: [] }, [link('1', 'ru', 'nl'), link('2', 'ru', 'de')]));
    expect(l.loose).toEqual(['ctl']);
    expect(l.columns).toEqual([['ru'], ['de', 'nl']]);
    expect(l.lanes.map((x) => x.map((y) => y.id))).toEqual([['2', '1']]);
  });
  it('цепочка даёт промежуточный столбец, цикл не зацикливает расчёт', () => {
    expect(layout(topo({ a: [], b: [], c: [] }, [link('1', 'a', 'b'), link('2', 'b', 'c')])).columns).toEqual([['a'], ['b'], ['c']]);
    const l = layout(topo({ a: [], b: [] }, [link('1', 'a', 'b'), link('2', 'b', 'a')]));
    expect(l.columns).toEqual([['a'], ['b']]);
    expect(l.lanes[0]).toHaveLength(2);
  });
  it('связь с неизвестным сервером не роняет схему', () => {
    expect(layout(topo({ a: [] }, [link('1', 'a', 'zz')]))).toEqual({ loose: ['a'], columns: [], lanes: [] });
  });
});

it('отметка черновика не зависит от порядка ключей', () => {
  const a = topo({ main: ['panel'] });
  expect(draftDiffers(Object.fromEntries(Object.entries(a).reverse()) as Topology, a)).toBe(false);
  expect(draftDiffers(topo({ main: [] }), a)).toBe(true);
  expect(draftDiffers(a, null)).toBe(true);
});

it('причина сбоя проверки связи: текст точек, где отказ, без повторов', () => {
  const p = (point: string, state: 'ok' | 'fail', message: string) => ({ point, state, message, at: null });
  const links: LinkSummary[] = [{ link: 'l1', checks: [{ kind: 'c2', check_id: 'cascade.l1.c2', title: 't', points: [p('a', 'ok', 'лишнее'), p('b', 'fail', 'тайм-аут'), p('c', 'fail', 'тайм-аут'), p('d', 'fail', '')] }] }];
  expect(failReasons(links, 'cascade.l1.c2')).toBe('тайм-аут');
  expect(failReasons(links, 'http.panel')).toBe('');
  expect(failReasons(undefined, 'cascade.l1.c2')).toBe('');
});
it('объект инцидента словами', () => {
  expect(objectName('service:main:remnawave.panel')).toBe('panel на main');
  expect(objectName('strange')).toBe('strange');
  expect(objectName('service:main:remnawave.panel', (role, module) => `${module}/${role}`)).toBe('remnawave/panel на main');
});
