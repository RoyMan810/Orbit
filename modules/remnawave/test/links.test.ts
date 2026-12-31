// Поиск каскадов в профилях панели: хук options с запросом links.
import { describe, expect, it } from 'vitest';
import { textProblems } from '../../../server/test/message-check.ts';
import { buildContext } from '../../../server/src/render/context.ts';
import type { FoundLink, HookInput } from '../../../server/src/hooks/runner.ts';
import { execute } from '../hooks/lib/io.ts';
import { optionsOrLinks } from '../hooks/lib/links.ts';
import { fakePanel } from './fake-panel.ts';
import { PROFILE, registry as makeRegistry, t2 } from './topologies.ts';

const registry = makeRegistry();
const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EXIT = '203.0.113.22';
const EXIT_PROFILE = '22222222-2222-4222-8222-222222222222';
const flat = (address: unknown, port: unknown = 10444, id: string = UUID) => ({ protocol: 'vless', tag: 'TO', settings: { address, port, id }, streamSettings: { realitySettings: { privateKey: 'SECRET-KEY' } } });
const vnext = (address: string, port = 10444, id = UUID) => ({ protocol: 'vless', settings: { vnext: [{ address, port, users: [{ id }] }] } });
const hysteria = (address: string, port = 10444, auth = UUID) => ({ protocol: 'hysteria', settings: { version: 2, address, port }, streamSettings: { network: 'hysteria', hysteriaSettings: { version: 2, auth } } });
const found = (x: Partial<FoundLink> = {}): FoundLink => ({ from: 'node1', to: 'node2', address: EXIT, outbound: 'vless', bridge_port: 10444, service_user: 'cascade', exact: true, ...x });

function setup(...outbounds: unknown[]) {
  const p = fakePanel();
  p.state.tokens.set('api-1', ['nodes:read', 'users:read', 'config-profiles:read']);
  p.state.profiles = [
    { uuid: PROFILE, name: 'entry', config: { inbounds: [{ streamSettings: { realitySettings: { privateKey: 'SECRET-KEY' } } }], outbounds: [{ protocol: 'freedom', tag: 'DIRECT' }, ...outbounds] } },
    { uuid: EXIT_PROFILE, name: 'exit', config: { outbounds: [{ protocol: 'freedom' }] } },
  ];
  const node = (uuid: string, name: string, address: string, profile: string) => ({ uuid, name, address, isConnected: true, configProfile: { activeConfigProfileUuid: profile } });
  p.state.nodes = [node('n1', 'ru-entry', '203.0.113.21', PROFILE), node('n2', 'de-exit', EXIT, EXIT_PROFILE)];
  p.state.users = [{ username: 'monitor', vlessUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, { username: 'cascade', vlessUuid: UUID.toUpperCase() }];
  const run = async (patch: Partial<HookInput> = {}, addresses: Record<string, string | undefined> = {}) => {
    const topo = t2();
    for (const s of topo.servers) if (s.id in addresses) s.address = addresses[s.id];
    const input: HookInput = { hook: 'options', module: 'remnawave', role: 'panel', server: 'main', context: buildContext(topo, registry, 'main', 'panel'), secrets: { API_TOKEN: 'api-1' }, query: 'links', ...patch };
    const r = await execute(optionsOrLinks, input, p.deps);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.out!) as { status: string; message?: string; options?: { links?: FoundLink[] } & Record<string, unknown> };
    for (const s of ['SECRET', 'privateKey', 'vlessUuid', UUID, UUID.toUpperCase(), '"id"', '"auth"', 'bbbbbbbb']) expect(r.out).not.toContain(s);
    if (out.message) expect(textProblems([{ message: '', hint: out.message }], [registry])).toEqual([]);
    return out;
  };
  const paths = () => p.calls.map((c) => c.path);
  return { p, run, paths };
}

describe('поиск каскадов', () => {
  it.each([
    ['VLESS, плоская форма', flat(EXIT), {}],
    ['VLESS, vnext', vnext(EXIT), {}],
    ['Hysteria 2', hysteria(EXIT), { outbound: 'hysteria2' as const }],
  ])('%s: адрес совпал с сервером, пользователь найден без учёта регистра', async (_n, outbound, x) => {
    expect(await setup(outbound).run()).toEqual({ status: 'ok', options: { links: [found(x)] } });
  });

  it('адрес домен: сервер выхода не утверждается', async () => {
    expect((await setup(flat('exit.example.com')).run()).options?.links).toEqual([found({ to: null, exact: false, address: 'exit.example.com' })]);
  });

  it('чужой IP, свой же сервер, негодные порт и адрес: находок нет, пользователи не читаются', async () => {
    const { run, paths } = setup(flat('198.51.100.99'), flat('203.0.113.21'), flat(EXIT, '10444'), flat(EXIT, 0), flat(undefined), flat(''), null, 'x');
    expect(await run()).toEqual({ status: 'ok', options: { links: [] } });
    expect(paths()).not.toContain('/api/users');
  });

  it('два порта: две находки; точный повтор: одна', async () => {
    const { run } = setup(flat(EXIT), flat(EXIT, 10555), vnext(EXIT));
    expect((await run()).options?.links).toEqual([found(), found({ bridge_port: 10555 })]);
  });

  it('один профиль у двух нод: находка только у входа, на себя выход не ссылается', async () => {
    const { p, run } = setup(flat(EXIT));
    p.state.nodes[1].configProfile = { activeConfigProfileUuid: PROFILE };
    expect((await run()).options?.links).toEqual([found()]);
  });

  it('отключённая нода и нода без сервера в Orbit: находок нет', async () => {
    const { p, run } = setup(flat(EXIT));
    p.state.nodes[0].isDisabled = true;
    p.state.nodes.push({ uuid: 'n3', name: 'foreign', address: '198.51.100.50', configProfile: { activeConfigProfileUuid: PROFILE } });
    expect(await run()).toEqual({ status: 'ok', options: { links: [] } });
  });

  it('ноды или её профиля нет в панели: сказано, какие серверы не проверены', async () => {
    const { p, run } = setup(flat(EXIT));
    p.state.nodes[0].configProfile = { activeConfigProfileUuid: null };
    p.state.nodes.pop();
    const r = await run();
    expect(r).toMatchObject({ status: 'degraded', options: { links: [] } });
    expect(r.message).toContain('node1, node2');
  });

  it.each([['config нет', undefined], ['config null', null], ['config не объект', 'x'], ['config массив', []], ['outbounds не массив', { outbounds: 'x' }], ['outbounds null', { outbounds: null }]])('профиль не читается (%s): сервер назван, а не «каскадов нет»', async (_n, config) => {
    const { p, run } = setup();
    const real = p.deps.fetch;
    const configProfiles = [{ uuid: PROFILE, name: 'entry', config }, { uuid: EXIT_PROFILE, name: 'exit', config: {} }];
    p.deps.fetch = async (u, i) => (String(u).endsWith('/api/config-profiles') ? Response.json({ response: { configProfiles } }) : real(u, i));
    const r = await run();
    expect(r).toMatchObject({ status: 'degraded', options: { links: [] } });
    expect(r.message).toContain('не проверены: node1.');
  });

  it('config без outbounds допустим в Xray: каскадов нет, замечаний тоже', async () => {
    const { p, run } = setup();
    p.state.profiles[0].config = { inbounds: [] };
    expect(await run()).toEqual({ status: 'ok', options: { links: [] } });
  });

  it.each([['имя хоста', 'exit.example.com'], ['адреса нет', undefined]])('IP выхода не опознан, у сервера вместо IP %s: находки нет, но сервер назван', async (_n, address) => {
    const r = await setup(flat(EXIT)).run({}, { node2: address });
    expect(r).toMatchObject({ status: 'degraded', options: { links: [] } });
    expect(r.message).toMatch(/IP.*: node2\./);
  });

  it('IP не указан только у самого входа, или все выходы опознаны: замечания об IP нет', async () => {
    const { p, run } = setup(flat('198.51.100.99'));
    p.state.nodes[0].address = 'entry.example.com';
    expect(await run({}, { node1: 'entry.example.com' })).toEqual({ status: 'ok', options: { links: [] } });
    expect(await setup(flat(EXIT)).run({}, { main: 'panel.example.com' })).toEqual({ status: 'ok', options: { links: [found()] } });
  });

  it('адрес сервера и выхода одно и то же имя хоста: совпадение', async () => {
    const { p, run } = setup(flat('Exit.example.com'));
    p.state.nodes[1].address = 'exit.example.com';
    expect(await run({}, { node2: 'exit.example.com' })).toEqual({ status: 'ok', options: { links: [found({ address: 'Exit.example.com' })] } });
  });

  it('нода найдена только по имени, адрес другой: находка остаётся, об этом сказано', async () => {
    const { p, run } = setup(flat(EXIT));
    Object.assign(p.state.nodes[0], { name: 'node1', address: '198.51.100.50' });
    const r = await run();
    expect(r).toMatchObject({ status: 'degraded', options: { links: [found()] } });
    expect(r.message).toMatch(/по имени.*: node1\./);
  });

  it('IPv6 с зоной не срывает поиск', async () => {
    expect(await setup(flat('fe80::1%eth0'), flat(EXIT)).run()).toEqual({ status: 'ok', options: { links: [found()] } });
  });

  it('список пользователей неполный: сказано, только если пользователь не найден', async () => {
    const { p, run } = setup(flat(EXIT));
    const real = p.deps.fetch;
    let known = p.state.users;
    p.deps.fetch = async (u, i) => (String(u).includes('/api/users?') ? Response.json({ response: { total: 9, users: String(u).includes('start=0&') ? known : [] } }) : real(u, i));
    expect(await run()).toEqual({ status: 'ok', options: { links: [found()] } });
    known = known.slice(0, 1);
    const r = await run();
    expect(r).toEqual({ status: 'degraded', message: expect.stringContaining('не весь'), options: { links: [found({ service_user: undefined })] } });
  });

  it('пользователь не найден: поля нет', async () => {
    const { p, run } = setup(flat(EXIT));
    p.state.users.pop();
    expect(await run()).toEqual({ status: 'ok', options: { links: [found({ service_user: undefined })] } });
  });

  it('список пользователей недоступен: находки есть, об этом сказано', async () => {
    const { p, run } = setup(flat(EXIT));
    p.state.usersListFails = true;
    const r = await run();
    expect(r).toEqual({ status: 'degraded', message: expect.any(String), options: { links: [found({ service_user: undefined })] } });
    expect(r.message).toContain('пользователей');
  });

  it('панель не отвечает, токена нет, токен отклонён: отказ, а не пустой список', async () => {
    const down = setup(flat(EXIT));
    down.p.state.down = true;
    const denied = setup(flat(EXIT));
    denied.p.state.tokens.set('api-1', ['nodes:read']);
    for (const r of [await down.run(), await setup(flat(EXIT)).run({ secrets: {} }), await denied.run()]) {
      expect(r.status).toBe('fail');
      expect(r.message).toBeTruthy();
      expect(r.options).toBeUndefined();
    }
  });

  it('ответ панели с ошибкой цитирует профиль: в сообщение он не попадает', async () => {
    const { p, run } = setup(flat(EXIT));
    const real = p.deps.fetch;
    p.deps.fetch = async (u, i) => (String(u).endsWith('/api/config-profiles') ? new Response(`{"privateKey":"SECRET-KEY","id":"${UUID}"}`, { status: 500 }) : real(u, i));
    expect((await run()).status).toBe('fail');
  });

  it('без запроса links хук options прежний и ноды не читает', async () => {
    const { run, paths } = setup(flat(EXIT));
    const r = await run({ query: undefined });
    expect(Object.keys(r.options!)).toEqual(['config_profile', 'service_user']);
    expect(paths()).not.toContain('/api/nodes');
  });
});
