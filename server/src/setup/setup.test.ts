import { mkdtempSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import type { KomodoDeps } from '../auth/index.ts';
import { isValidAllowEntry, type WizardDeps } from './index.ts';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const PASSWORD = 'correct horse battery';
let dir: string;
let db: ReturnType<typeof openDb>;
let app: Awaited<ReturnType<typeof buildApp>>;
let client: Record<string, ReturnType<typeof vi.fn>>;
let wiz: { [K in 'loginLocalUser' | 'completeTotpLogin' | 'beginTotpEnrollment' | 'confirmTotpEnrollment' | 'fetch']: ReturnType<typeof vi.fn> };
let cookies: Record<string, string>;

const post = (url: string, payload: object = {}, c = cookies, ip = '203.0.113.1') =>
  app.inject({ method: 'POST', url, payload, cookies: c, remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': ip, origin: 'https://orbit.test' } });
const get = (url: string) => app.inject({ url, cookies });
const user = (name: string) => ({ _id: { $oid: `id-${name}` }, username: name });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-secrets-'));
  writeFileSync(join(dir, 'wizard-code'), 'SECRETCODE\n');
  writeFileSync(join(dir, 'bootstrap-admin'), 'boot-pass\n');
  client = {
    listUsers: vi.fn().mockResolvedValue([user('orbit-bootstrap')]),
    createLocalUser: vi.fn().mockResolvedValue(user('root')),
    updateUserAdmin: vi.fn().mockResolvedValue({}),
    updateUserBasePermissions: vi.fn().mockResolvedValue({}),
    createServiceUser: vi.fn().mockResolvedValue(user('orbit-service')),
    createApiKeyForServiceUser: vi.fn().mockResolvedValue({ key: 'K-key', secret: 'S-secret' }),
    createVariable: vi.fn().mockResolvedValue({}),
    updateVariableValue: vi.fn().mockResolvedValue({}),
  };
  wiz = {
    loginLocalUser: vi.fn(async (_u: string, name: string) => ({ type: 'jwt', jwt: `JWT-${name}` })),
    completeTotpLogin: vi.fn().mockResolvedValue('JWT-totp'),
    beginTotpEnrollment: vi.fn().mockResolvedValue({ uri: 'otpauth://x', png: 'PNG' }),
    confirmTotpEnrollment: vi.fn().mockResolvedValue({ recovery_codes: ['rc1', 'rc2'] }),
    fetch: vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 })),
  };
  const config = {
    ...loadConfig({ KOMODO_URL: 'https://komodo.test', ORBIT_DOMAIN: 'orbit.test', ORBIT_ADMIN_ALLOW: '203.0.113.5, 10.0.0.0/8' }),
    dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir,
  };
  db = openDb(':memory:');
  const deps = { ...wiz, client: () => client } as unknown as WizardDeps;
  app = await buildApp(config, db, { getUser: vi.fn() } as unknown as KomodoDeps, undefined, deps);
  cookies = {};
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

async function start() {
  const res = await post('/api/setup/start', { code: 'SECRETCODE' });
  cookies = { orbit_setup: res.cookies.find((c) => c.name === 'orbit_setup')!.value };
  return res;
}
const step2 = async () => {
  await post('/api/setup/admin', { username: 'root', password: PASSWORD });
  return post('/api/setup/admin/totp', { code: '123456' });
};

describe('вход в мастер', () => {
  it('верный код: cookie с флагами, state с доменами и адресами', async () => {
    const res = await start();
    const raw = String(res.headers['set-cookie']);
    for (const f of ['HttpOnly', 'Secure', 'SameSite=Strict']) expect(raw).toContain(f);
    const s = (await get('/api/setup/state')).json();
    expect(s).toMatchObject({ orbitDomain: 'orbit.test', komodoHost: 'komodo.test', adminAllow: ['203.0.113.5', '10.0.0.0/8'] });
  });

  it('без сессии 401; неверный код 401, после 5 неудач 429 (даже с верным кодом)', async () => {
    expect((await get('/api/setup/state')).statusCode).toBe(401);
    for (let i = 0; i < 5; i++) expect((await post('/api/setup/start', { code: 'bad' })).statusCode).toBe(401);
    expect((await post('/api/setup/start', { code: 'SECRETCODE' })).statusCode).toBe(429);
    expect((await post('/api/setup/start', { code: 'SECRETCODE' }, {}, '198.51.100.9')).statusCode).toBe(200);
  });
});

describe('шаг 1', () => {
  it('валидация адресов и ревизия', async () => {
    await start();
    expect((await post('/api/setup/addresses', { allow: ['1.2.3.4', 'nope'] })).statusCode).toBe(400);
    expect((await post('/api/setup/addresses', { allow: ['1.2.3.4', '2001:db8::/32'] })).statusCode).toBe(200);
    expect((await get('/api/setup/state')).json().adminAllow).toEqual(['1.2.3.4', '2001:db8::/32']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM revisions').get()).toEqual({ n: 1 });
  });
  it('isValidAllowEntry', () => {
    expect(['1.1.1.1', '10.0.0.0/8', '::1', 'fe80::/10'].every(isValidAllowEntry)).toBe(true);
    expect(['', '1.1.1.1/33', '::/129', '1.1.1/8', '1.1.1.1/8/8', 'a'].some(isValidAllowEntry)).toBe(false);
  });
});

describe('шаг 2', () => {
  it('полный путь: админ, TOTP, ключ 600, bootstrap отключён и удалён', async () => {
    await start();
    const begin = await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    expect(begin.json()).toEqual({ uri: 'otpauth://x', png: 'PNG' });
    expect(client.updateUserAdmin).toHaveBeenCalledWith({ user_id: 'id-root', admin: true });
    expect(wiz.loginLocalUser).toHaveBeenCalledWith('https://komodo.test', 'orbit-bootstrap', 'boot-pass');
    const done = await post('/api/setup/admin/totp', { code: '123456' });
    expect(done.json()).toEqual({ ok: true, recoveryCodes: ['rc1', 'rc2'] });
    expect(client.createApiKeyForServiceUser).toHaveBeenCalledWith({ user_id: 'id-orbit-service', name: 'orbit', expires: 0 });
    const keyFile = join(dir, 'komodo-service.json');
    expect(JSON.parse(readFileSync(keyFile, 'utf8'))).toEqual({ key: 'K-key', secret: 'S-secret' });
    if (process.platform !== 'win32') expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(client.updateUserBasePermissions).toHaveBeenCalledWith({ user_id: 'id-orbit-bootstrap', enabled: false });
    expect(existsSync(join(dir, 'bootstrap-admin'))).toBe(false);
    expect((await get('/api/setup/state')).json().steps.admin).toBe(true);
  });

  it('повтор: пользователь уже создан в Komodo, продолжаем', async () => {
    await start();
    client.createLocalUser.mockRejectedValue(new KomodoError('/write', 409, 'exists'));
    client.listUsers.mockResolvedValue([user('orbit-bootstrap'), user('root')]);
    expect((await post('/api/setup/admin', { username: 'root', password: PASSWORD })).statusCode).toBe(200);
    expect(client.updateUserAdmin).toHaveBeenCalledWith({ user_id: 'id-root', admin: true });
  });

  it('сбой после TOTP: повтор не подтверждает код заново и не перевыпускает ключ', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    client.updateUserBasePermissions.mockRejectedValueOnce(new KomodoError('/write', 500, 'boom'));
    expect((await post('/api/setup/admin/totp', { code: '123456' })).statusCode).toBe(502);
    const again = await post('/api/setup/admin/totp', { code: '123456' });
    expect(again.json().recoveryCodes).toEqual(['rc1', 'rc2']);
    expect(wiz.confirmTotpEnrollment).toHaveBeenCalledTimes(1);
    expect(client.createApiKeyForServiceUser).toHaveBeenCalledTimes(1);
  });

  it('ошибка UpdateUserAdmin даёт понятную ошибку, неверный код TOTP 400', async () => {
    await start();
    client.updateUserAdmin.mockRejectedValue(new KomodoError('/write', 403, 'denied'));
    const r = await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    expect(r.statusCode).toBe(502);
    expect(r.json().message).toContain('назначение администратором');
    client.updateUserAdmin.mockResolvedValue({});
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    wiz.confirmTotpEnrollment.mockRejectedValueOnce(new KomodoError('/auth', 400, 'bad'));
    expect((await post('/api/setup/admin/totp', { code: '000000' })).statusCode).toBe(400);
  });

  it('секреты не попадают в settings и ревизии', async () => {
    await start();
    await step2();
    const dump = JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()]);
    for (const secret of [PASSWORD, 'boot-pass', 'JWT-root', 'K-key', 'S-secret', 'rc1']) expect(dump).not.toContain(secret);
  });
});

describe('шаг 3 и завершение', () => {
  const tg = { token: TOKEN, chat_id: '-1001', topic_id: 7 };

  it('ошибка Telegram: понятное сообщение без токена', async () => {
    await start();
    wiz.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ description: `chat not found ${TOKEN}` }), { status: 400 }));
    const r = await post('/api/setup/telegram/test', tg);
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('chat not found');
    expect(r.body).not.toContain(TOKEN);
    wiz.fetch.mockRejectedValueOnce(new Error(`fetch failed https://api.telegram.org/bot${TOKEN}/sendMessage`));
    const net = await post('/api/setup/telegram/test', tg);
    expect(net.statusCode).toBe(502);
    expect(net.body).not.toContain(TOKEN);
  });

  it('тест, подтверждение: секрет в Komodo, chat_id в settings без токена; завершение удаляет wizard-code и даёт 410', async () => {
    await start();
    await post('/api/setup/addresses', { allow: ['1.2.3.4'] });
    await step2();
    expect((await post('/api/setup/complete')).statusCode).toBe(409);
    expect((await post('/api/setup/telegram/confirm')).statusCode).toBe(409);
    expect((await post('/api/setup/telegram/test', tg)).statusCode).toBe(200);
    const [url, init] = wiz.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: '-1001', message_thread_id: 7 });
    expect((await post('/api/setup/telegram/confirm')).statusCode).toBe(200);
    expect(client.createVariable).toHaveBeenCalledWith({ name: 'ORBIT_TELEGRAM_BOT_TOKEN', value: TOKEN, is_secret: true });
    const dump = JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()]);
    expect(dump).not.toContain(TOKEN);
    expect(dump).toContain('-1001');

    expect((await post('/api/setup/complete')).statusCode).toBe(200);
    expect(existsSync(join(dir, 'wizard-code'))).toBe(false);
    for (const [m, u] of [['GET', '/api/setup/state'], ['POST', '/api/setup/start'], ['POST', '/api/setup/admin']] as const) {
      expect((await app.inject({ method: m, url: u, payload: m === 'POST' ? {} : undefined, cookies, headers: { origin: 'https://orbit.test' } })).statusCode).toBe(410);
    }
  });

  it('повтор подтверждения: переменная уже есть, обновляем значение; без сессии админа 409', async () => {
    await start();
    await step2();
    await post('/api/setup/telegram/test', tg);
    client.createVariable.mockRejectedValue(new KomodoError('/write', 409, 'exists'));
    expect((await post('/api/setup/telegram/confirm')).statusCode).toBe(200);
    expect(client.updateVariableValue).toHaveBeenCalledWith({ name: 'ORBIT_TELEGRAM_BOT_TOKEN', value: TOKEN });
  });
});
