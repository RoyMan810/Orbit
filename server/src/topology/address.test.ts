import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { parseRouteAddress } from './address.ts';

describe('parseRouteAddress', () => {
  it('берёт адрес после src и отличает частный от публичного', () => {
    expect(parseRouteAddress('1.1.1.1 via 203.0.113.1 dev eth0 src 203.0.113.5 uid 0')).toEqual({ address: '203.0.113.5', public: true });
    expect(parseRouteAddress('1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.4 uid 0')).toEqual({ address: '10.0.0.4', public: false });
    expect(parseRouteAddress('2606:4700:4700::1111 from :: via fe80::1 dev eth0 src 2001:db8::5 metric 1')).toEqual({ address: '2001:db8::5', public: true });
    expect(parseRouteAddress('RTNETLINK answers: Network is unreachable')).toBeNull();
    expect(parseRouteAddress('dev eth0 src мусор')).toBeNull();
    for (const a of ['172.31.0.2', '192.168.1.2', '100.64.0.1', '169.254.1.1', 'fd00::1', 'fe80::2']) {
      expect(parseRouteAddress(`dev eth0 src ${a}`)?.public, a).toBe(false);
    }
  });
});

describe('GET /api/servers/:name/address', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let k: ReturnType<typeof fakeKomodo>;
  let cookie = '';
  const get = (name: string) => app.inject({ method: 'GET', url: `/api/servers/${name}/address`, headers: { cookie } });

  beforeEach(async () => {
    k = fakeKomodo();
    k.api.listServers.mockResolvedValue([{ id: '1', name: 'main', info: { state: 'Ok' } }, { id: '2', name: 'off', info: { state: 'NotOk' } }]);
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules') };
    app = await buildApp(config, openDb(':memory:'), komodoStub() as never, () => k.api as never);
    cookie = await loginCookie(app);
  });
  afterEach(() => app.close());

  it('без сессии 401, неизвестный сервер 404', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/servers/main/address' })).statusCode).toBe(401);
    expect((await get('nope')).statusCode).toBe(404);
    expect(k.api.executeTerminal).not.toHaveBeenCalled();
  });

  it('читает таблицу маршрутов сервера, при неудаче IPv4 пробует IPv6', async () => {
    k.api.executeTerminal.mockResolvedValue({ lines: ['RTNETLINK answers: Network is unreachable', '2606:4700:4700::1111 from :: dev eth0 src 2001:db8::5'], exitCode: 0 });
    expect((await get('main')).json()).toEqual({ address: '2001:db8::5', public: true });
    const script = Buffer.from(/echo ([A-Za-z0-9+/=]+) /.exec(k.api.executeTerminal.mock.calls[0]![1]!)![1], 'base64').toString();
    expect(script).toBe('ip route get 1.1.1.1 || ip -6 route get 2606:4700:4700::1111');
  });

  it('сервер не в сети, сбой или нет маршрута: null и причина без текста Komodo', async () => {
    const off = await get('off');
    expect(off.statusCode).toBe(200);
    expect(off.json()).toMatchObject({ address: null, public: false, reason: expect.stringContaining('не в сети') });
    k.api.executeTerminal.mockRejectedValueOnce(new Error('komodo secret 500'));
    k.api.executeTerminal.mockResolvedValueOnce({ lines: ['RTNETLINK answers: Network is unreachable'], exitCode: 2 });
    for (let i = 0; i < 2; i++) {
      const r = await get('main');
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ address: null, reason: expect.any(String) });
      expect(r.body).not.toMatch(/komodo|RTNETLINK|500/i);
    }
  });
});
