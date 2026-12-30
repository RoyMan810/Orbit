import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildContext } from '../../../server/src/render/context.ts';
import { variableName } from '../../../server/src/render/context.ts';
import type { HookInput } from '../../../server/src/hooks/runner.ts';
import { execute, type Handler } from '../hooks/lib/io.ts';
import { adopt, firewall, grant, grantTokenName, hasWorkingConfigs, health, install, options, panelUrls, remove, wire } from '../hooks/lib/handlers.ts';
import { fetchSubscription, PanelClient, redactInbound } from '../hooks/lib/panel.ts';
import { fakePanel } from './fake-panel.ts';
import { PROFILE, registry as makeRegistry, t1, t2, t3 } from './topologies.ts';

const registry = makeRegistry();
const run = (h: Handler, p: ReturnType<typeof fakePanel>, input: HookInput) => execute(h, input, p.deps);
const input = (hook: string, role: string, server: string, topo = t1(), secrets: Record<string, string> = {}): HookInput => ({
  hook,
  module: 'remnawave',
  role,
  server,
  context: buildContext(topo, registry, server, role),
  secrets,
});
const out = (r: { out?: string }) => JSON.parse(r.out!) as { status: string; message?: string; secrets?: Record<string, string>; options?: Record<string, unknown> };

/** Панель с администратором и токеном Orbit, как после wire роли panel. */
async function wired(panel = fakePanel()) {
  const i = input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' });
  const r = out(await run(wire, panel, i));
  return { panel, secrets: { ADMIN_PASSWORD: 'Pw-1', API_TOKEN: r.secrets!.API_TOKEN } };
}

describe('install panel', () => {
  it('генерирует недостающие секреты в формате инструкции, существующие не трогает', async () => {
    const p = fakePanel();
    const r = out(await run(install, p, input('install', 'panel', 'main')));
    expect(r.status).toBe('ok');
    const s = r.secrets!;
    expect(Object.keys(s).sort()).toEqual(['ADMIN_PASSWORD', 'APP_SECRET', 'METRICS_PASS', 'POSTGRES_PASSWORD', 'WEBHOOK_SECRET_HEADER']);
    expect(s.APP_SECRET).toMatch(/^[0-9a-f]{128}$/); // openssl rand -hex 64
    expect(s.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{48}$/); // openssl rand -hex 24
    expect(s.WEBHOOK_SECRET_HEADER).toMatch(/^[0-9a-f]{64}$/); // .env.sample: ровно 64
    expect(s.ADMIN_PASSWORD).toMatch(/^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)[A-Za-z0-9]{32}$/);
    // повтор с готовыми секретами: нового нет
    const again = out(await run(install, p, input('install', 'panel', 'main', t1(), s)));
    expect(again.secrets).toEqual({});
    // не выдаёт чужие секреты
    expect(Object.keys(s).every((k) => variableName('remnawave', k).startsWith('REMNAWAVE_'))).toBe(true);
    expect(p.calls).toEqual([]); // панель не нужна
  });
});

describe('wire panel', () => {
  it('регистрирует администратора, выпускает токен с явными scopes и сроком', async () => {
    const p = fakePanel();
    const r = out(await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' })));
    expect(r.status).toBe('ok');
    expect(p.state.admins).toEqual([{ username: 'orbit-admin', password: 'Pw-1' }]);
    const tokenCall = p.calls.find((c) => c.path === '/api/tokens')!;
    expect(tokenCall.headers['x-remnawave-client-type']).toBe('browser');
    expect(tokenCall.body).toMatchObject({ expiresInDays: 3650 });
    expect((tokenCall.body as { scopes: string[] }).scopes).toContain('nodes:*');
    expect(r.message).toContain('2036-12-11'); // 14.12.2026 + 3650 дней (с високосными)
    expect(p.state.tokens.has(r.secrets!.API_TOKEN)).toBe(true);
    // все запросы с заголовками обратного прокси
    expect(p.calls.every((c) => c.headers['x-forwarded-for'] && c.headers['x-forwarded-proto'])).toBe(true);
  });

  it('повтор с действительным токеном ничего не делает', async () => {
    const { panel, secrets } = await wired();
    const before = panel.calls.length;
    const r = out(await run(wire, panel, input('wire', 'panel', 'main', t1(), secrets)));
    expect(r).toMatchObject({ status: 'ok', message: 'Токен Orbit действителен' });
    expect(r.secrets).toBeUndefined();
    expect(panel.calls.slice(before).map((c) => c.path)).toEqual(['/api/auth/status', '/api/system/metadata']);
  });

  it('токен отозван: вход существующим администратором и новый токен, второй администратор не создаётся', async () => {
    const { panel, secrets } = await wired();
    panel.state.tokens.delete(secrets.API_TOKEN);
    const r = out(await run(wire, panel, input('wire', 'panel', 'main', t1(), secrets)));
    expect(r.secrets!.API_TOKEN).not.toBe(secrets.API_TOKEN);
    expect(panel.state.admins).toHaveLength(1);
  });

  it('чужой администратор: отказ с понятным текстом, без пароля в сообщении', async () => {
    const p = fakePanel();
    p.state.admins.push({ username: 'orbit-admin', password: 'other' });
    const r = out(await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' })));
    expect(r.status).toBe('fail');
    expect(r.message).toContain('REMNAWAVE_ADMIN_PASSWORD');
    expect(r.message).not.toContain('Pw-1');
  });

  it('обрыв после POST /api/tokens: код 10, повтор безопасен', async () => {
    const p = fakePanel();
    p.state.dropAfterWrite = 'POST /api/tokens';
    const first = await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' }));
    expect(first.code).toBe(10);
    expect(first.out).toBeUndefined();
    const second = out(await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' })));
    expect(second.status).toBe('ok');
    expect(p.state.admins).toHaveLength(1);
  });

  it('обрыв после register: код 10, повтор входит как администратор', async () => {
    const p = fakePanel();
    p.state.dropAfterWrite = 'POST /api/auth/register';
    expect((await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' }))).code).toBe(10);
    const second = out(await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' })));
    expect(second.status).toBe('ok');
    expect(p.calls.filter((c) => c.path === '/api/auth/register')).toHaveLength(1);
  });

  it('панель не поднялась за отведённое время: fail, а не код 10 (ничего не записывалось)', async () => {
    const p = fakePanel();
    p.state.down = true;
    const r = await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' }));
    expect(r.code).toBe(0);
    expect(out(r).status).toBe('fail');
  });

  it('адрес панели: loopback, затем публичный домен', async () => {
    const p = fakePanel({ base: 'https://panel.example.com' });
    const r = out(await run(wire, p, input('wire', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' })));
    expect(r.status).toBe('ok');
    expect(p.calls[0].path).toBe('http://127.0.0.1:3000/api/auth/status'); // loopback не ответил, дальше публичный домен
    expect(p.calls[1].path).toBe('/api/auth/status');
  });
});

describe('health', () => {
  it('panel: ok, токен отклонён или панель недоступна: fail', async () => {
    const { panel, secrets } = await wired();
    expect(out(await run(health, panel, input('health', 'panel', 'main', t1(), secrets))).status).toBe('ok');
    panel.state.tokens.delete(secrets.API_TOKEN);
    expect(out(await run(health, panel, input('health', 'panel', 'main', t1(), secrets)))).toMatchObject({ status: 'fail', message: expect.stringContaining('Токен') });
    panel.state.down = true;
    expect(out(await run(health, panel, input('health', 'panel', 'main', t1(), secrets))).status).toBe('fail');
  });

  it('node: connected -> ok; ждёт подключения, по таймауту fail с портом', async () => {
    const { panel, secrets } = await wired();
    const i = input('wire', 'node', 'main', t1(), secrets);
    await run(wire, panel, i);
    expect(out(await run(health, panel, { ...i, hook: 'health' })).status).toBe('ok');
    (panel.state.nodes[0] as { isConnected: boolean }).isConnected = false;
    const r = out(await run(health, panel, { ...i, hook: 'health' }));
    expect(r.status).toBe('fail');
    expect(r.message).toContain('2222');
  });

  it('node: нет в панели -> fail, отключена -> degraded', async () => {
    const { panel, secrets } = await wired();
    const i = input('health', 'node', 'main', t1(), secrets);
    expect(out(await run(health, panel, i)).status).toBe('fail');
    await run(wire, panel, { ...i, hook: 'wire' });
    (panel.state.nodes[0] as { isDisabled: boolean }).isDisabled = true;
    expect(out(await run(health, panel, i)).status).toBe('degraded');
  });
});

describe('node', () => {
  // ноды на отдельных серверах: панель по публичному домену
  const remote = () => wired(fakePanel({ base: 'https://panel.example.com' }));

  it('install: SECRET_KEY из keygen по токену Orbit, повтор не выпускает новый', async () => {
    const { panel, secrets } = await remote();
    const r = out(await run(install, panel, input('install', 'node', 'main', t1(), secrets)));
    expect(r.secrets!.SECRET_KEY).toMatch(/^key-/);
    const again = out(await run(install, panel, input('install', 'node', 'main', t1(), { ...secrets, SECRET_KEY: 'have' })));
    expect(again.secrets).toBeUndefined();
    expect(out(await run(install, panel, input('install', 'node', 'main', t1(), {}))).status).toBe('fail');
  });

  it('wire: создаёт ноду с явным портом и профилем, повтор ничего не меняет, смена порта идёт PATCH', async () => {
    const { panel, secrets } = await remote();
    const i = input('wire', 'node', 'node2', t2(), secrets);
    panel.state.nodes.length = 0;
    expect(out(await run(wire, panel, i)).status).toBe('ok');
    const create = panel.calls.find((c) => c.method === 'POST' && c.path === '/api/nodes')!;
    expect(create.body).toEqual({
      name: 'de-exit',
      address: '203.0.113.22',
      port: 2223,
      configProfile: { activeConfigProfileUuid: PROFILE, activeInbounds: ['in-1'] },
    });
    const n = panel.calls.length;
    expect(out(await run(wire, panel, i)).message).toContain('уже настроена');
    expect(panel.calls.slice(n).some((c) => c.method !== 'GET')).toBe(false);
    // порт изменён в топологии
    const t = t2();
    t.servers[2].role_config!.node.node_port = 2300;
    const r = out(await run(wire, panel, input('wire', 'node', 'node2', t, secrets)));
    expect(r.message).toContain('port');
    expect(panel.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ uuid: panel.state.nodes[0].uuid, port: 2300 }]);
    expect(panel.state.nodes).toHaveLength(1);
  });

  it('wire: имя по умолчанию id сервера; без профиля и без адреса fail', async () => {
    const { panel, secrets } = await remote();
    expect(out(await run(wire, panel, input('wire', 'node', 'node1', t2(), secrets))).status).toBe('ok');
    expect(panel.state.nodes[0].name).toBe('node1');
    const t = t2();
    delete t.servers[1].role_config;
    expect(out(await run(wire, panel, input('wire', 'node', 'node1', t, secrets)))).toMatchObject({ status: 'fail', message: expect.stringContaining('профиль') });
  });

  it('wire: обрыв после POST /api/nodes -> код 10, повтор находит ноду и не дублирует', async () => {
    const { panel, secrets } = await remote();
    panel.state.dropAfterWrite = 'POST /api/nodes';
    const i = input('wire', 'node', 'node1', t2(), secrets);
    expect((await run(wire, panel, i)).code).toBe(10);
    expect(panel.state.nodes).toHaveLength(1);
    expect(out(await run(wire, panel, i)).status).toBe('ok');
    expect(panel.state.nodes).toHaveLength(1);
  });

  it('remove: удаляет ноду; повтор и недоступная панель не ошибка', async () => {
    const { panel, secrets } = await remote();
    await run(wire, panel, input('wire', 'node', 'node1', t2(), secrets));
    const i = input('remove', 'node', 'node1', t2(), secrets);
    expect(out(await run(remove, panel, i)).message).toContain('удалена');
    expect(panel.state.nodes).toEqual([]);
    expect(out(await run(remove, panel, i)).status).toBe('ok');
    panel.state.down = true;
    expect(out(await run(remove, panel, i)).status).toBe('degraded');
    expect(out(await run(remove, panel, { ...i, role: 'panel' })).status).toBe('ok');
  });

  it('options: профили панели как {const, title}, без тел профилей', async () => {
    const { panel, secrets } = await remote();
    const r = await run(options, panel, input('options', 'node', 'node1', t2(), secrets));
    expect(out(r).options).toEqual({ config_profile: [{ const: PROFILE, title: 'main-profile' }] });
    expect(r.out).not.toContain('SECRET-REALITY-KEY');
    const empty = out(await run(options, panel, input('options', 'node', 'node1', t2(), {})));
    expect(empty).toMatchObject({ status: 'degraded', options: {} });
  });

  it('список пользователей: панель режет страницу, читаются все; недосчитались total = неполный', async () => {
    const users = Array.from({ length: 250 }, (_, i) => ({ username: `u${i}` }));
    const client = (list: typeof users, total: number) => {
      const c = new PanelClient(['http://p'], {} as never);
      (c as unknown as { call: unknown }).call = (async (_m: string, path: string) => { const s = Number(new URLSearchParams(path.split('?')[1]).get('start')); return { users: list.slice(s, s + 100), total }; }) as never;
      return c;
    };
    expect(await client(users, 250).listUsernames('t')).toMatchObject({ complete: true, names: { length: 250 } });
    expect(await client(users, 300).listUsernames('t')).toMatchObject({ complete: false, names: { length: 250 } });
  });
});

describe('перенаправления панели и подписки', () => {
  const calls: (string | undefined)[] = [];
  const deps = {
    fetch: (async (url: string, init: RequestInit) => {
      calls.push(init.redirect);
      return url.endsWith('/api/auth/status') ? new Response('{}') : new Response(null, { status: 302, headers: { location: 'https://evil.test' } });
    }) as typeof fetch,
    sleep: async () => {},
    now: () => new Date(),
  };

  it('нет связи с панелью: в тексте причина, а не только «fetch failed»', async () => {
    const down = { ...deps, fetch: (async () => { throw new TypeError('fetch failed', { cause: new Error('self-signed certificate') }); }) as typeof fetch };
    await expect(new PanelClient(['https://p'], down).resolve()).rejects.toThrow('https://p: fetch failed: self-signed certificate');
  });

  it('не выполняются: понятная ошибка панели, код 3xx у подписки', async () => {
    await expect(new PanelClient(['https://p'], deps).login('a', 'b')).rejects.toThrow(/HTTP 302: панель ответила перенаправлением/);
    expect((await fetchSubscription(deps, 'https://s/x', 'ua')).status).toBe(302);
    expect(new Set(calls)).toEqual(new Set(['manual']));
  });
});

describe('subscription-page', () => {
  it('install: токен страницы с минимальными scopes от имени администратора', async () => {
    const { panel, secrets } = await wired();
    const r = out(await run(install, panel, input('install', 'subscription-page', 'main', t1(), secrets)));
    const tok = r.secrets!.SUB_API_TOKEN;
    expect(panel.state.tokens.get(tok)).toEqual(['subscriptions:read', 'subscription-page-configs:read', 'system:read']);
    expect(out(await run(install, panel, input('install', 'subscription-page', 'main', t1(), { ...secrets, SUB_API_TOKEN: tok }))).secrets).toBeUndefined();
  });

  it('wire: служебный пользователь monitor, повтор не дублирует; без сквада degraded', async () => {
    const { panel, secrets } = await wired();
    const i = input('wire', 'subscription-page', 'main', t1(), secrets);
    expect(out(await run(wire, panel, i)).status).toBe('degraded');
    expect(panel.state.users).toHaveLength(1);
    expect(panel.state.users[0]).toMatchObject({ username: 'monitor', expireAt: '2999-12-31T23:59:59.000Z' });
    expect(out(await run(wire, panel, i)).message).toContain('уже есть');
    expect(panel.state.users).toHaveLength(1);
  });

  it('wire: со сквадом orbit-monitor пользователь в нём и статус ok', async () => {
    const { panel, secrets } = await wired();
    panel.state.squads.push({ uuid: 'sq-1', name: 'orbit-monitor' });
    expect(out(await run(wire, panel, input('wire', 'subscription-page', 'main', t1(), secrets))).status).toBe('ok');
    expect(panel.state.users[0].activeInternalSquads).toEqual([{ uuid: 'sq-1' }]);
  });

  it('wire: сквад создан позже пользователя: monitor добавлен в него, прочие сквады остались, повтор ничего не меняет', async () => {
    const { panel, secrets } = await wired();
    const i = input('wire', 'subscription-page', 'main', t1(), secrets);
    await run(wire, panel, i);
    panel.state.users[0].activeInternalSquads = [{ uuid: 'sq-own' }];
    panel.state.squads.push({ uuid: 'sq-1', name: 'orbit-monitor' });
    expect(out(await run(wire, panel, i))).toMatchObject({ status: 'ok', message: expect.stringContaining('добавлен') });
    expect(panel.state.users[0].activeInternalSquads).toEqual([{ uuid: 'sq-own' }, { uuid: 'sq-1' }]);
    const before = panel.calls.length;
    expect(out(await run(wire, panel, i)).message).toContain('уже есть');
    expect(panel.calls.slice(before).filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  async function withMonitor() {
    const { panel, secrets } = await wired();
    panel.state.squads.push({ uuid: 'sq-1', name: 'orbit-monitor' });
    const i = input('health', 'subscription-page', 'main', t1(), secrets);
    await run(wire, panel, { ...i, hook: 'wire' });
    return { panel, i };
  }

  it('health: подписка с рабочими конфигурациями ok, клиентский User-Agent и формат /json', async () => {
    const { panel, i } = await withMonitor();
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'ok' });
    const sub = panel.calls.find((c) => c.path.includes('/json'))!;
    expect(sub.path).toMatch(/^http:\/\/127\.0\.0\.1:3010\/short\d+\/json$/);
    expect(sub.headers['user-agent']).toMatch(/^Xray-core\//);
  });

  it('health: страница ещё стартует (502, сетевая ошибка), затем 200 -> ok; прочие коды без повторов', async () => {
    const { panel, i } = await withMonitor();
    const good = panel.state.sub;
    const real = panel.deps.fetch;
    let n = 0;
    panel.deps.fetch = async (u, init) => {
      if (String(u).endsWith('/json') && n < 100 && n++ < 2) {
        if (n === 1) throw new TypeError('fetch failed: ECONNREFUSED');
        panel.state.sub = { status: 502, body: '' };
      } else if (n < 100) panel.state.sub = good;
      return real(u, init);
    };
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'ok' });
    expect(n).toBe(3);
    n = 100; // дальше без подмен
    panel.state.sub = { status: 403, body: '' };
    const before = panel.calls.length;
    expect(out(await run(health, panel, i)).status).toBe('fail');
    expect(panel.calls.slice(before).filter((c) => c.path.endsWith('/json'))).toHaveLength(1);
  });

  it('health: 200 с заглушками не ok', async () => {
    const { panel, i } = await withMonitor();
    panel.state.sub.body = JSON.stringify([{ outbounds: [{ settings: { vnext: [{ address: '0.0.0.0', port: 1 }] } }] }]);
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'degraded', message: expect.stringContaining('нод в панели пока нет') });
    panel.state.nodes.push({ uuid: 'n-1', name: 'x', address: '9.9.9.9', isConnected: true });
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'fail', message: expect.stringContaining('заглушк') });
    panel.state.sub = { status: 403, body: '' };
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'fail', message: expect.stringContaining('403') });
    panel.state.sub = { status: 200, body: 'dmxlc3M6Ly8=' };
    expect(out(await run(health, panel, i)).message).toContain('не Xray JSON');
  });

  it('health: пользователь не ACTIVE -> fail; префикс попадает в путь', async () => {
    const { panel, i } = await withMonitor();
    const t = t1();
    t.modules.remnawave.config = { subscription_prefix: 's' };
    const withPrefix = { ...i, context: buildContext(t, registry, 'main', 'subscription-page') };
    await run(health, panel, withPrefix);
    expect(panel.calls.at(-1)!.path).toMatch(/\/s\/short\d+\/json$/);
    (panel.state.users[0] as { status: string }).status = 'EXPIRED';
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'fail', message: expect.stringContaining('EXPIRED') });
  });
});

describe('вспомогательное', () => {
  it('hasWorkingConfigs различает заглушку, рабочий вариант и не-JSON', () => {
    const vless = (address: string, port = 443) => JSON.stringify({ outbounds: [{ protocol: 'vless', settings: { vnext: [{ address, port }] } }] });
    expect(hasWorkingConfigs(vless('0.0.0.0', 1))).toBe(false);
    expect(hasWorkingConfigs(vless('a.example.com'))).toBe(true);
    expect(hasWorkingConfigs(JSON.stringify({ outbounds: [{ protocol: 'trojan', settings: { servers: [{ address: 'b.example.com', port: 443 }] } }] }))).toBe(true);
    // Hysteria 2: адрес прямо в settings
    const hy2 = (address: string, port: number) => JSON.stringify([{ outbounds: [{ protocol: 'hysteria', settings: { version: 2, address, port } }] }]);
    expect(hasWorkingConfigs(hy2('c.example.com', 443))).toBe(true);
    expect(hasWorkingConfigs(hy2('0.0.0.0', 1))).toBe(false);
    // заглушка с dns.servers и freedom не даёт ложного ok
    const stub = { dns: { servers: ['8.8.8.8', { address: '1.1.1.1', port: 53 }] }, outbounds: [{ protocol: 'freedom', settings: { address: 'x.example.com' } }, { protocol: 'vless', settings: { vnext: [{ address: '0.0.0.0', port: 1 }] } }] };
    expect(hasWorkingConfigs(JSON.stringify([stub]))).toBe(false);
    expect(hasWorkingConfigs('vless://...')).toBeNull();
  });
  it('loopback панели только если роль на сервере контроллера (хуки идут с контроллера)', () => {
    const t = t2();
    t.servers[0].roles = ['controller', 'ingress'];
    t.servers[1].roles = ['panel', 'node'];
    t.servers[1].role_config = { node: { config_profile: PROFILE } };
    const own = (x: ReturnType<typeof t2>, role: string, server: string) => panelUrls(buildContext(x, registry, server, role));
    expect(own(t, 'node', 'node1')).toEqual(['https://panel.example.com']);
    expect(own(t1(), 'node', 'main')[0]).toBe('http://127.0.0.1:3000');
  });
  it('findNode не ищет по адресу "null"', async () => {
    const t = t1();
    t.servers[0].address = undefined;
    const { panel, secrets } = await wired();
    const i = { ...input('health', 'node', 'main', t, secrets) };
    expect(out(await run(health, panel, i))).toMatchObject({ status: 'fail', message: expect.stringContaining('не найдена') });
  });
  it('redactInbound скрывает закрытые ключи', () => {
    expect(JSON.stringify(redactInbound({ rawInbound: { privateKey: 'K', certificates: [{ key: 'T' }] } }))).not.toMatch(/"K"|"T"/);
  });
  it('хуки запускаются как процессы: node <файл>, JSON на stdin, вывод JSON (без сети: install panel)', () => {
    const file = resolve(import.meta.dirname, '../hooks/install.ts');
    const i = input('install', 'panel', 'main');
    const r = spawnSync(process.execPath, [file], { input: JSON.stringify(i), encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).secrets.APP_SECRET).toMatch(/^[0-9a-f]{128}$/);
    expect(r.stderr).toBe('');
  });
  it('топология T3: страница на отдельном сервере получает адрес панели по домену', () => {
    expect(buildContext(t3(), registry, 'sub', 'subscription-page').endpoints['remnawave.api']).toBe('https://panel.example.com');
  });
});

describe('adopt', () => {
  const ALL = ['system:read', 'nodes:read', 'config-profiles:read', 'users:read'];
  const panelWith = (scopes: string[]) => {
    const p = fakePanel();
    p.state.tokens.set('tok', scopes);
    return p;
  };
  const go = (p: ReturnType<typeof fakePanel>, role: string, server: string, secrets: Record<string, string> = { API_TOKEN: 'tok' }) => run(adopt, p, input('adopt', role, server, t1(), secrets)).then(out);

  it('права есть: ноды сопоставлены по адресу, в панель ничего не записано', async () => {
    const p = panelWith(ALL);
    const own = t1().servers.find((s) => s.roles.includes('node'))!;
    p.state.nodes.push({ uuid: 'n1', name: 'fra', address: own.address }, { uuid: 'n2', name: 'чужая', address: '192.0.2.99' });
    const r = await go(p, 'panel', 'main');
    expect(r).toMatchObject({ status: 'ok' });
    expect(r.message).toContain(`fra на сервере ${own.id}`);
    expect(r.message).toContain('без сервера в Orbit: чужая');
    expect(r.message).toContain('Хосты: не прочитаны');
    expect((await go(panelWith([...ALL, 'hosts:read']), 'panel', 'main')).message).toMatch(/Профили: \S+.*Хосты: DE 1, FI/);
    const broken = panelWith([...ALL, 'hosts:read']);
    broken.state.hostsFail = true;
    expect(await go(broken, 'panel', 'main')).toMatchObject({ status: 'ok', message: expect.stringContaining('Хосты: не прочитаны') });
    expect((await go(p, 'node', own.id)).status).toBe('ok');
    expect(p.calls.every((c) => c.method === 'GET')).toBe(true);
  });
  it('недостающие права названы', async () => {
    const r = await go(panelWith(['system:read', 'nodes:read']), 'panel', 'main');
    expect(r).toMatchObject({ status: 'fail' });
    expect(r.message).toContain('config-profiles:read, users:read');
  });
  it('токена нет или он отклонён: отказ', async () => {
    expect(await go(panelWith(ALL), 'panel', 'main', {})).toMatchObject({ status: 'fail', message: expect.stringContaining('Не задан') });
    expect(await go(panelWith(ALL), 'panel', 'main', { API_TOKEN: 'чужой' })).toMatchObject({ status: 'fail' });
  });
  it('ноды в панели нет: degraded, принятие не блокируется', async () => {
    const own = t1().servers.find((s) => s.roles.includes('node'))!;
    expect(await go(panelWith(ALL), 'node', own.id)).toMatchObject({ status: 'degraded' });
  });
});

describe('grant', () => {
  const g = (consumer: { module: string; role: string }, scopes: string[]): HookInput => ({
    ...input('grant', 'panel', 'main', t1(), { ADMIN_PASSWORD: 'Pw-1' }),
    grant: { capability: 'remnawave.api', scopes, consumer: { ...consumer, server: 'main' } },
  });
  const secretOf = (r: { out?: string }) => (JSON.parse(r.out!) as { secret?: string }).secret!;

  it('выпускает токен с явными scopes и коротким именем', async () => {
    const { panel } = await wired();
    const r = await run(grant, panel, g({ module: 'bedolaga', role: 'bot' }, ['users:read', 'system:read']));
    expect(out(r).status).toBe('ok');
    expect(panel.state.tokens.get(secretOf(r))).toEqual(['users:read', 'system:read']);
    const call = panel.calls.filter((c) => c.path === '/api/tokens').at(-1)!;
    expect(call.body).toMatchObject({ name: expect.stringMatching(/^orbit-bedolaga-bot-r[0-9a-f]{8}$/), scopes: ['users:read', 'system:read'] });
    expect(r.out).not.toContain('Pw-1');
  });

  it('повтор grant удаляет прежний токен по uuid и не трогает чужие с тем же именем', async () => {
    const { panel } = await wired();
    const other = secretOf(await run(grant, panel, g({ module: 'bedolaga', role: 'cabinet' }, ['users:read'])));
    const foreign = secretOf(await run(grant, panel, g({ module: 'bedolaga', role: 'bot' }, ['users:read'])));
    const firstRun = await run(grant, panel, g({ module: 'bedolaga', role: 'bot' }, ['users:read']));
    const first = secretOf(firstRun);
    const again = g({ module: 'bedolaga', role: 'bot' }, ['users:read']);
    again.grant!.revoke = [(JSON.parse(firstRun.out!) as { token: { id: string } }).token.id];
    const second = secretOf(await run(grant, panel, again));
    expect(panel.state.tokens.has(foreign)).toBe(true);
    expect(panel.state.tokens.has(first)).toBe(false);
    expect(panel.state.tokens.has(second)).toBe(true);
    expect(panel.state.tokens.has(other)).toBe(true);
  });

  it('сбой выпуска оставляет потребителю прежний токен', async () => {
    const { panel } = await wired();
    const first = secretOf(await run(grant, panel, g({ module: 'bedolaga', role: 'bot' }, ['users:read'])));
    panel.state.tokenCreateFails = true;
    const r = await run(grant, panel, g({ module: 'bedolaga', role: 'bot' }, ['users:read']));
    expect(r.code !== 0 || out(r).status !== 'ok').toBe(true);
    expect(panel.state.tokens.has(first)).toBe(true);
  });

  it('длинное имя режется до 30 знаков, имена разных потребителей не совпадают', () => {
    const a = grantTokenName('bedolaga-cabinet', 'cabinet-frontend');
    const b = grantTokenName('bedolaga-cabinet', 'cabinet-frontend2');
    expect(a.length).toBeLessThanOrEqual(30);
    expect(a).not.toBe(b);
    expect(a).toBe(grantTokenName('bedolaga-cabinet', 'cabinet-frontend'));
    expect(grantTokenName('a', 'b')).toBe('orbit-a-b');
  });

  it('пустые scopes: fail без запросов к панели', async () => {
    const panel = fakePanel();
    const r = out(await run(grant, panel, g({ module: 'bedolaga', role: 'bot' }, [])));
    expect(r.status).toBe('fail');
    expect(r.message).toContain('не объявил права');
    expect(panel.calls).toEqual([]);
  });
});

describe('firewall', () => {
  type Rule = { port: number | [number, number]; proto: string; from: string };
  const fw = (r: { out?: string }) => JSON.parse(r.out!) as { status: string; message?: string; firewall?: { rules: Rule[]; drift?: string[] } };
  /** Панель с подключённой нодой main и заданными inbound (rawInbound с «секретом»). */
  async function withInbounds(raws: Record<string, unknown>[], topo = t1()) {
    const { panel, secrets } = await wired();
    await run(wire, panel, input('wire', 'node', 'main', topo, secrets));
    panel.state.inbounds = raws.map((rawInbound, n) => ({ uuid: `in-${n}`, profileUuid: PROFILE, tag: `t${n}`, rawInbound: { ...rawInbound, privateKey: 'TOP-SECRET-KEY' } }));
    return { panel, i: input('firewall', 'node', 'main', topo, secrets) };
  }
  const rulesOf = async (raws: Record<string, unknown>[], topo = t1()) => {
    const { panel, i } = await withInbounds(raws, topo);
    const r = await run(firewall, panel, i);
    expect(r.out).not.toContain('TOP-SECRET-KEY');
    return fw(r);
  };

  it('shadowsocks tcp,udp -> два правила; vless raw -> tcp', async () => {
    const r = await rulesOf([{ protocol: 'shadowsocks', port: 1234, settings: { network: 'tcp,udp' } }, { protocol: 'vless', port: '443', streamSettings: { network: 'raw' } }]);
    expect(r.firewall!.rules).toEqual([
      { port: 1234, proto: 'tcp', from: 'any' },
      { port: 1234, proto: 'udp', from: 'any' },
      { port: 443, proto: 'tcp', from: 'any' },
    ]);
  });
  it('hysteria и xhttp h3 -> udp, xhttp h3+h2 -> tcp', async () => {
    const r = await rulesOf([
      { protocol: 'hysteria', port: 8443, streamSettings: { network: 'hysteria' } },
      { protocol: 'vless', port: 9443, streamSettings: { network: 'xhttp', tlsSettings: { alpn: ['h3'] } } },
      { protocol: 'vless', port: 9444, streamSettings: { network: 'xhttp', tlsSettings: { alpn: ['h3', 'h2'] } } },
    ]);
    expect(r.firewall!.rules.map((x) => `${x.port}/${x.proto}`)).toEqual(['8443/udp', '9443/udp', '9444/tcp']);
  });
  it('диапазон и список портов', async () => {
    const r = await rulesOf([{ protocol: 'vless', port: '1000-1002' }, { protocol: 'vless', port: '80,2000-2010' }]);
    expect(r.firewall!.rules.map((x) => x.port)).toEqual([[1000, 1002], 80, [2000, 2010]]);
  });
  it('порт моста внутри диапазона inbound: диапазон делится, мост открыт только ноде-входу', async () => {
    const t = t1();
    t.links = [{ kind: 'cascade' as const, to: 'main', expected_exit_ip: '203.0.113.9', id: 'a', from: 'edge1', outbound: 'vless', bridge_port: 10444 }];
    const r = await rulesOf([{ protocol: 'vless', port: '10000-20000' }, { protocol: 'vless', port: '10443-10444' }], t);
    expect(r.firewall!.rules).toEqual([
      { port: [10000, 10443], proto: 'tcp', from: 'any' },
      { port: [10445, 20000], proto: 'tcp', from: 'any' },
      { port: 10443, proto: 'tcp', from: 'any' },
      { port: 10444, proto: 'tcp', from: 'server:edge1' },
    ]);
  });
  it('listen на loopback пропущен, env: в drift', async () => {
    const r = await rulesOf([{ protocol: 'vless', port: 10000, listen: '127.0.0.1' }, { protocol: 'vless', port: 'env:XRAY_PORT' }]);
    expect(r.firewall!.rules).toEqual([]);
    expect(r.firewall!.drift).toEqual(['порт inbound t1 задан переменной окружения, правило не создано']);
  });
  it('bridge-порт входящего каскада: vless tcp, hysteria2 udp, от сервера-источника', async () => {
    const t = t1();
    const link = { kind: 'cascade' as const, to: 'main', expected_exit_ip: '203.0.113.9' };
    t.links = [
      { ...link, id: 'a', from: 'edge1', outbound: 'vless', bridge_port: 8444 },
      { ...link, id: 'b', from: 'edge2', outbound: 'hysteria2', bridge_port: 8445 },
      { ...link, id: 'c', from: 'main', to: 'other', outbound: 'vless', bridge_port: 8446 },
    ];
    const r = await rulesOf([{ protocol: 'vless', port: 10000, listen: '127.0.0.1' }], t);
    expect(r.firewall!.rules).toEqual([
      { port: 8444, proto: 'tcp', from: 'server:edge1' },
      { port: 8445, proto: 'udp', from: 'server:edge2' },
    ]);
  });
  it('bridge-inbound в профиле ноды-выхода всем не открывается, только ноде-входу', async () => {
    const t = t1();
    t.links = [{ kind: 'cascade' as const, to: 'main', expected_exit_ip: '203.0.113.9', id: 'a', from: 'edge1', outbound: 'vless', bridge_port: 10444 }];
    const r = await rulesOf([{ protocol: 'vless', port: 443 }, { protocol: 'vless', port: 10444 }], t);
    expect(r.firewall!.rules).toEqual([
      { port: 443, proto: 'tcp', from: 'any' },
      { port: 10444, proto: 'tcp', from: 'server:edge1' },
    ]);
  });
  it('bridge hysteria2 на порту tcp-inbound клиентов: правило 443/tcp для всех остаётся', async () => {
    const t = t1();
    t.links = [{ kind: 'cascade' as const, to: 'main', expected_exit_ip: '203.0.113.9', id: 'a', from: 'edge1', outbound: 'hysteria2', bridge_port: 443 }];
    const r = await rulesOf([{ protocol: 'vless', port: 443 }, { protocol: 'hysteria', port: 443, streamSettings: { network: 'hysteria' } }], t);
    expect(r.firewall!.rules).toEqual([
      { port: 443, proto: 'tcp', from: 'any' },
      { port: 443, proto: 'udp', from: 'server:edge1' },
    ]);
  });
  it('нет inbound или профиля у ноды: fail без секретов, не ok с пустым списком', async () => {
    const none = await withInbounds([]);
    const r1 = fw(await run(firewall, none.panel, none.i));
    expect(r1).toMatchObject({ status: 'fail', message: expect.stringContaining('не найдены активные inbound') });
    const { panel, i } = await withInbounds([{ protocol: 'vless', port: 443 }]);
    (panel.state.nodes[0] as { configProfile?: unknown }).configProfile = undefined;
    const out = await run(firewall, panel, i);
    expect(fw(out)).toMatchObject({ status: 'fail', message: expect.stringContaining('не найдены активные inbound') });
    expect(out.out).not.toContain('TOP-SECRET-KEY');
  });
  it('ответ панели не JSON: сообщение без фрагмента тела', async () => {
    const { panel, i } = await withInbounds([{ protocol: 'vless', port: 443 }]);
    const deps = { ...panel.deps, fetch: (async (u: string, init?: RequestInit) => (String(u).endsWith('/api/nodes') ? new Response('{"k":TOP-SECRET-BODY', { status: 200 }) : panel.deps.fetch(u, init))) as typeof fetch };
    const out = await execute(firewall, i, deps);
    expect(fw(out).status).toBe('fail');
    expect(out.out).not.toContain('TOP-SECRET-BODY');
  });
  it('нода не найдена в панели -> fail с причиной; роль не node -> пусто без обращения к панели', async () => {
    const { panel, secrets } = await wired();
    const r = fw(await run(firewall, panel, input('firewall', 'node', 'main', t1(), secrets)));
    expect(r).toMatchObject({ status: 'fail', message: expect.stringContaining('не найдена') });
    const p = fakePanel();
    expect(fw(await run(firewall, p, input('firewall', 'panel', 'main')))).toEqual({ status: 'ok', firewall: { rules: [] } });
    expect(p.calls).toEqual([]);
  });
});
