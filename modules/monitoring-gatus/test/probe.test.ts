import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { connect, createServer as createTcp } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkC1, freePort, isPrivateIPv4, normalizeIp, parseTargets, selectEntries, startProbe, xrayConfig, type Target } from '../probe/lib.ts';

const fakeXray = join(resolve(import.meta.dirname), 'fixtures/fake-xray.mjs');
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  delete process.env.FAKE_XRAY_MODE;
});

const listenHttp = (handler: Parameters<typeof createServer>[1]) =>
  new Promise<{ port: number; srv: Server }>((resolve) => {
    const srv = createServer(handler);
    closers.push(() => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); }));
    srv.listen(0, '127.0.0.1', () => resolve({ port: (srv.address() as { port: number }).port, srv }));
  });
const listenTcp = () =>
  new Promise<number>((resolve) => {
    const srv = createTcp((s) => s.destroy());
    closers.push(() => new Promise((r) => srv.close(() => r())));
    srv.listen(0, '127.0.0.1', () => resolve((srv.address() as { port: number }).port));
  });

// Фиктивные ключи: настоящих UUID и ключей стенда здесь нет
const vlessFlat = (address: string, port: number) => ({
  tag: 'proxy', protocol: 'vless',
  settings: { address, port, id: '00000000-0000-4000-8000-000000000001', encryption: 'none' },
  streamSettings: { network: 'tcp', security: 'reality', realitySettings: { serverName: 'example.com', publicKey: 'FAKEKEY', shortId: 'ab' } },
});
const vlessVnext = (address: string, port: number) => ({
  tag: 'proxy', protocol: 'vless',
  settings: { vnext: [{ address, port, users: [{ id: '00000000-0000-4000-8000-000000000001', encryption: 'none' }] }] },
});
const ssServers = (address: string, port: number) => ({
  protocol: 'shadowsocks', settings: { servers: [{ address, port, method: 'chacha20-ietf-poly1305', password: 'FAKEPASS' }] },
});
const hy2 = (address: string, port: number) => ({ tag: 'hy', protocol: 'hysteria', settings: { version: 2, address, port } });
const sub = (...outbounds: object[]) => outbounds.map((o) => ({ remarks: 'x', inbounds: [{ tag: 'old', port: 1080, protocol: 'socks' }], outbounds: [o, { tag: 'direct', protocol: 'freedom' }], routing: { rules: [] }, dns: {} }));

describe('parseTargets', () => {
  const entry = { link: 'n1-n2', from: 'node1', protocol: 'vless', bridge_host: '203.0.113.22', bridge_port: 10444 };
  const point = { link: 'n1-n2', protocol: 'vless', entry_address: '203.0.113.21', subscription_url: 'https://sub.example.com/abc', expected_exit_ip: '203.0.113.22' };
  it('JSON и base64 дают одно и то же; пусто это []', () => {
    expect(parseTargets(JSON.stringify([entry]), 'entry')).toEqual([entry]);
    expect(parseTargets(Buffer.from(JSON.stringify([entry])).toString('base64'), 'entry')).toEqual([entry]);
    expect(parseTargets(undefined, 'point')).toEqual([]);
    expect(parseTargets('  ', 'point')).toEqual([]);
  });
  it('поля по режимам', () => {
    expect(parseTargets(JSON.stringify([point]), 'point')).toHaveLength(1);
    expect(() => parseTargets(Buffer.from('{}').toString('base64'), 'entry')).toThrow(/массив/);
    expect(() => parseTargets('not json', 'entry')).toThrow(/PROBE_TARGETS/);
  });
  it('плохая запись пропускается по одной, остальные работают; сообщение без значений полей', () => {
    const skipped: string[] = [];
    const list = [{ ...entry, bridge_port: 70000 }, entry, { ...entry, link: 'A b' }, { ...entry, protocol: 'SECRET-VALUE', link: 'x' }, null];
    expect(parseTargets(JSON.stringify(list), 'entry', (m) => skipped.push(m))).toEqual([entry]);
    expect(skipped).toHaveLength(4);
    expect(skipped[0]).toMatch(/\[0\].*bridge_port.*пропущена/);
    expect(skipped.join()).not.toContain('SECRET-VALUE');
    expect(parseTargets(JSON.stringify([{ ...point, subscription_url: '' }, point]), 'point')).toEqual([point]);
  });
});

describe('конфигурация Xray из подписки', () => {
  it('остаются конфиги с адресом ноды-входа: плоская форма, vnext, servers; чужие пропускаются', () => {
    const s = sub(vlessFlat('203.0.113.21', 8443), vlessVnext('203.0.113.21', 8444), ssServers('203.0.113.21', 1234), vlessFlat('203.0.113.99', 8443));
    const e = selectEntries(s, '203.0.113.21');
    expect(e.map((x) => [x.protocol, x.port, x.udp])).toEqual([['vless', 8443, false], ['vless', 8444, false], ['shadowsocks', 1234, false]]);
    expect(selectEntries(s, '203.0.113.77')).toEqual([]);
  });
  it('адрес сравнивается без учёта регистра; hysteria помечается UDP', () => {
    const e = selectEntries(sub(hy2('Entry.Example.com', 443)), 'entry.example.com');
    expect(e).toHaveLength(1);
    expect(e[0].udp).toBe(true);
  });
  it('не массив и мусор не падают', () => {
    expect(selectEntries(null, 'a')).toEqual([]);
    expect(selectEntries('x', 'a')).toEqual([]);
    expect(selectEntries([{ outbounds: 5 }], 'a')).toEqual([]);
    expect(selectEntries({ outbounds: [vlessFlat('a', 1)] }, 'a')).toHaveLength(1);
  });
  it('xrayConfig: один socks на 127.0.0.1, логи выключены, маршрут в outbound входа, остальное сохранено', () => {
    const [entry] = selectEntries(sub(vlessFlat('203.0.113.21', 8443)), '203.0.113.21');
    const cfg = xrayConfig(entry, 41234) as { log: unknown; inbounds: { listen: string; port: number; protocol: string; tag: string }[]; outbounds: { tag: string }[]; routing: { rules: { inboundTag: string[]; outboundTag: string }[] } };
    expect(cfg.log).toEqual({ loglevel: 'none' });
    expect(cfg.inbounds).toEqual([{ tag: 'orbit-probe-in', listen: '127.0.0.1', port: 41234, protocol: 'socks', settings: { auth: 'noauth', udp: false } }]);
    expect(cfg.outbounds.map((o) => o.tag)).toEqual(['proxy', 'direct']);
    expect(cfg.routing.rules).toEqual([{ type: 'field', inboundTag: ['orbit-probe-in'], outboundTag: 'proxy' }]);
    expect(cfg).not.toHaveProperty('dns');
  });
  it('outbound без тега получает тег', () => {
    const [entry] = selectEntries(sub(ssServers('a.example.com', 1)), 'a.example.com');
    const cfg = xrayConfig(entry, 1) as { outbounds: { tag: string }[]; routing: { rules: { outboundTag: string }[] } };
    expect(cfg.outbounds[0].tag).toBe('orbit-probe-out');
    expect(cfg.routing.rules[0].outboundTag).toBe('orbit-probe-out');
  });
});

/** Петля IPv6 бывает выключена или закрыта (Windows с файрволом): проверяется соединением. */
const hasV6 = await new Promise<boolean>((done) => {
  const s = createServer().once('error', () => done(false)).listen(0, '::1', () => {
    const c = connect((s.address() as { port: number }).port, '::1', () => { c.destroy(); s.close(); done(true); }).once('error', () => { s.close(); done(false); });
  });
});

describe('normalizeIp', () => {
  it.each([['[2001:DB8:0:0:0:0:0:1]', '2001:db8::1'], ['2001:db8::0001', '2001:db8::1'], ['::ffff:203.0.113.5', '203.0.113.5'], [' 203.0.113.5\n', '203.0.113.5'], ['host.example.com', 'host.example.com']])('%s', (a, b) => expect(normalizeIp(a)).toBe(b));
});

describe('isPrivateIPv4', () => {
  it.each(['10.0.0.1', '192.168.56.10', '172.16.0.1', '172.31.255.1', '127.0.0.1', '100.64.0.1'])('частный %s', (a) => expect(isPrivateIPv4(a)).toBe(true));
  it.each(['203.0.113.5', '172.32.0.1', '8.8.8.8', 'example.com', '::1'])('не частный %s', (a) => expect(isPrivateIPv4(a)).toBe(false));
});

describe('C1', () => {
  const t = (port: number, protocol: 'vless' | 'hysteria2' = 'vless'): Target => ({ link: 'l', from: 'n1', protocol, entry_address: 'x', bridge_host: '127.0.0.1', bridge_port: port });
  it('TCP до bridge-порта: ok с задержкой', async () => {
    const r = await checkC1(t(await listenTcp()), { c1TimeoutMs: 1000 });
    expect(r.status).toBe('ok');
    expect(r.latency_ms).toBeGreaterThanOrEqual(0);
  });
  it('закрытый порт: fail', async () => expect((await checkC1(t(await freePort()), { c1TimeoutMs: 1000 })).status).toBe('fail'));
  it('hysteria2 (UDP): skipped', async () => expect((await checkC1(t(1, 'hysteria2'), { c1TimeoutMs: 1000 })).status).toBe('skipped'));
});

describe('сервис пробы', () => {
  const SECRET = 'SECRETSUBTOKEN';
  const logs: string[] = [];
  const base = async (subscription: () => { status: number; body: unknown }, expected = '127.0.0.1', ipHost = '203.0.113.10') => {
    const entryPort = await listenTcp();
    const { port: subPort } = await listenHttp((req, res) => {
      const s = subscription();
      res.writeHead(s.status, { 'content-type': 'application/json' }).end(JSON.stringify(typeof s.body === 'function' ? (s.body as (p: number) => unknown)(entryPort) : s.body));
      void req;
    });
    const ipPort = await freePort();
    process.env.FAKE_XRAY_TARGET_PORT = String(ipPort);
    const targets = [{ link: 'n1-n2', protocol: 'vless', entry_address: '127.0.0.1', subscription_url: `http://127.0.0.1:${subPort}/${SECRET}`, expected_exit_ip: expected }];
    const probe = await startProbe(
      { PROBE_MODE: 'point', PROBE_TARGETS: Buffer.from(JSON.stringify(targets)).toString('base64'), PROBE_STATUS_PORT: String(await freePort()), PROBE_IP_PORT: String(ipPort), PROBE_IP_HOST: ipHost, PROBE_XRAY: fakeXray, PROBE_C2_TIMEOUT_MS: '700', PROBE_KILL_GRACE_MS: '300', PROBE_INTERVAL_S: '3600' },
      (m) => logs.push(m),
    );
    closers.push(() => probe.close());
    await probe.runOnce();
    return { probe, entryPort, ipPort };
  };
  const c2 = (p: Awaited<ReturnType<typeof base>>) => p.probe.status()['n1-n2'].c2!;
  const goodSub = () => ({ status: 200, body: (port: number) => sub(vlessFlat('127.0.0.1', port), vlessVnext('127.0.0.1', port), vlessFlat('203.0.113.99', 1)) });

  it.skipIf(!hasV6)('адрес точки IPv6: сервис IP слушает IPv6', async () => {
    const p = await base(goodSub, '127.0.0.1', '::1');
    expect(await (await fetch(`http://[::1]:${p.ipPort}/ip`)).text()).toBe('::1\n');
  });
  it('C2 ok: выходной IP совпал, проверены оба конфига со входом', async () => {
    const p = await base(goodSub);
    expect(c2(p)).toMatchObject({ status: 'ok', message: 'vless: выходной IP 127.0.0.1; vless: выходной IP 127.0.0.1' });
    expect(c2(p).latency_ms).toBeGreaterThanOrEqual(0);
    expect(new Date(c2(p).checked_at).toString()).not.toBe('Invalid Date');
  });
  it('конфигов больше предела: в ответе, сколько проверено', async () => {
    const p = await base(() => ({ status: 200, body: (port: number) => sub(...Array.from({ length: 21 }, () => vlessFlat('127.0.0.1', port))) }));
    expect(c2(p).message).toContain('проверены 20 из 21');
  }, 20_000);
  it('GET /status и GET /ip', async () => {
    const p = await base(goodSub);
    const st = await (await fetch(`http://127.0.0.1:${p.probe.statusPort}/status`)).json();
    expect(st).toEqual({ 'n1-n2': { c2: expect.objectContaining({ status: 'ok' }) } });
    expect((await fetch(`http://127.0.0.1:${p.probe.statusPort}/nope`)).status).toBe(404);
    expect((await (await fetch(`http://127.0.0.1:${p.ipPort}/ip`)).text()).trim()).toBe('127.0.0.1');
  });
  it('другой IP: fail с обоими адресами', async () => {
    const p = await base(goodSub, '203.0.113.22');
    expect(c2(p).status).toBe('fail');
    expect(c2(p).message).toContain('выходной IP 127.0.0.1, ожидался 203.0.113.22');
  });
  it('тайм-аут и частный адрес точки: fail с готовым правилом allow для freedom', async () => {
    process.env.FAKE_XRAY_MODE = 'hang';
    const p = await base(goodSub, '127.0.0.1', '10.20.30.40');
    expect(c2(p).status).toBe('fail');
    expect(c2(p).message).toContain('тайм-аут 0.7 с');
    expect(c2(p).message).toContain('"ip":["10.20.30.40/32"]');
  });
  it('тайм-аут и публичный адрес: без подсказки про freedom', async () => {
    process.env.FAKE_XRAY_MODE = 'hang';
    const p = await base(goodSub);
    expect(c2(p).status).toBe('fail');
    expect(c2(p).message).not.toContain('freedom');
  });
  it('Xray упал при старте: fail', async () => {
    process.env.FAKE_XRAY_MODE = 'exit';
    expect(c2(await base(goodSub)).message).toContain('Xray не запустился (код 3)');
  });
  it('Xray не реагирует на SIGTERM: после ожидания убивается SIGKILL, процесс не остаётся', async () => {
    process.env.FAKE_XRAY_MODE = 'stubborn';
    const pidfile = join(tmpdir(), `orbit-fake-xray-${process.pid}-${Date.now()}`);
    process.env.FAKE_XRAY_PIDFILE = pidfile;
    const p = await base(goodSub, '127.0.0.1', '10.20.30.40');
    delete process.env.FAKE_XRAY_PIDFILE;
    expect(c2(p).status).toBe('ok');
    const pid = Number(readFileSync(pidfile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
  });
  it('узел-вход недоступен: skipped, а не fail', async () => {
    const p = await base(() => ({ status: 200, body: sub(vlessFlat('127.0.0.1', 1)) }));
    expect(c2(p).status).toBe('skipped');
    expect(c2(p).message).toContain('недоступен');
  });
  it('подписка: HTTP 403 и нет конфигов с адресом входа это fail', async () => {
    expect(c2(await base(() => ({ status: 403, body: {} }))).message).toBe('подписка недоступна: HTTP 403');
    expect(c2(await base(() => ({ status: 200, body: sub(vlessFlat('203.0.113.99', 1)) }))).message).toContain('нет конфигов с адресом ноды-входа 127.0.0.1');
  });
  it('адрес /json добавляется, если его нет в URL подписки (в тесте сервер отвечает на любой путь)', async () => {
    const seen: string[] = [];
    const { port } = await listenHttp((req, res) => { seen.push(`${req.url} ${req.headers['user-agent']}`); res.writeHead(200).end('[]'); });
    const probe = await startProbe(
      { PROBE_MODE: 'point', PROBE_TARGETS: JSON.stringify([{ link: 'a', protocol: 'vless', entry_address: 'e', subscription_url: `http://127.0.0.1:${port}/tok`, expected_exit_ip: '1.1.1.1' }]), PROBE_STATUS_PORT: String(await freePort()), PROBE_IP_PORT: String(await freePort()), PROBE_IP_HOST: '203.0.113.10', PROBE_INTERVAL_S: '3600' },
      () => {},
    );
    closers.push(() => probe.close());
    await probe.runOnce();
    expect(seen.at(-1)).toBe('/tok/json Xray-core');
    // runOnce во время первого цикла ждёт его, а не запускает второй параллельно
    expect(seen).toHaveLength(1);
  });
  it('цель со skip не проверяется: в ответе skipped с причиной', async () => {
    const targets = [{ link: 'a', from: 'n', protocol: 'vless', skip: 'проверить нечем' }];
    const probe = await startProbe({ PROBE_MODE: 'point', PROBE_TARGETS: Buffer.from(JSON.stringify(targets)).toString('base64'), PROBE_STATUS_PORT: String(await freePort()), PROBE_IP_PORT: String(await freePort()), PROBE_IP_HOST: '203.0.113.10', PROBE_INTERVAL_S: '3600' }, () => {});
    closers.push(() => probe.close());
    await probe.runOnce();
    expect(probe.status().a.c2).toMatchObject({ status: 'skipped', message: 'проверить нечем' });
  });
  it('до первого цикла статус skipped «ожидание»; ни URL подписки, ни секрет не попадают в статус и лог', async () => {
    const p = await base(() => ({ status: 403, body: {} }));
    const all = JSON.stringify(p.probe.status()) + logs.join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('127.0.0.1:');
    const { port } = await listenHttp((_q, r) => r.end('[]'));
    const fresh = await startProbe({ PROBE_MODE: 'point', PROBE_TARGETS: JSON.stringify([{ link: 'a', protocol: 'vless', entry_address: 'e', subscription_url: `http://127.0.0.1:${port}/x`, expected_exit_ip: '1.1.1.1' }]), PROBE_STATUS_PORT: String(await freePort()), PROBE_INTERVAL_S: '3600' }, () => {});
    closers.push(() => fresh.close());
    expect(fresh.status().a.c2).toMatchObject({ status: 'skipped' });
  });
  it('без адреса точки C2 это skipped с понятным сообщением, подписка не запрашивается', async () => {
    const p = await base(goodSub, '127.0.0.1', '');
    expect(c2(p)).toMatchObject({ status: 'skipped', message: expect.stringContaining('не задан адрес') });
  });
  it('режим entry: C1 только по своим связям, статус c1', async () => {
    const open = await listenTcp();
    const targets = [
      { link: 'mine', from: 'node1', protocol: 'vless', bridge_host: '127.0.0.1', bridge_port: open },
      { link: 'mine-hy', from: 'node1', protocol: 'hysteria2', bridge_host: '127.0.0.1', bridge_port: open },
      { link: 'other', from: 'node9', protocol: 'vless', bridge_host: '127.0.0.1', bridge_port: open },
    ];
    const probe = await startProbe({ PROBE_MODE: 'entry', PROBE_SERVER: 'node1', PROBE_TARGETS: JSON.stringify(targets), PROBE_STATUS_HOST: '127.0.0.1', PROBE_STATUS_PORT: String(await freePort()), PROBE_INTERVAL_S: '3600' }, () => {});
    closers.push(() => probe.close());
    await probe.runOnce();
    const st = probe.status();
    expect(Object.keys(st).sort()).toEqual(['mine', 'mine-hy']);
    expect(st.mine.c1?.status).toBe('ok');
    expect(st['mine-hy'].c1?.status).toBe('skipped');
    expect(probe.ipPort).toBeNull();
  });
  it('entry: адрес сервера не на интерфейсе (за NAT) это слушание на 0.0.0.0, а не падение', async () => {
    const probe = await startProbe({ PROBE_MODE: 'entry', PROBE_SERVER: 'n', PROBE_STATUS_HOST: '203.0.113.200', PROBE_STATUS_PORT: String(await freePort()) }, () => {});
    closers.push(() => probe.close());
    expect((await fetch(`http://127.0.0.1:${probe.statusPort}/status`)).status).toBe(200);
  });
});
