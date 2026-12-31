import { describe, expect, it } from 'vitest';
import { renderChecks } from '../../../server/src/monitoring/checks.ts';
import { buildContext } from '../../../server/src/render/context.ts';
import type { HookChecks, HookInput } from '../../../server/src/hooks/runner.ts';
import { checks, compareAddr } from '../hooks/lib/checks.ts';
import { options } from '../hooks/lib/handlers.ts';
import { execute } from '../hooks/lib/io.ts';
import { fakePanel } from './fake-panel.ts';
import { PROFILE, registry as makeRegistry, t2 } from './topologies.ts';

const registry = makeRegistry();
const UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const link = { id: 'ru-de', kind: 'cascade' as const, from: 'node1', to: 'node2', outbound: 'vless' as 'vless' | 'hysteria2', bridge_port: 10444, expected_exit_ip: '203.0.113.22', service_user: 'cascade' };
const topo = (l: Partial<typeof link> = {}) => ({ ...t2(), links: [{ ...link, ...l }] });
const vnext = (id: string) => ({ outbounds: [{ protocol: 'vless', tag: 'TO', settings: { vnext: [{ address: '203.0.113.22', port: 10444, users: [{ id }] }] } }] });
const flat = (id: string) => ({ outbounds: [{ protocol: 'vless', tag: 'TO', settings: { address: '203.0.113.22', port: 10444, id } }] });

function setup(config: unknown = vnext(UUID), t = topo()) {
  const p = fakePanel();
  p.state.tokens.set('api-1', ['nodes:read', 'users:read', 'config-profiles:read']);
  p.state.profiles = [{ uuid: PROFILE, name: 'entry', config }];
  p.state.nodes = [
    { uuid: 'n1', name: 'node1', address: '203.0.113.21', isConnected: true, configProfile: { activeConfigProfileUuid: PROFILE } },
    { uuid: 'n2', name: 'de-exit', address: '203.0.113.22', isConnected: true },
  ];
  p.state.users = [
    { id: 1, username: 'monitor', status: 'ACTIVE', shortUuid: 'mon1', expireAt: '2999-12-31T23:59:59.000Z' },
    { id: 2, username: 'cascade', status: 'ACTIVE', shortUuid: 'cas1', vlessUuid: UUID, expireAt: '2999-12-31T23:59:59.000Z' },
  ];
  const input = (role = 'panel'): HookInput => ({ hook: 'checks', module: 'remnawave', role, server: 'main', context: buildContext(t, registry, 'main', role), secrets: { API_TOKEN: 'api-1' } });
  const run = async (role = 'panel') => {
    const r = await execute(checks, input(role), p.deps);
    expect(r.code).toBe(0);
    return { raw: r.out!, out: JSON.parse(r.out!) as { status: string; checks: HookChecks } };
  };
  return { p, run, input };
}
const sig = (c: HookChecks, id: string) => c.signals!.find((s) => s.id === id)!;

describe('remnawave: шаблоны checks', () => {
  it('панель, подписка и публичные TCP-порты ноды (только from any и tcp)', () => {
    const r = renderChecks(t2(), registry, {
      node1: { 'remnawave.node': [{ port: 443, proto: 'tcp', from: 'any' }, { port: 8443, proto: 'udp', from: 'any' }, { port: 9999, proto: 'tcp', from: 'server:main' }] },
    });
    expect(r.errors).toEqual([]);
    expect(r.checks.map((c) => c.id).sort()).toEqual(['https.main.panel', 'https.main.subscription', 'tcp.node1.443']);
    const panel = r.checks.find((c) => c.id === 'https.main.panel')!;
    expect(panel).toMatchObject({ object: 'service:main:remnawave.panel', depends: ['server:main'] });
    expect(panel.endpoint.conditions).toContain('[CERTIFICATE_EXPIRATION] > 168h');
    expect(r.checks.find((c) => c.id === 'tcp.node1.443')!.endpoint.url).toBe('tcp://203.0.113.21:443');
  });
  it('нода без публичных портов даёт пустой список', () => {
    expect(renderChecks(t2(), registry).checks.filter((c) => c.role === 'node')).toEqual([]);
  });
});

describe('remnawave: хук checks', () => {
  it('всё в порядке: цели пробы и ok-сигналы с id из алфавита', async () => {
    const { run } = setup();
    const { out } = await run();
    expect(out.checks.probe_targets).toEqual([{ link: 'ru-de', subscription_url: 'https://sub.example.com/mon1/json', entry_address: '203.0.113.21', expected_exit_ip: '203.0.113.22', depends: expect.any(Array) }]);
    expect(out.checks.signals!.map((s) => s.id)).toEqual(['panel.api', 'node.node1', 'node.node2', 'c3.ru-de.monitor', 'c3.ru-de.service-user', 'c3.ru-de.credentials']);
    expect(out.checks.signals!.filter((s) => !s.ok)).toEqual([]);
    for (const s of out.checks.signals!) expect(s.id).toMatch(/^[a-z0-9.-]+$/);
    expect(sig(out.checks, 'c3.ru-de.credentials')).toMatchObject({ object: 'link:ru-de', depends: ['service:main:remnawave.panel'] });
    expect(sig(out.checks, 'node.node2').object).toBe('service:node2:remnawave.node');
  });

  it('чужая нода с именем, равным id сервера: берётся нода с адресом сервера', async () => {
    const { p, run } = setup();
    p.state.nodes[0].name = 'ru-entry';
    p.state.nodes.unshift({ uuid: 'x', name: 'node1', address: '198.51.100.99', isConnected: false } as never);
    const { out } = await run();
    expect(sig(out.checks, 'node.node1').ok).toBe(true);
    expect(sig(out.checks, 'c3.ru-de.credentials').ok).toBe(true);
  });

  it('плоская форма outbound тоже сверяется', async () => {
    const { run } = setup(flat(UUID));
    expect(sig((await run()).out.checks, 'c3.ru-de.credentials').ok).toBe(true);
  });

  it('несовпадение vlessUuid: fail с понятным текстом, без секретов в выводе', async () => {
    const { run } = setup(vnext('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'));
    const { out, raw } = await run();
    expect(sig(out.checks, 'c3.ru-de.credentials')).toMatchObject({ ok: false });
    expect(sig(out.checks, 'c3.ru-de.credentials').message).toContain('не совпадают');
    expect(raw).not.toContain('SECRET');
  });

  it('нет outbound к выходу: fail', async () => {
    const { run } = setup({ outbounds: [] });
    expect(sig((await run()).out.checks, 'c3.ru-de.credentials').message).toContain('нет vless outbound');
  });

  it('C3: EXPIRED, истёкший срок, исчерпанный лимит', async () => {
    const { p, run } = setup();
    Object.assign(p.state.users[0], { status: 'EXPIRED' });
    Object.assign(p.state.users[1], { expireAt: '2020-01-01T00:00:00.000Z' });
    let c = (await run()).out.checks;
    expect(sig(c, 'c3.ru-de.monitor').message).toContain('EXPIRED');
    expect(sig(c, 'c3.ru-de.service-user').message).toContain('истёк срок');
    expect(c.probe_targets).toEqual([]);
    Object.assign(p.state.users[1], { expireAt: '2999-12-31T23:59:59.000Z', trafficLimitBytes: 100, userTraffic: { usedTrafficBytes: 100 } });
    c = (await run()).out.checks;
    expect(sig(c, 'c3.ru-de.service-user').message).toContain('лимит');
  });

  it('пользователя нет в панели: fail', async () => {
    const { p, run } = setup();
    p.state.users.pop();
    const c = (await run()).out.checks;
    expect(sig(c, 'c3.ru-de.service-user')).toMatchObject({ ok: false, message: 'Пользователя cascade нет в панели' });
    // сигнал сверки остаётся в отказе: иначе чистка закрыла бы его инцидент как «проверка снята»
    expect(sig(c, 'c3.ru-de.credentials')).toMatchObject({ ok: false, message: 'Пользователя cascade нет в панели: сверка учётных данных невозможна' });
  });

  it('hysteria2: auth outbound сверяется с vlessUuid (панель кладёт vlessUuid в auth)', async () => {
    const hy = (auth: string) => ({ outbounds: [{ protocol: 'hysteria', tag: 'TO', settings: { version: 2, address: '203.0.113.22', port: 10444 }, streamSettings: { network: 'hysteria', hysteriaSettings: { version: 2, auth } } }] });
    const ok = (await setup(hy(UUID), topo({ outbound: 'hysteria2' })).run()).out.checks;
    expect(sig(ok, 'c3.ru-de.credentials')).toMatchObject({ ok: true });
    const bad = (await setup(hy('00000000-0000-4000-8000-000000000000'), topo({ outbound: 'hysteria2' })).run()).out.checks;
    expect(sig(bad, 'c3.ru-de.credentials')).toMatchObject({ ok: false, message: expect.stringContaining('не совпадают') });
    // vless outbound при связи hysteria2: нужного outbound нет
    const none = (await setup(vnext(UUID), topo({ outbound: 'hysteria2' })).run()).out.checks;
    expect(sig(none, 'c3.ru-de.credentials')).toMatchObject({ ok: false, message: expect.stringContaining('нет hysteria outbound') });
  });

  it('принятая панель без пользователя monitor: не проверяется, а не отказ; у развёрнутой Orbit это отказ', async () => {
    const adopted = topo();
    adopted.servers.find((s) => s.id === 'main')!.adopted = [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level: 'observe', roles: { panel: { containers: ['remnawave'] } } }];
    const a = setup(undefined, adopted);
    a.p.state.users.shift();
    const c = (await a.run()).out.checks;
    expect(sig(c, 'c3.ru-de.monitor')).toMatchObject({ unchecked: true, message: expect.stringContaining('Не проверяется') });
    expect(c.probe_targets).toEqual([]);
    expect(c.probe_skipped).toEqual([{ link: 'ru-de', reason: expect.stringContaining('Не проверяется') }]);
    const own = setup();
    own.p.state.users.shift();
    const o = (await own.run()).out.checks;
    expect(sig(o, 'c3.ru-de.monitor').ok).toBe(false);
    expect(sig(o, 'c3.ru-de.monitor').unchecked).toBeUndefined();
    expect(o.probe_skipped).toEqual([]);
  });

  it('без service_user проверяется только monitor', async () => {
    const { run } = setup(vnext(UUID), topo({ service_user: undefined }));
    expect((await run()).out.checks.signals!.map((s) => s.id)).toEqual(['panel.api', 'node.node1', 'node.node2', 'c3.ru-de.monitor']);
  });

  it('нода отключена или не подключена', async () => {
    const { p, run } = setup();
    Object.assign(p.state.nodes[0], { isDisabled: true });
    Object.assign(p.state.nodes[1], { isConnected: false });
    const c = (await run()).out.checks;
    expect(sig(c, 'node.node1')).toMatchObject({ ok: true });
    expect(sig(c, 'node.node1').message).toContain('отключена');
    expect(sig(c, 'node.node2')).toMatchObject({ ok: false });
  });

  it('панель недоступна: один сигнал, без целей пробы и без сигналов по связям', async () => {
    const { p, run } = setup();
    p.state.down = true;
    const o = (await run()).out;
    const c = o.checks;
    expect(o.status).toBe('fail'); // список проверок неполон: планировщик не чистит каталог
    expect(c.signals).toHaveLength(1);
    expect(c.signals![0]).toMatchObject({ id: 'panel.api', ok: false, object: 'service:main:remnawave.panel' });
    expect(c.probe_targets).toBeUndefined();
  });

  it('токен отозван: один сигнал по панели', async () => {
    const { p, run } = setup();
    p.state.tokens.set('api-1', []);
    const c = (await run()).out.checks;
    expect(c.signals).toHaveLength(1);
    expect(c.signals![0].ok).toBe(false);
  });

  it('только чтение: ни одного запроса, кроме GET', async () => {
    const { p, run } = setup();
    await run();
    expect(p.calls.filter((x) => x.method !== 'GET')).toEqual([]);
  });

  it('другая роль: пусто', async () => {
    const { run } = setup();
    expect((await run('subscription-page')).out.checks).toEqual({ signals: [] });
  });
});

describe('remnawave: сверка адресов и примечания C3', () => {
  it('probe_targets несут зависимости: панель и обе ноды', async () => {
    const { run } = setup();
    expect((await run()).out.checks.probe_targets![0].depends).toEqual(['service:main:remnawave.panel', 'service:node1:remnawave.node', 'service:node2:remnawave.node']);
  });
  it('compareAddr: IP нормализованно, домен против IP не сравнивается', () => {
    expect(compareAddr('2001:DB8::1', '2001:db8:0:0:0:0:0:1')).toBe('same');
    expect(compareAddr('203.0.113.1', '203.0.113.2')).toBe('differ');
    expect(compareAddr('FE80::1%eth0', 'fe80:0::1%eth0')).toBe('same');
    expect(compareAddr('fe80::1%eth0', 'fe80::1%eth1')).toBe('differ');
    expect(compareAddr('exit.example.com', '203.0.113.2')).toBe('unknown');
    expect(compareAddr('Exit.Example.com', 'exit.example.com')).toBe('same');
  });
  it('outbound с доменом, адрес выхода IP: сверка не выполнена, но не fail', async () => {
    const { run } = setup({ outbounds: [{ protocol: 'vless', settings: { vnext: [{ address: 'exit.example.com', port: 10444, users: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }] }] } }] });
    expect(sig((await run()).out.checks, 'c3.ru-de.credentials')).toMatchObject({ unchecked: true, message: 'Адрес задан доменом, сверка не выполнена' });
  });
  it('лимит задан, userTraffic не пришёл: пометка в message без fail', async () => {
    const { p, run } = setup();
    Object.assign(p.state.users[1], { trafficLimitBytes: 1000 });
    const s = sig((await run()).out.checks, 'c3.ru-de.service-user');
    expect(s.ok).toBe(true);
    expect(s.message).toContain('userTraffic');
  });
});

describe('remnawave: options для service_user', () => {
  it('роль panel отдаёт имена пользователей', async () => {
    const { p, input } = setup();
    const r = await execute(options, input('panel'), p.deps);
    expect(JSON.parse(r.out!).options.service_user).toEqual([{ const: 'monitor' }, { const: 'cascade' }]);
  });
  it('30 тысяч пользователей: вывод разбирается, список полный и меньше 1 МБ (аудит п. 2)', async () => {
    const { p, input } = setup();
    p.state.users = Array.from({ length: 30_000 }, (_, i) => ({ username: `user_${i}` }));
    const r = await execute(options, input('panel'), p.deps);
    const o = JSON.parse(r.out!);
    expect(o.status).toBe('ok');
    expect(o.options.service_user).toHaveLength(30_000);
    expect(o.options.service_user[29_999]).toEqual({ const: 'user_29999' });
    expect(Buffer.byteLength(r.out!)).toBeLessThan(1_000_000);
  });
  it('больше 100 тысяч пользователей: degraded, список неполный (аудит п. 12)', async () => {
    const { p, input } = setup();
    p.state.users = Array.from({ length: 100_001 }, (_, i) => ({ username: `u${i}` }));
    const o = JSON.parse((await execute(options, input('panel'), p.deps)).out!);
    expect(o.status).toBe('degraded');
    expect(o.message).toContain('неполный');
    expect(o.options.service_user).toHaveLength(100_000);
    expect(o.options.config_profile).toHaveLength(1);
  });
  it('сбой списка пользователей: degraded, config_profile остаётся', async () => {
    const { p, input } = setup();
    p.state.usersListFails = true;
    const o = JSON.parse((await execute(options, input('panel'), p.deps)).out!);
    expect(o.status).toBe('degraded');
    expect(o.options).toEqual({ config_profile: [{ const: PROFILE, title: 'entry' }], service_user: [] });
  });
});
