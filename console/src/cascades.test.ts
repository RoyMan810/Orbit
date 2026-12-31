import { describe, expect, it } from 'vitest';
import { appliedAs, bridgeApplied, byImportance, checkName, compareFound, fillFrom, linkId, toLink, type FoundLink } from './cascades.ts';
import type { TLink, Topology } from './lib.ts';

const link = (p: Partial<TLink> = {}): TLink => ({ id: 'one', kind: 'cascade', from: 'ru', to: 'de', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '203.0.113.5', service_user: 'cascade-de', ...p });
const find = (p: Partial<FoundLink> = {}): FoundLink => ({ from: 'ru', to: 'de', address: '203.0.113.5', outbound: 'vless', bridge_port: 10443, service_user: 'cascade-de', exact: true, ...p });
const domain = (p: Partial<FoundLink> = {}) => find({ to: null, exact: false, address: 'de.example.com', ...p });
const empty = { fresh: [], same: [], noUser: [], changed: [], unsure: [], missing: [] };

describe('appliedAs', () => {
  const applied = (...links: TLink[]) => ({ links }) as Topology;
  it('переименованный находится по входу, выходу и порту', () => {
    const l = link({ id: 'new' });
    expect(appliedAs(l, [l], applied(link()))).toEqual(link());
    expect(appliedAs(l, [l], applied(link({ bridge_port: 8443 }), link({ from: 'fi' }), link({ to: 'nl' })))).toBeUndefined();
    expect(appliedAs(l, [l], null)).toBeUndefined();
  });
  it('своё имя важнее порта, а правило каскада, который остаётся, не чужое', () => {
    const l = link({ id: 'new' });
    const own = link({ id: 'new', bridge_port: 8443 });
    expect(appliedAs(l, [l], applied(link(), own))).toEqual(own);
    expect(appliedAs(l, [link(), l], applied(link()))).toBeUndefined();
  });
});

describe('compareFound', () => {
  it('новая находка и совпавший каскад', () => {
    expect(compareFound([], [find()])).toEqual({ ...empty, fresh: [find()] });
    expect(compareFound([link()], [find()])).toEqual({ ...empty, same: [{ link: link(), found: find() }] });
  });
  it('другой порт, протокол или пользователь: расхождение с перечнем полей', () => {
    const fields = (l: Partial<TLink>, f: Partial<FoundLink>) => compareFound([link(l)], [find(f)]).changed.map((x) => x.fields);
    expect(fields({}, { bridge_port: 8443 })).toEqual([['bridge_port']]);
    expect(fields({}, { outbound: 'hysteria2' })).toEqual([['outbound']]);
    expect(fields({}, { service_user: 'other' })).toEqual([['service_user']]);
    expect(fields({ service_user: undefined }, { bridge_port: 1, outbound: 'hysteria2' })).toEqual([['outbound', 'bridge_port', 'service_user']]);
  });
  it('панель не назвала пользователя: это неизвестно, а не расхождение и не совпадение', () => {
    const f = find({ service_user: undefined });
    expect(compareFound([link()], [f])).toEqual({ ...empty, noUser: [{ link: link(), found: f }] });
    expect(compareFound([link({ service_user: undefined })], [f]).same).toHaveLength(1);
    expect(compareFound([link()], [{ ...f, bridge_port: 8443 }]).changed.map((x) => x.fields)).toEqual([['bridge_port']]);
  });
  it('каскада нет в панели', () => {
    expect(compareFound([link()], [])).toEqual({ ...empty, missing: [link()] });
    // каскад с другого входа ничего о нём не говорит
    expect(compareFound([link()], [domain({ from: 'nl' })])).toEqual({ ...empty, fresh: [domain({ from: 'nl' })], missing: [link()] });
  });
  it('два подключения на один сервер: каждому свой каскад, порядок не важен', () => {
    const [a, b] = [find(), find({ bridge_port: 8443, service_user: 'second' })];
    expect(compareFound([link()], [b, a])).toEqual({ ...empty, same: [{ link: link(), found: a }], fresh: [b] });
    const second = link({ id: 'two', bridge_port: 9000, service_user: 'second' });
    const r = compareFound([second, link()], [a, b]);
    expect(r.same.map((x) => x.link.id)).toEqual(['one']);
    expect(r.changed.map((x) => [x.link.id, x.fields])).toEqual([['two', ['bridge_port']]]);
  });
  it('адрес-домен: ни совпадение, ни расхождение, ни пропажа', () => {
    expect(compareFound([link()], [domain()])).toEqual({ ...empty, unsure: [{ link: link(), found: domain() }] });
    // порт другой: находка остаётся новой, но и пропавшим каскад не назван
    const other = domain({ bridge_port: 8443 });
    expect(compareFound([link()], [other])).toEqual({ ...empty, fresh: [other], unsure: [{ link: link(), found: other }] });
    // домен уже отдан другому каскаду: о втором он ничего не говорит
    const lost = link({ id: 'two', to: 'nl', bridge_port: 9000 });
    expect(compareFound([link(), lost], [domain()])).toEqual({ ...empty, unsure: [{ link: link(), found: domain() }], missing: [lost] });
    // точное совпадение важнее
    expect(compareFound([link()], [domain(), find()])).toEqual({ ...empty, same: [{ link: link(), found: find() }], fresh: [domain()] });
  });
});

it('toLink и fillFrom: данные из находки, ручные выходной IP и пороги целы', () => {
  expect(toLink([], find(), 'de', '203.0.113.5')).toEqual(link({ id: 'ru-de' }));
  expect(toLink([], find({ service_user: undefined }), 'de', '203.0.113.5')).not.toHaveProperty('service_user');
  const own = link({ expected_exit_ip: '198.51.100.7', thresholds: { failure: 5 } });
  expect(fillFrom(own, find({ bridge_port: 8443, service_user: undefined }))).toEqual({ ...own, bridge_port: 8443 });
});

it('linkId: имя по серверам, без повторов и не длиннее допустимого', () => {
  expect(linkId([], 'ru', 'de')).toBe('ru-de');
  expect(linkId([{ id: 'ru-de' }, { id: 'ru-de-2' }], 'ru', 'de')).toBe('ru-de-3');
  expect(linkId([], 'a'.repeat(63), 'de')).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
});

it('bridgeApplied: итоги относятся к каскаду, пока не изменён он сам, а не пороги', () => {
  const applied = { links: [link()] } as Topology;
  expect(bridgeApplied(link({ thresholds: { failure: 5 } }), applied)).toBe(true);
  expect(bridgeApplied(link({ bridge_port: 1 }), applied)).toBe(false);
  expect(bridgeApplied(link({ id: 'new' }), applied)).toBe(false);
  expect(bridgeApplied(link(), null)).toBe(false);
});

it('byImportance: сначала связь входа с выходом, незнакомые в конце', () => {
  const k = (check_id: string, kind: 'c1' | 'c2' | 'c3') => ({ check_id, kind, title: '', points: [] });
  const sorted = [k('c3.one.quota', 'c3'), k('c3.one.credentials', 'c3'), k('c3.one.monitor', 'c3'), k('c3.one.service-user', 'c3'), k('cascade.one.c2', 'c2'), k('cascade.one.c1', 'c1')].toSorted(byImportance);
  expect(sorted.map((x) => x.check_id.split('.').pop())).toEqual(['c1', 'c2', 'monitor', 'service-user', 'credentials', 'quota']);
});

it('checkName: обычные слова без кодов', () => {
  const k = (check_id: string, kind: 'c1' | 'c2' | 'c3', title = '') => checkName({ check_id, kind, title, points: [] });
  const names = [k('cascade.one.c1', 'c1'), k('cascade.one.c2', 'c2'), k('c3.one.monitor', 'c3'), k('c3.one.service-user', 'c3'), k('c3.one.credentials', 'c3')];
  expect(new Set(names).size).toBe(5);
  expect(names.join()).not.toMatch(/C\d|outbound/);
  expect(k('c3.one.quota', 'c3', 'C3 связь one: лимит трафика')).toBe('Лимит трафика');
});
