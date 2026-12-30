import { describe, expect, it } from 'vitest';
import type { ModuleRole, Topology, TServer } from '../lib.ts';
import type { MapServer } from '../overview.ts';
import { addressNote, domainNote, emptyChoice, lateAddress, mergeServers, pickServer, serverAt, serverState, serviceState, splitCards, unreachable, type ServerRow } from './state.ts';

const row = (name: string, status: ServerRow['status'] = 'online'): ServerRow => ({ id: `id-${name}`, name, status, version: '2.4.0', err: null });
const topo = (...servers: TServer[]): Topology => ({ version: 1, servers, modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } });

describe('mergeServers', () => {
  it('сервер только в Komodo: не настроен', () => {
    expect(mergeServers([row('a'), row('b', 'offline')], topo({ id: 'a', roles: [] }))).toEqual([{ name: 'a', configured: true, link: 'online' }, { name: 'b', configured: false, link: 'offline' }]);
  });
  it('сервер только в черновике: связь неизвестна', () => expect(mergeServers([], topo({ id: 'a', roles: [] }))).toEqual([{ name: 'a', configured: true, link: 'unknown' }]));
  it('Komodo не ответил: неизвестно у всех', () => {
    expect(mergeServers(null, topo({ id: 'a', roles: [] }, { id: 'b', roles: [] })).map((r) => r.link)).toEqual(['unknown', 'unknown']);
  });
});

describe('pickServer', () => {
  const r = (name: string, link: 'online' | 'offline' | 'unknown' = 'online', p: object = {}) => ({ name, configured: true, link, ...p });
  it('требующий внимания, потом ненастроенный, потом первый, иначе null', () => {
    expect(pickServer([r('a'), r('new', 'online', { configured: false }), r('b', 'offline')])).toBe('b');
    expect(pickServer([r('a'), r('b', 'online', { attention: true })])).toBe('b');
    expect(pickServer([r('a'), r('new', 'online', { configured: false })])).toBe('new');
    expect(pickServer([r('a', 'unknown'), r('b', 'unknown')])).toBe('a');
    expect(pickServer([])).toBeNull();
  });
});

it('serverAt: имя из адреса, испорченный адрес не роняет консоль', () => {
  expect(serverAt('/servers')).toBeUndefined();
  expect(serverAt('/servers/n%201')).toBe('n 1');
  expect(serverAt('/servers/%')).toBe('%');
});

const seen = (services: [string, MapServer['status']][], status: MapServer['status'] = 'ok'): MapServer => ({ id: 'a', status, label: '', services: services.map(([role, s]) => ({ role, title: role, status: s, label: `(${s})` })) });

describe('serverState', () => {
  const state = (link: 'online' | 'offline' | 'unknown' | 'disabled', configured: boolean, map?: MapServer) => serverState({ name: 'a', configured, link }, map).label;
  it('связь важнее сервисов, неизвестное не зелёное', () => {
    expect(state('offline', true, seen([]))).toBe('недоступен');
    expect(state('unknown', true, seen([['web', 'ok']], 'unknown'))).toBe('неизвестно');
    expect(state('online', false)).toBe('не настроен');
    expect(state('online', true)).toBe('ещё не применено');
    expect(state('online', true, seen([['web', 'ok'], ['x', 'fail']]))).toBe('сбой');
    expect(state('online', true, seen([['web', 'unknown']]))).toBe('неизвестно');
    expect(serverState({ name: 'a', configured: true, link: 'online' }, seen([['web', 'ok'], ['x', 'disabled']]))).toEqual({ kind: 'ok', label: 'в порядке' });
  });
  it('ни один сервис не проверяется: видно только связь', () => expect(state('online', true, seen([['web', 'disabled']]))).toBe('в сети'));
});

it('serviceState: «ещё не применено» отличается от «неизвестно»', () => {
  expect(serviceState('web', seen([['web', 'unknown']]))).toEqual({ kind: 'unknown', label: '(unknown)' });
  expect(serviceState('web', seen([]))).toEqual({ kind: 'draft', label: 'ещё не применено' });
  expect(serviceState('web', undefined)).toEqual({ kind: 'draft', label: 'ещё не применено' });
});

describe('addressNote', () => {
  const pub = { address: '203.0.113.5', public: true };
  it('совпал: определён; другой или пустой: можно подставить', () => {
    expect(addressNote('203.0.113.5', pub)).toEqual({ text: 'Определён: совпадает с адресом на сервере' });
    expect(addressNote('198.51.100.1', pub)).toEqual({ text: 'Введён вручную. На сервере прочитан 203.0.113.5', fill: '203.0.113.5' });
    expect(addressNote('', pub)).toEqual({ text: 'На сервере прочитан 203.0.113.5', fill: '203.0.113.5' });
  });
  it('частный не предлагается, причина сбоя видна', () => {
    const priv = { address: '10.0.0.2', public: false };
    expect(addressNote('', priv)).toEqual({ text: 'На сервере только частный адрес 10.0.0.2. Введите публичный.' });
    expect(addressNote('203.0.113.5', priv)).toEqual({ text: 'Введён вручную. На сервере только частный адрес 10.0.0.2' });
    expect(addressNote('', { address: null, public: false, reason: 'Не прочитан.' })).toEqual({ text: 'Не прочитан.' });
    expect(addressNote('203.0.113.5', { address: null, public: false, reason: 'Не прочитан.' })).toEqual({ text: 'Введён вручную, с сервером не сверен' });
  });
});

it('domainNote: четыре исхода, «неизвестно» не зелёное', () => {
  expect(domainNote({ state: 'ok', found: ['1.1.1.1'] }, true)).toEqual({ kind: 'ok', text: 'Указывает на этот сервер' });
  expect(domainNote({ state: 'other', found: ['1.1.1.1', '::1'] }, true)).toEqual({ kind: 'warn', text: 'Указывает на другой адрес: 1.1.1.1, ::1. Так бывает, если сайт стоит за CDN.' });
  expect(domainNote({ state: 'missing', found: [] }, true).kind).toBe('warn');
  expect(domainNote({ state: 'unknown', found: [] }, true)).toEqual({ kind: 'unknown', text: 'Куда указывает домен, узнать не удалось' });
  expect(domainNote({ state: 'unknown', found: ['1.1.1.1'] }, false)).toEqual({ kind: 'unknown', text: 'Указывает на 1.1.1.1, но сверить не с чем: у сервера не задан IP-адрес' });
});

describe('emptyChoice', () => {
  const role: ModuleRole = { name: 'node', title: 'Нода', optional: false, config_schema: { required: ['profile', 'port'], properties: { profile: { title: 'Профиль' }, port: { default: 1 } } } };
  it('пустой список или отказ хука: причина из ответа', () => {
    expect(emptyChoice(role, { options: { profile: [] } })).toBe('Выбирать не из чего: список «Профиль» пуст.');
    expect(emptyChoice(role, { options: { profile: [] }, message: 'Профилей нет' })).toBe('Профилей нет.');
    expect(emptyChoice(role, { options: {}, message: 'Панель не отвечает.' })).toBe('Панель не отвечает.');
  });
  it('есть что выбрать или поле вводят вручную', () => {
    expect(emptyChoice(role, { options: { profile: ['a'] }, message: 'Список неполный' })).toBeNull();
    expect(emptyChoice(role, { options: {} })).toBeNull();
    expect(emptyChoice({ ...role, config_schema: null }, { options: {}, message: 'x' })).toBeNull();
  });
});

it('unreachable: имена последнего ответа остаются, связь и версия неизвестны', () => {
  expect(unreachable([row('a'), row('b', 'offline')])?.map((x) => [x.name, x.status, x.version])).toEqual([['a', 'unknown', null], ['b', 'unknown', null]]);
  expect(unreachable(null)).toBeNull();
});

describe('lateAddress: адрес пришёл после добавления сервиса', () => {
  const read = { address: '203.0.113.5', public: true };
  const none = topo({ id: 'a', roles: [] });
  const added = topo({ id: 'a', roles: ['node'] });
  it('подставляется, если добавленный сервис на месте', () => expect(lateAddress(added, none, 'a', ['node'], read)).toBe('203.0.113.5'));
  it('не подставляется: сервис убрали, черновик отменили, адрес уже есть или частный', () => {
    expect(lateAddress(none, null, 'a', ['node'], read)).toBeNull();
    expect(lateAddress(added, added, 'a', ['node'], read)).toBeNull();
    expect(lateAddress(topo(), none, 'a', ['node'], read)).toBeNull();
    expect(lateAddress(topo({ id: 'a', roles: ['node'], address: '198.51.100.1' }), none, 'a', ['node'], read)).toBeNull();
    expect(lateAddress(added, none, 'a', ['node'], { address: '10.0.0.2', public: false })).toBeNull();
  });
});

it('splitCards: порядок сохраняется, столбцы близки по высоте', () => {
  expect(splitCards([1, 1, 6, 3, 5, 1])).toBe(3);
  expect(splitCards([2, 2])).toBe(1);
  expect(splitCards([5])).toBe(1);
  expect(splitCards([])).toBe(0);
});
