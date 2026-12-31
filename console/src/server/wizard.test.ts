import { describe, expect, it } from 'vitest';
import { fwPerServer, sshChoice, type ModuleInfo, type ModuleRole, type Topology } from '../lib.ts';
import { unavailable } from '../services.ts';
import { firewallOn, missingFields, nameUse, noChoice, presetRefusal, primarySchema, withChoice } from './wizard.ts';

const r = (name: string, title: string, p: Partial<ModuleRole> = {}): ModuleRole => ({ name, title, optional: false, ...p });
const m = (id: string, roles: ModuleRole[], config_schema: ModuleInfo['config_schema'] = null): ModuleInfo => ({ id, title: id, version: '1', roles, config_schema });
const site = (domain_key: string, p: object = {}) => ({ expose: { port: 1, kind: 'http', domain_key, ...p } });
const token = { type: 'object', required: ['token', 'mode'], additionalProperties: false, properties: { token: { type: 'string', title: 'Токен' }, mode: { type: 'string', default: 'a' }, rare: { type: 'string' } } };
const modules = [
  m('ingress-nginx', [r('ingress', 'nginx')]),
  m('vpn', [r('panel', 'Панель', { provides: ['api'], ...site('panel') }), r('page', 'Страница', { requires: ['api'], ...site('page') }), r('node', 'Нода', { requires: ['api'], config_schema: { ...token, properties: { token: { type: 'string', title: 'Профиль' } }, required: ['token'] } })]),
  m('shop', [r('bot', 'Бот', site('hook', { domain_optional: true }))], token),
];
const topo = (p: Partial<Topology> = {}): Topology => ({ version: 1, servers: [{ id: 'main', roles: ['controller'] }], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] }, ...p });
const refusal = (t: Topology, roles: string[]) => presetRefusal(t, modules, 'n1', roles, (at, role) => unavailable(at, modules, 'n1', role));

describe('presetRefusal', () => {
  it('следующей роли хватает предыдущей из того же набора', () => expect(refusal(topo(), ['panel', 'page'])).toBeNull());
  it('без поставщика и с занятым доменом: причина', () => {
    expect(refusal(topo(), ['node'])).toContain('Сначала добавьте «Панель»');
    expect(refusal(topo({ servers: [{ id: 'main', roles: ['controller', 'panel'] }] }), ['panel', 'page'])).toContain('уже стоит на сервере main');
  });
});

it('nameUse: имя ищется в Komodo, черновике и применённом', () => {
  const row = (name: string, status: 'online' | 'offline' | 'disabled' | 'unknown') => ({ id: name, name, status, version: null, err: null });
  const rows = [row('on', 'online'), row('off', 'offline'), row('dis', 'disabled'), row('unk', 'unknown')];
  const applied = topo({ servers: [{ id: 'gone', roles: [] }] });
  expect(['on', 'off', 'dis', 'unk', 'main', 'gone', 'new'].map((n) => nameUse(n, rows, topo(), applied))).toEqual(['online', 'known', 'known', 'known', 'known', 'known', 'free']);
  expect(nameUse('new', rows, topo(), null)).toBe('free');
});

describe('withChoice', () => {
  it('ничего не выбрано: черновик тот же', () => expect(withChoice(topo(), modules, 'n1', noChoice)).toEqual(topo()));
  it('выбранное ложится поверх черновика, чужие правки остаются, вход не меняется', () => {
    const t = topo({ domains: { other: 'x.example.com' }, modules: { shop: { config: { rare: 'r' } } } });
    const before = structuredClone(t);
    const next = withChoice(t, modules, 'n1', { picked: ['panel', 'bot'], address: '203.0.113.5', domains: { panel: 'p.example.com' }, roles: {}, common: { shop: { rare: 'r', token: 'T' } }, firewall: { manage: true } });
    expect(next.servers.find((s) => s.id === 'n1')).toEqual({ id: 'n1', address: '203.0.113.5', roles: ['ingress', 'panel', 'bot'], ingress: 'nginx' });
    expect(next.domains).toEqual({ other: 'x.example.com', panel: 'p.example.com' });
    expect(next.modules.shop.config).toEqual({ rare: 'r', token: 'T' });
    expect(fwPerServer(next, 'n1')).toEqual({ manage: true });
    expect(t).toEqual(before);
  });
  it('значения сервиса, с которого сняли отметку, в черновик не попадают', () => {
    const next = withChoice(topo(), modules, 'n1', { ...noChoice, picked: ['panel'], domains: { page: 'x' }, roles: { node: { token: 'x' } }, common: { shop: { token: 'x' } } });
    expect(next.domains).toEqual({});
    expect(next.modules.shop).toBeUndefined();
    expect(next.servers[1].role_config).toBeUndefined();
  });
});

describe('missingFields', () => {
  const of = (c: Partial<typeof noChoice>) => { const x = { ...noChoice, ...c }; return missingFields(withChoice(topo(), modules, 'n1', x), modules, 'n1', x.picked); };
  it('называет домен и обязательные поля сервиса и модуля', () => {
    expect(of({ picked: ['panel', 'node', 'bot'] })).toEqual(['домен «Панель»', '«Профиль»', '«Токен»']);
    expect(of({ picked: ['panel', 'node', 'bot'], domains: { panel: 'p' }, roles: { node: { token: 'x' } }, common: { shop: { token: 'x' } } })).toEqual([]);
  });
});

it('primarySchema: только обязательные поля без значения по умолчанию', () => {
  expect(primarySchema(token)).toMatchObject({ required: ['token'], properties: { token: { title: 'Токен' } } });
  expect(Object.keys(primarySchema(token)!.properties as object)).toEqual(['token']);
  expect(primarySchema(null)).toBeNull();
  expect(primarySchema({ type: 'object', properties: { a: {} } })).toBeNull();
});

describe('firewallOn', () => {
  const ssh = (admin: string[]) => { const t = topo({ firewall: { admin_allow_from: admin } }); return sshChoice(withChoice(t, modules, 'n1', { ...noChoice, picked: ['panel'], firewall: firewallOn(t, 'n1') }), 'n1'); };
  it('адреса администратора действуют и видны', () => expect(ssh(['198.51.100.7'])).toEqual({ mode: 'list', list: ['198.51.100.7'], inherited: true }));
  it('«с любого адреса» из общих настроек само не выбирается', () => expect(ssh(['0.0.0.0/0'])).toEqual({ mode: 'list', list: [], inherited: false }));
});
