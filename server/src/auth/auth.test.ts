import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { KomodoError } from '../komodo/client.ts';
import { ADMIN, komodoStub, loginCookie } from '../../test/auth.ts';
import type { KomodoDeps } from './index.ts';

const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:', consoleDir: process.cwd() };
const body = { username: 'admin', password: 'pw' };

let komodo: ReturnType<typeof komodoStub>;
let app: Awaited<ReturnType<typeof buildApp>>;

const cookieOf = (res: { cookies: { name: string; value: string }[] }, name: string) =>
  res.cookies.find((c) => c.name === name)?.value;
const session = async () => ({ orbit_session: (await loginCookie(app)).slice('orbit_session='.length) });
const post = (url: string, payload: object, cookies: Record<string, string> = {}, ip = '203.0.113.1') =>
  app.inject({ method: 'POST', url, payload, cookies, remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': ip } });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  komodo = komodoStub();
  app = await buildApp(config, undefined, komodo as unknown as KomodoDeps);
});
afterEach(async () => {
  await app.close();
  vi.useRealTimers();
});

describe('вход', () => {
  it('без TOTP: 403 totp_required, сессии нет, JWT не используется, лимит не тратится', async () => {
    komodo.loginLocalUser.mockResolvedValue({ type: 'jwt', jwt: 'JWT' });
    for (let i = 0; i < 7; i++) {
      const res = await post('/api/auth/login', body);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'totp_required', message: expect.stringContaining('TOTP') });
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(komodo.getUser).not.toHaveBeenCalled();
  });

  it('passkey вместо TOTP: 403 с причиной, лимит не тратится', async () => {
    komodo.loginLocalUser.mockResolvedValue({ type: 'passkey' });
    for (let i = 0; i < 7; i++) {
      const res = await post('/api/auth/login', body);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'passkey_unsupported', message: expect.stringContaining('TOTP') });
    }
  });

  it.each([
    ['не администратор', { admin: false }],
    ['без поля admin', { admin: undefined }],
    ['отключённый', { enabled: false }],
  ])('%s: 403 not_admin без сессии', async (_name, patch) => {
    komodo.getUser.mockResolvedValue({ ...ADMIN, ...patch });
    const first = await post('/api/auth/login', body);
    const res = await post('/api/auth/totp', { code: '123456' }, { orbit_login: cookieOf(first, 'orbit_login')! });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'not_admin', message: expect.stringContaining('администратор') });
    expect(cookieOf(res, 'orbit_session')).toBeUndefined();
  });

  it.each([
    ['null', () => komodo.getUser.mockResolvedValue(null)],
    ['бросил', () => komodo.getUser.mockRejectedValue(new KomodoError('/user', 401, 'x'))],
  ])('getUser при входе %s: 502 без сессии, попытки не тратятся', async (_name, broken) => {
    broken();
    for (let i = 0; i < 7; i++) {
      const first = await post('/api/auth/login', body);
      const res = await post('/api/auth/totp', { code: '123456' }, { orbit_login: cookieOf(first, 'orbit_login')! });
      expect(res.statusCode).toBe(502);
      expect(res.json().error).toBe('komodo_unavailable');
      expect(cookieOf(res, 'orbit_session')).toBeUndefined();
    }
  });

  it('сессия: cookie с флагами, /me, защищённый маршрут, выход', async () => {
    const first = await post('/api/auth/login', body);
    const res = await post('/api/auth/totp', { code: '123456' }, { orbit_login: cookieOf(first, 'orbit_login')! });
    const raw = String(res.headers['set-cookie']);
    expect(raw).toMatch(/orbit_session=[0-9a-f]{64}/);
    for (const f of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) expect(raw).toContain(f);
    const cookies = { orbit_session: cookieOf(res, 'orbit_session')! };
    expect((await app.inject({ url: '/api/auth/me', cookies })).json()).toEqual({ username: 'admin', address: null });
    // адрес клиента за nginx; петлевой и частный не отдаются: разрешить SSH только с них значит запереть себя
    for (const [ip, address] of [['198.51.100.7', '198.51.100.7'], ['::ffff:198.51.100.7', '198.51.100.7'], ['2001:db8::1', '2001:db8::1'], ['10.0.0.5', null], ['192.168.1.2', null], ['::ffff:127.0.0.1', null]] as const) {
      expect((await app.inject({ url: '/api/auth/me', cookies, headers: { 'x-forwarded-for': ip } })).json()).toEqual({ username: 'admin', address });
    }
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(200);
    await post('/api/auth/logout', {}, cookies);
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(401);
  });

  it('Komodo недоступен: 502, сессия цела', async () => {
    const cookies = await session();
    vi.advanceTimersByTime(31_000);
    komodo.getUser.mockRejectedValue(new TypeError('fetch failed'));
    for (const url of ['/api/journal', '/api/auth/me']) {
      const res = await app.inject({ url, cookies });
      expect(res.statusCode, url).toBe(502);
      expect(res.json()).toMatchObject({ error: 'komodo_unavailable' });
    }
    komodo.getUser.mockResolvedValue(ADMIN);
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(200);
  });

  it.each([{ admin: false }, { enabled: false }])('права сняты (%o): сессия завершается', async (patch) => {
    const cookies = await session();
    vi.advanceTimersByTime(31_000);
    komodo.getUser.mockResolvedValue({ ...ADMIN, ...patch });
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(401);
    komodo.getUser.mockResolvedValue(ADMIN);
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(401);
  });

  it('с TOTP: второй шаг даёт сессию', async () => {
    komodo.loginLocalUser.mockResolvedValue({ type: 'totp', cookie: 'KID' });
    const res = await post('/api/auth/login', body);
    expect(res.json()).toEqual({ totp: true });
    expect(String(res.headers['set-cookie'])).toMatch(/orbit_login=.*HttpOnly.*Secure.*SameSite=Strict/);
    const ok = await post('/api/auth/totp', { code: '123456' }, { orbit_login: cookieOf(res, 'orbit_login')! });
    expect(ok.json()).toEqual({ ok: true });
    expect(komodo.completeTotpLogin).toHaveBeenCalledWith('https://komodo.test', 'KID', '123456', '203.0.113.1');
    expect(cookieOf(ok, 'orbit_session')).toBeTruthy();
  });

  it('неверный код: restart, повтор с тем же ожиданием невозможен', async () => {
    komodo.loginLocalUser.mockResolvedValue({ type: 'totp', cookie: 'KID' });
    komodo.completeTotpLogin.mockRejectedValue(new KomodoError('/x', 401, 'bad'));
    const cookies = { orbit_login: cookieOf(await post('/api/auth/login', body), 'orbit_login')! };
    const bad = await post('/api/auth/totp', { code: '000000' }, cookies);
    expect(bad.statusCode).toBe(401);
    expect(bad.json()).toEqual({ restart: true });
    const again = await post('/api/auth/totp', { code: '111111' }, cookies);
    expect(again.json()).toEqual({ restart: true });
    expect(komodo.completeTotpLogin).toHaveBeenCalledTimes(1);
  });

  it('ожидающий вход истекает через 180 с', async () => {
    komodo.loginLocalUser.mockResolvedValue({ type: 'totp', cookie: 'KID' });
    const cookies = { orbit_login: cookieOf(await post('/api/auth/login', body), 'orbit_login')! };
    vi.advanceTimersByTime(181_000);
    const res = await post('/api/auth/totp', { code: '123456' }, cookies);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ restart: true });
    expect(komodo.completeTotpLogin).not.toHaveBeenCalled();
  });

  it('Komodo 429 -> 429 без учёта неудачи', async () => {
    komodo.loginLocalUser.mockRejectedValue(new KomodoError('/x', 429, ''));
    const res = await post('/api/auth/login', body);
    expect(res.statusCode).toBe(429);
    expect(res.json().message).toBe('Komodo временно ограничил вход');
  });
});

describe('лимит неудач', () => {
  beforeEach(() => {
    komodo.loginLocalUser.mockRejectedValue(new KomodoError('/x', 401, 'bad'));
  });

  it('по IP: 6-я попытка с другим именем -> 429 до Komodo', async () => {
    for (let i = 0; i < 5; i++) expect((await post('/api/auth/login', { ...body, username: `u${i}` })).statusCode).toBe(401);
    const res = await post('/api/auth/login', { ...body, username: 'u9' });
    expect(res.statusCode).toBe(429);
    expect(res.json().retryAfter).toBeGreaterThan(0);
    expect(komodo.loginLocalUser).toHaveBeenCalledTimes(5);
    // другой IP не затронут
    expect((await post('/api/auth/login', body, {}, '198.51.100.5')).statusCode).toBe(401);
  });

  it('по имени: с разных IP; блок снимается через 15 мин', async () => {
    for (let i = 0; i < 5; i++) await post('/api/auth/login', body, {}, `198.51.100.${i}`);
    expect((await post('/api/auth/login', body, {}, '198.51.100.99')).statusCode).toBe(429);
    expect(komodo.loginLocalUser).toHaveBeenCalledTimes(5);
    vi.advanceTimersByTime(15 * 60_000 + 1000);
    expect((await post('/api/auth/login', body, {}, '198.51.100.99')).statusCode).toBe(401);
  });
});

describe('защита /api/*', () => {
  it('без сессии 401, health открыт', async () => {
    expect((await app.inject('/api/journal')).statusCode).toBe(401);
    expect((await app.inject('/api/health')).statusCode).toBe(200);
  });

  it('getUser null: 401, сессия удалена; в пределах 30 с Komodo не опрашивается', async () => {
    const cookies = await session();
    komodo.getUser.mockClear(); // вызов при самом входе
    await app.inject({ url: '/api/journal', cookies });
    expect(komodo.getUser).not.toHaveBeenCalled();
    vi.advanceTimersByTime(31_000);
    komodo.getUser.mockResolvedValue(null);
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(401);
    komodo.getUser.mockResolvedValue(ADMIN);
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(401);
  });

  it('Komodo перезапускается (getUser бросает): запрос не проходит, но сессия остаётся', async () => {
    const cookies = await session();
    vi.advanceTimersByTime(31_000);
    komodo.getUser.mockRejectedValueOnce(new KomodoError('/user', 502, 'Bad Gateway'));
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).not.toBe(200);
    komodo.getUser.mockResolvedValue(ADMIN);
    expect((await app.inject({ url: '/api/journal', cookies })).statusCode).toBe(200);
  });
});

describe('лимит и ошибки Komodo', () => {
  it('параллельные запросы: к Komodo уходит не больше 5', async () => {
    komodo.loginLocalUser.mockRejectedValue(new KomodoError('/x', 401, 'bad'));
    const res = await Promise.all(Array.from({ length: 12 }, () => post('/api/auth/login', body)));
    expect(komodo.loginLocalUser).toHaveBeenCalledTimes(5);
    expect(res.filter((r) => r.statusCode === 429)).toHaveLength(7);
  });

  it.each([403, 500])('Komodo %i -> 502 и попытка не засчитана', async (status) => {
    komodo.loginLocalUser.mockRejectedValue(new KomodoError('/x', status, ''));
    for (let i = 0; i < 7; i++) expect((await post('/api/auth/login', body)).statusCode).toBe(502);
    expect(komodo.loginLocalUser).toHaveBeenCalledTimes(7);
  });

  it('сеть недоступна -> 502; успех снимает попытку', async () => {
    komodo.loginLocalUser.mockRejectedValue(new TypeError('fetch failed'));
    expect((await post('/api/auth/login', body)).statusCode).toBe(502);
    komodo.loginLocalUser.mockResolvedValue({ type: 'totp', cookie: 'KID' });
    for (let i = 0; i < 8; i++) expect((await post('/api/auth/login', body)).statusCode).toBe(200);
  });

  it('TOTP: 5xx и сеть -> 502 без учёта в лимите', async () => {
    komodo.loginLocalUser.mockResolvedValue({ type: 'totp', cookie: 'KID' });
    komodo.completeTotpLogin.mockRejectedValue(new KomodoError('/x', 500, ''));
    for (let i = 0; i < 7; i++) {
      const c = { orbit_login: cookieOf(await post('/api/auth/login', body), 'orbit_login')! };
      expect((await post('/api/auth/totp', { code: '1' }, c)).statusCode).toBe(502);
    }
  });
});

describe('заголовки безопасности', () => {
  it.each(['/', '/api/health', '/assets/missing.js', '/api/nope', '/a/%2e%2e/b'])('%s', async (url) => {
    const res = await app.inject(url);
    expect(res.headers['content-security-policy']).toBe("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
  });
});

describe('Origin', () => {
  it('не-GET к /api/* без своего Origin -> 403', async () => {
    const strict = await buildApp({ ...config, orbitDomain: 'orbit.test' }, undefined, komodo as unknown as KomodoDeps);
    const send = (origin?: string) =>
      strict.inject({ method: 'POST', url: '/api/auth/login', payload: body, headers: origin ? { origin } : {} });
    expect((await send()).statusCode).toBe(403);
    expect((await send('https://evil.test')).statusCode).toBe(403);
    expect((await send('https://orbit.test')).statusCode).toBe(200);
    expect((await strict.inject('/api/health')).statusCode).toBe(200);
    await strict.close();
  });
});

describe('Origin: регистр домена', () => {
  it('домен из окружения с заглавными принимает строчный Origin', async () => {
    const { orbitDomain } = loadConfig({ KOMODO_URL: 'https://komodo.test', ORBIT_DOMAIN: 'Orbit.Test' });
    const strict = await buildApp({ ...config, orbitDomain }, undefined, komodo as unknown as KomodoDeps);
    const res = await strict.inject({ method: 'POST', url: '/api/auth/login', payload: body, headers: { origin: 'https://orbit.test' } });
    expect(res.statusCode).toBe(200);
    await strict.close();
  });
});

describe('cookie устройства', () => {
  const fail = () => komodo.loginLocalUser.mockRejectedValue(new KomodoError('/auth', 401, 'x'));
  const ok = () => komodo.loginLocalUser.mockResolvedValue({ type: 'totp', cookie: 'KID' });
  const device = async (username = 'admin') => {
    const first = await post('/api/auth/login', { username, password: 'pw' });
    const res = await post('/api/auth/totp', { code: '123456' }, { orbit_login: cookieOf(first, 'orbit_login')! });
    return res.cookies.find((c) => c.name === 'orbit_device')!;
  };

  it('ставится после входа с TOTP: httpOnly, secure, strict, 180 дней', async () => {
    expect(await device()).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict', maxAge: 180 * 86_400 });
  });

  it('перебор с чужих адресов не блокирует устройство; подделка и чужое имя не считаются cookie', async () => {
    const value = (await device()).value;
    const other = (await device('other')).value;
    fail();
    for (let i = 0; i < 5; i++) await post('/api/auth/login', body, {}, `198.51.100.${i}`);
    ok();
    const login = (cookie?: string) => post('/api/auth/login', body, cookie ? { orbit_device: cookie } : {}, '198.51.100.200');
    expect((await login()).statusCode).toBe(429);
    expect((await login(`${value.slice(0, -2)}${value.endsWith('AA') ? 'BB' : 'AA'}`)).statusCode).toBe(429);
    expect((await login(other)).statusCode).toBe(429);
    expect((await login(value)).statusCode).toBe(200);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 181 * 86_400_000); // срок проверяет и сервер
    fail();
    for (let i = 0; i < 5; i++) await post('/api/auth/login', body, {}, `198.51.100.${i}`);
    expect((await login(value)).statusCode).toBe(429);
    vi.mocked(Date.now).mockRestore();
  });

  it('у самого устройства тот же лимит, и он не тратит лимит IP', async () => {
    const value = (await device()).value;
    fail();
    for (let i = 0; i < 5; i++) expect((await post('/api/auth/login', body, { orbit_device: value }, `192.0.2.${i}`)).statusCode).toBe(401);
    expect((await post('/api/auth/login', body, { orbit_device: value }, '192.0.2.99')).statusCode).toBe(429);
    ok();
    expect((await post('/api/auth/login', body, {}, '192.0.2.99')).statusCode).toBe(200);
  });

  it('IPv6 считается по /64; IP клиента уходит в Komodo', async () => {
    fail();
    for (let i = 0; i < 5; i++) await post('/api/auth/login', { username: `u${i}`, password: 'x' }, {}, `2001:db8:1:2::${i + 1}`);
    expect((await post('/api/auth/login', { username: 'z', password: 'x' }, {}, '2001:db8:1:2:ffff::1')).statusCode).toBe(429);
    expect((await post('/api/auth/login', { username: 'z', password: 'x' }, {}, '2001:db8:1:3::1')).statusCode).toBe(401);
    expect(komodo.loginLocalUser).toHaveBeenLastCalledWith('https://komodo.test', 'z', 'x', '2001:db8:1:3::1');
  });
});
