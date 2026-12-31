import { describe, expect, it } from 'vitest';
import type { Incident, ModuleInfo, ModuleRole, Topology, TServer } from '../lib.ts';
import type { MapServer } from '../overview.ts';
import { addressNote, domainNote, emptyChoice, lateAddress, mergeServers, pickServer, removalOf, nameAt, serverEvents, serverState, sshIssue, serviceState, splitCards, unreachable, type ServerRow } from './state.ts';

const row = (name: string, status: ServerRow['status'] = 'online'): ServerRow => ({ id: `id-${name}`, name, status, version: '2.4.0', err: null });
const topo = (...servers: TServer[]): Topology => ({ version: 1, servers, modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } });

describe('mergeServers', () => {
  it('сервер только в Komodo: не настроен', () => {
    expect(mergeServers([row('a'), row('b', 'offline')], topo({ id: 'a', roles: [] }))).toEqual([{ name: 'a', configured: true, link: 'online' }, { name: 'b', configured: false, link: 'offline' }]);
  });
  it('сервер только в черновике: связь неизвестна', () => expect(mergeServers([], topo({ id: 'a', roles: [] }))).toEqual([{ name: 'a', configured: true, link: 'unknown' }]));
  it('уже убран из черновика, но ещё применён: остаётся в списке, чтобы удаление можно было закончить', () => {
    const both = topo({ id: 'a', roles: [] }, { id: 'b', roles: [] });
    expect(mergeServers([row('a')], topo({ id: 'a', roles: [] }), both)[1]).toEqual({ name: 'b', configured: false, leaving: true, link: 'unknown' });
    expect(serverState({ name: 'b', configured: false, leaving: true, link: 'online' }, undefined)).toEqual({ kind: 'draft', label: 'уходит из настроек' });
  });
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

it('nameAt: имя из адреса, испорченный адрес не роняет консоль', () => {
  expect(nameAt('/servers')).toBeUndefined();
  expect(nameAt('/servers/n%201')).toBe('n 1');
  expect(nameAt('/servers/%')).toBe('%');
  expect(nameAt('/cascades/ru-de')).toBe('ru-de');
});

const seen = (services: [string, MapServer['status']][], status: MapServer['status'] = 'ok'): MapServer => ({ id: 'a', status, label: '', services: services.map(([role, s]) => ({ role, title: role, status: s, label: `(${s})` })) });

const load = (server: string) => ({ object: `resource:${server}:mem`, state: 'open', level: 'warning' }) as Incident;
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
  it('высокая нагрузка: внимание, но отказ и неизвестность связи важнее', () => {
    const loaded = (link: 'online' | 'offline' | 'unknown', s: MapServer['status']) => serverState({ name: 'a', configured: true, link }, seen([['web', s]]), [load('a')]).label;
    expect(loaded('online', 'ok')).toBe('внимание');
    expect(loaded('online', 'fail')).toBe('сбой');
    expect(loaded('offline', 'ok')).toBe('недоступен');
    expect(loaded('unknown', 'ok')).toBe('неизвестно');
    expect(serverState({ name: 'a', configured: true, link: 'online' }, seen([['web', 'ok']]), [load('b'), { ...load('a'), state: 'closed' }]).label).toBe('в порядке');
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

describe('removalOf', () => {
  const applied = topo({ id: 'orbit', roles: ['controller'] }, { id: 'n1', roles: ['web'], address: '203.0.113.5' });
  const without = topo({ id: 'orbit', roles: ['controller'] });
  const of = (p: object = {}) => removalOf({ id: 'n1', link: 'online', inKomodo: true, topology: applied, applied, modules: [] as ModuleInfo[], ...p });
  it('в сети и применён: планом; недоступен или выключен: забыть; не применён: сразу', () => {
    expect(of()).toEqual({ how: 'plan' });
    expect(of({ link: 'offline' })).toEqual({ how: 'forget' });
    expect(of({ link: 'disabled' })).toEqual({ how: 'forget' });
    expect(of({ topology: without, applied: without })).toEqual({ how: 'disconnect' });
    expect(of({ applied: null, inKomodo: false })).toEqual({ how: 'draft' });
  });
  it('прошлая попытка оборвалась: черновик уже без сервера, запись в Komodo уже удалена', () => {
    expect(of({ topology: without })).toEqual({ how: 'plan' });
    expect(of({ inKomodo: false, link: 'unknown' })).toEqual({ how: 'plan' });
  });
  it('почему сейчас нельзя: применение, неизвестный исход, другие изменения, связь неизвестна', () => {
    const why = (p: object) => (of(p) as { why: string }).why;
    expect(why({ phase: 'running' })).toContain('применение');
    expect(why({ phase: 'lost' })).toContain('Исход');
    expect(why({ topology: { ...applied, domains: { x: 'a.example.com' } } })).toContain('примените или отмените');
    expect(why({ link: 'unknown' })).toContain('неизвестно');
    expect(why({ inKomodo: null, link: 'unknown' })).toContain('неизвестно');
  });
});

describe('sshIssue', () => {
  const t = (allow: string[] | undefined, manage = true): Topology => ({ ...topo({ id: 'a', roles: [] }), firewall: { admin_allow_from: [], per_server: { a: { manage, ...(allow ? { ssh: { allow_from: allow } } : {}) } } } });
  it('всем: предупреждение; не выбрано: ошибка; адрес или чужой файрвол: ничего', () => {
    expect(sshIssue(t(['0.0.0.0/0']), 'a')).toMatchObject({ severity: 'warning', rule: 'R6', path: 'firewall.per_server.a.ssh.allow_from' });
    expect(sshIssue(t(undefined), 'a')?.severity).toBe('error');
    // выбрали «С адресов» и ещё ничего не ввели или стёрли последний
    expect(sshIssue(t([]), 'a')).toMatchObject({ severity: 'error', path: 'firewall.per_server.a.ssh.allow_from' });
    expect(sshIssue(t(['198.51.100.7']), 'a')).toBeNull();
    expect(sshIssue(t(undefined, false), 'a')).toBeNull();
  });
});

it('serverEvents: только этот сервер, новые сверху, испорченная запись журнала не мешает', () => {
  const inc = (id: number, object: string, started_at: string, closed_at: string | null) => ({ id, object, state: closed_at ? 'closed' as const : 'open' as const, cause_check: '', title: 'Не отвечает', message: '', started_at, opened_at: started_at, closed_at, parent_id: null, reopen_count: 0 });
  const events = serverEvents('n1', {
    incidents: [inc(1, 'server:n1', '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z'), inc(2, 'service:n1:m.web', '2026-01-04T00:00:00Z', null), inc(3, 'server:n10', '2026-01-05T00:00:00Z', null)],
    backups: [{ id: 7, created_at: '2026-01-03T00:00:00Z', verify: 'never' as const }],
    revisions: [{ id: 5, created_at: '2026-01-02T00:00:00Z', summary: 'Сервер n1 подключён', diff: '{"server":"n1"}' }, { id: 6, created_at: '2026-01-06T00:00:00Z', summary: 'другое', diff: '{"server":"n2"}' }, { id: 7, created_at: '2026-01-06T00:00:00Z', summary: 'x', diff: 'null' }],
  }, (r) => r);
  expect(events.map((e) => [e.key, e.status.kind])).toEqual([['i2', 'fail'], ['b7', 'unknown'], ['r5', 'disabled'], ['i1', 'disabled']]);
  expect(events[3].text).toContain('10 мин');
});
it('serverEvents: нагрузка не сбой и названа словами', () => {
  const load = { id: 1, object: 'resource:n1:mem', state: 'open' as const, level: 'critical' as const, cause_check: '', title: 'Ресурс память: n1', message: 'занято 91%', started_at: '2026-01-01T00:00:00Z', opened_at: '2026-01-01T00:00:00Z', closed_at: null, parent_id: null, reopen_count: 0 };
  const [e] = serverEvents('n1', { incidents: [load], backups: [], revisions: [] }, (r) => r);
  expect(e).toMatchObject({ status: { kind: 'warn', label: 'срочно' }, text: 'Память n1 заполнена на 91%' });
});
it('serverEvents без имени: события всех серверов, у копии назван сервер', () => {
  const events = serverEvents(undefined, {
    incidents: [], backups: [{ id: 7, server: 'n1', created_at: '2026-01-03T00:00:00Z', verify: 'ok' }],
    revisions: [{ id: 5, created_at: '2026-01-02T00:00:00Z', summary: 'Применено', diff: 'не JSON' }],
  }, (r) => r);
  expect(events.map((e) => [e.key, e.text])).toEqual([['b7', 'Создана резервная копия сервера n1'], ['r5', 'Применено']]);
});
