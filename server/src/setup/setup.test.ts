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

const TOKEN = `123456789:${'A'.repeat(35)}`; // из частей: secretlint принимает цельную заглушку за настоящий токен
const PASSWORD = 'correct horse battery';
let dir: string;
let db: ReturnType<typeof openDb>;
let app: Awaited<ReturnType<typeof buildApp>>;
let client: Record<string, ReturnType<typeof vi.fn>>;
let wiz: { [K in 'loginLocalUser' | 'completeTotpLogin' | 'beginTotpEnrollment' | 'confirmTotpEnrollment' | 'updateUsername' | 'updatePassword' | 'fetch']: ReturnType<typeof vi.fn> };
let cookies: Record<string, string>;

const post = (url: string, payload: object = {}, c = cookies, ip = '203.0.113.1') =>
  app.inject({ method: 'POST', url, payload, cookies: c, remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': ip, origin: 'https://orbit.test' } });
const getSettingRow = (key: string) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
const setSettingDone = () => db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('setup.completed', 'true', 'now')").run();
const get = (url: string) => app.inject({ url, cookies });
const user = (name: string) => ({ _id: { $oid: `id-${name}` }, username: name });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-secrets-'));
  writeFileSync(join(dir, 'wizard-code'), 'SECRETCODE\n');
  writeFileSync(join(dir, 'bootstrap-admin'), 'boot-pass\n');
  client = {
    listUsers: vi.fn().mockResolvedValue([user('orbit-bootstrap')]),
    listUserGroups: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{ _id: { $oid: 'g1' }, name: 'orbit-service', users: [] }]),
    createUserGroup: vi.fn().mockResolvedValue({}),
    addUserToUserGroup: vi.fn().mockResolvedValue({}),
    updatePermissionOnResourceType: vi.fn().mockResolvedValue({}),
    createServiceUser: vi.fn().mockResolvedValue(user('orbit-service')),
    createApiKeyForServiceUser: vi.fn().mockResolvedValue({ key: 'K-key', secret: 'S-secret' }),
    createVariable: vi.fn().mockResolvedValue({}),
    getVariable: vi.fn().mockResolvedValue({ name: 'ORBIT_TELEGRAM_BOT_TOKEN', is_secret: true }),
    updateVariableValue: vi.fn().mockResolvedValue({}),
  };
  wiz = {
    loginLocalUser: vi.fn(async (_u: string, name: string) => ({ type: 'jwt', jwt: `JWT-${name}` })),
    completeTotpLogin: vi.fn().mockResolvedValue('JWT-totp'),
    beginTotpEnrollment: vi.fn().mockResolvedValue({ uri: 'otpauth://x', png: 'PNG', cookie: 'enroll' }),
    confirmTotpEnrollment: vi.fn().mockResolvedValue({ recovery_codes: ['rc1', 'rc2'] }),
    updateUsername: vi.fn().mockResolvedValue(undefined),
    updatePassword: vi.fn().mockResolvedValue(undefined),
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
  it('полный путь: bootstrap становится админом, TOTP, ключ 600, файл bootstrap удалён', async () => {
    await start();
    const begin = await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    expect(begin.json()).toEqual({ uri: 'otpauth://x', png: 'PNG' });
    expect(wiz.loginLocalUser).toHaveBeenCalledWith('https://komodo.test', 'orbit-bootstrap', 'boot-pass');
    expect(wiz.updateUsername).toHaveBeenCalledWith('https://komodo.test', 'JWT-orbit-bootstrap', 'root');
    expect(wiz.updatePassword).toHaveBeenCalledWith('https://komodo.test', 'JWT-orbit-bootstrap', PASSWORD);
    const done = await post('/api/setup/admin/totp', { code: '123456' });
    expect(done.json()).toEqual({ ok: true, recoveryCodes: ['rc1', 'rc2'] });
    expect(client.createApiKeyForServiceUser).toHaveBeenCalledWith({ user_id: 'id-orbit-service', name: 'orbit', expires: 0 });
    const keyFile = join(dir, 'komodo-service.json');
    expect(JSON.parse(readFileSync(keyFile, 'utf8'))).toEqual({ key: 'K-key', secret: 'S-secret' });
    if (process.platform !== 'win32') expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, 'bootstrap-admin'))).toBe(false);
    expect((await get('/api/setup/state')).json().steps.admin).toBe(true);
  });

  it('повтор: имя уже сменено при временном пароле — меняется только пароль; сменены оба — ничего', async () => {
    await start();
    const accounts: Record<string, string> = { root: 'boot-pass' };
    wiz.loginLocalUser.mockImplementation(async (_u: string, name: string, pass: string) => {
      if (accounts[name] !== pass) throw new KomodoError('/auth', 401, 'bad');
      return { type: 'jwt', jwt: `JWT-${name}` };
    });
    wiz.updatePassword.mockImplementation(async () => { accounts.root = PASSWORD; });
    expect((await post('/api/setup/admin', { username: 'root', password: PASSWORD })).statusCode).toBe(200);
    expect(wiz.updateUsername).not.toHaveBeenCalled();
    expect(wiz.updatePassword).toHaveBeenCalledWith('https://komodo.test', 'JWT-root', PASSWORD);
    wiz.updatePassword.mockClear();
    wiz.loginLocalUser.mockClear();
    expect((await post('/api/setup/admin', { username: 'root', password: PASSWORD })).statusCode).toBe(200);
    expect(wiz.updatePassword).not.toHaveBeenCalled();
    // обычный повтор: на учётную запись администратора нет неудачных входов (счётчик блокировки Komodo)
    expect(wiz.loginLocalUser.mock.calls.filter((c) => c[1] === 'root').map((c) => c[2])).toEqual([PASSWORD]);
  });

  it('сбой после TOTP: повтор не подтверждает код заново и не перевыпускает ключ', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    client.listUsers.mockRejectedValueOnce(new KomodoError('/read', 500, 'boom'));
    expect((await post('/api/setup/admin/totp', { code: '123456' })).statusCode).toBe(502);
    const again = await post('/api/setup/admin/totp', { code: '123456' });
    expect(again.json().recoveryCodes).toEqual(['rc1', 'rc2']);
    expect(wiz.confirmTotpEnrollment).toHaveBeenCalledTimes(1);
    // cookie подключения из BeginTotpEnrollment передаётся в подтверждение (без неё Komodo отвечает 401, стенд)
    expect(wiz.confirmTotpEnrollment.mock.calls[0][2]).toBe('enroll');
    expect(client.createApiKeyForServiceUser).toHaveBeenCalledTimes(1);
  });

  it('ошибка смены имени даёт понятную ошибку, неверный код TOTP 400', async () => {
    await start();
    wiz.updateUsername.mockRejectedValueOnce(new KomodoError('/auth', 409, 'taken'));
    const r = await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    expect(r.statusCode).toBe(502);
    expect(r.json().message).toContain('смена имени');
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    wiz.confirmTotpEnrollment.mockRejectedValueOnce(new KomodoError('/auth', 400, 'bad'));
    wiz.beginTotpEnrollment.mockResolvedValueOnce({ uri: 'otpauth://new', png: 'PNG2', cookie: 'enroll2' });
    const bad = await post('/api/setup/admin/totp', { code: '000000' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'totp_rejected', uri: 'otpauth://new', png: 'PNG2' });
    // Komodo сбросил прежнее подключение: следующий код идёт с новым
    expect((await post('/api/setup/admin/totp', { code: '123456' })).statusCode).toBe(200);
    expect(wiz.confirmTotpEnrollment.mock.calls.at(-1)![2]).toBe('enroll2');
  });

  it('неверное поле запроса: сообщение по-русски', async () => {
    await start();
    expect((await post('/api/setup/admin', { username: 'root', password: '123' })).json().message).toBe('Неверный запрос, поле password: нужно символов не меньше 12');
  });

  it('секреты не попадают в settings и ревизии', async () => {
    await start();
    await step2();
    const dump = JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()]);
    for (const secret of [PASSWORD, 'boot-pass', 'JWT-root', 'K-key', 'S-secret', 'rc1']) expect(dump).not.toContain(secret);
  });
});

describe('шаг 2: сбои и повторы', () => {
  it('закодированный путь не обходит проверки: 401 без сессии, 410 после завершения', async () => {
    expect((await post('/api/%73etup/addresses', { allow: ['1.2.3.4'] }, {})).statusCode).toBe(401);
    await start();
    setSettingDone();
    const r = await post('/api/%73etup/addresses', { allow: ['1.2.3.4'] });
    expect(r.statusCode).toBe(410);
    expect(getSettingRow('setup.step1')).toBeUndefined();
    const anon = await post('/api/%73etup/state', {}, {});
    expect([401, 404, 410]).toContain(anon.statusCode);
  });

  it('relogin после рестарта: имя из pending, TOTP-вход ставит totpDone, /admin/totp не подтверждает повторно', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    const saved = db.prepare('SELECT key, value, updated_at FROM settings').all() as { key: string; value: string; updated_at: string }[];
    await app.close();
    // новый процесс на той же БД и каталоге secrets; bootstrap уже удалён
    rmSync(join(dir, 'bootstrap-admin'));
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', ORBIT_DOMAIN: 'orbit.test' }), dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir };
    const deps = { ...wiz, client: () => client } as unknown as WizardDeps;
    const reopened = openDb(':memory:');
    for (const r of saved) {
      reopened.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(r.key, r.value, r.updated_at);
    }
    app = await buildApp(config, reopened, { getUser: vi.fn() } as unknown as KomodoDeps, undefined, deps);
    await start();
    wiz.loginLocalUser.mockResolvedValueOnce({ type: 'totp', cookie: 'c' } as never);
    expect((await post('/api/setup/relogin', { username: 'root', password: PASSWORD })).json()).toEqual({ totp: true });
    expect((await post('/api/setup/relogin', { username: 'root', password: PASSWORD, code: '123456' })).json()).toEqual({ ok: true });
    const done = await post('/api/setup/admin/totp', { code: '123456' });
    expect(done.statusCode).toBe(200);
    expect(wiz.confirmTotpEnrollment).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(join(dir, 'komodo-service.json'), 'utf8')).key).toBe('K-key');
    expect((await get('/api/setup/state')).json().steps.admin).toBe(true);
  });

  it('повтор /admin после подтверждённого TOTP: для того же имени relogin, для другого totp_already_enabled', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    // как в Komodo после переименования: bootstrap и временный пароль не входят, вход root требует TOTP
    wiz.loginLocalUser.mockImplementation(async (_u: string, _n: string, pass: string) => {
      if (pass !== PASSWORD) throw new KomodoError('/auth', 401, 'bad');
      return { type: 'totp', cookie: 'c' };
    });
    expect((await post('/api/setup/admin', { username: 'root', password: PASSWORD })).json().error).toBe('admin_session_lost');
    expect((await post('/api/setup/admin', { username: 'other', password: PASSWORD })).json().error).toBe('totp_already_enabled');
    expect(wiz.updateUsername).toHaveBeenCalledTimes(1);
  });

  it('TOTP подтверждают позже 180 с: no_admin_step, а не бесконечное «код не принят»', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 200_000);
    const r = await post('/api/setup/admin/totp', { code: '123456' });
    vi.restoreAllMocks();
    expect(r.json().error).toBe('no_admin_step');
    expect(wiz.confirmTotpEnrollment).not.toHaveBeenCalled();
  });

  it('повторные отказы Komodo на /admin ограничены; подсказка с именем прошлой попытки', async () => {
    await start();
    wiz.updatePassword.mockRejectedValueOnce(new Error('timeout'));
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    wiz.loginLocalUser.mockRejectedValue(new KomodoError('/auth', 401, 'bad'));
    const r = await post('/api/setup/admin', { username: 'other', password: PASSWORD });
    expect(r.json().message).toContain('root');
    for (let i = 0; i < 4; i++) await post('/api/setup/admin', { username: 'other', password: PASSWORD });
    expect((await post('/api/setup/admin', { username: 'other', password: PASSWORD })).statusCode).toBe(429);
  });

  it('relogin с чужим именем отвергается; лимит попыток по IP', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    for (let i = 0; i < 5; i++) expect((await post('/api/setup/relogin', { username: 'evil', password: 'x' })).statusCode).toBe(401);
    expect((await post('/api/setup/relogin', { username: 'root', password: PASSWORD })).statusCode).toBe(429);
  });

  it('сетевая ошибка при подтверждении TOTP: «исход неизвестен», не «код не принят»', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    wiz.confirmTotpEnrollment.mockRejectedValueOnce(new Error('timeout'));
    const r = await post('/api/setup/admin/totp', { code: '123456' });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe('outcome_unknown');
  });

  it('ни временная учётная запись, ни новое имя не входят: 401 без изменений в Komodo', async () => {
    await start();
    wiz.loginLocalUser.mockRejectedValue(new KomodoError('/auth', 401, 'bad'));
    const r = await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    expect(r.statusCode).toBe(401);
    expect(r.json().error).toBe('komodo_denied');
    expect(wiz.updateUsername).not.toHaveBeenCalled();
    expect(wiz.updatePassword).not.toHaveBeenCalled();
  });

  it('ключ: битый файл перевыпускается; пользователь есть, файла нет -> уникальное имя; temp-файла не остаётся', async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    writeFileSync(join(dir, 'komodo-service.json'), '{"key":"half');
    client.listUsers.mockResolvedValue([user('orbit-bootstrap'), user('orbit-service')]);
    expect((await post('/api/setup/admin/totp', { code: '123456' })).statusCode).toBe(200);
    expect(client.createServiceUser).not.toHaveBeenCalled();
    expect(client.createApiKeyForServiceUser.mock.calls[0][0].name).toMatch(/^orbit-[0-9a-f]{8}$/);
    expect(JSON.parse(readFileSync(join(dir, 'komodo-service.json'), 'utf8'))).toEqual({ key: 'K-key', secret: 'S-secret' });
    expect(existsSync(join(dir, 'komodo-service.json.tmp'))).toBe(false);
  });
});

describe('права служебного пользователя (ТЗ 17)', () => {
  const finish = async () => {
    await start();
    await post('/api/setup/admin', { username: 'root', password: PASSWORD });
    return post('/api/setup/admin/totp', { code: '123456' });
  };

  it('группа orbit-service: создана, пользователь добавлен, права на тип Server (Read+Terminal) и Stack (Write, CR-29)', async () => {
    expect((await finish()).statusCode).toBe(200);
    expect(client.createUserGroup).toHaveBeenCalledWith('orbit-service');
    expect(client.updatePermissionOnResourceType.mock.calls.every((c) => c[0].group === 'g1')).toBe(true); // _id, а не имя
    expect(client.addUserToUserGroup).toHaveBeenCalledWith({ user_group: 'orbit-service', user: 'orbit-service' });
    expect(client.updatePermissionOnResourceType.mock.calls.map((c) => c[0])).toEqual([
      { group: 'g1', resource_type: 'Server', level: 'Read', specific: ['Terminal'] },
      { group: 'g1', resource_type: 'Stack', level: 'Write' },
    ]);
  });

  it('повтор: группа уже есть и пользователь в ней — не создаётся и не добавляется, права выдаются снова', async () => {
    client.listUserGroups.mockReset().mockResolvedValue([{ _id: { $oid: 'g1' }, name: 'orbit-service', users: ['id-orbit-service'] }]);
    client.listUsers.mockResolvedValue([user('orbit-bootstrap'), user('orbit-service')]);
    expect((await finish()).statusCode).toBe(200);
    expect(client.createUserGroup).not.toHaveBeenCalled();
    expect(client.addUserToUserGroup).not.toHaveBeenCalled();
    expect(client.updatePermissionOnResourceType).toHaveBeenCalledTimes(2);
  });

  it('отказ Komodo при выдаче прав: 502 с названием шага, ключ не выпускается', async () => {
    client.updatePermissionOnResourceType.mockRejectedValueOnce(new KomodoError('/write', 500, 'no'));
    const r = await finish();
    expect(r.statusCode).toBe(502);
    expect(r.body).toContain('права служебного пользователя');
    expect(client.createApiKeyForServiceUser).not.toHaveBeenCalled();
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

  it('пропуск Telegram: только после администратора, шаг готов, чат не задан', async () => {
    await start();
    expect((await post('/api/setup/telegram/skip')).statusCode).toBe(409);
    await post('/api/setup/addresses', { allow: ['1.2.3.4'] });
    await step2();
    expect((await post('/api/setup/telegram/skip')).statusCode).toBe(200);
    expect(getSettingRow('setup.step3')).toEqual({ value: '1' });
    expect(getSettingRow('telegram.chat_id')).toBeUndefined();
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
    expect(readFileSync(join(dir, 'telegram-bot-token'), 'utf8')).toBe(TOKEN);
    const dump = JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()]);
    expect(dump).not.toContain(TOKEN);
    expect(dump).toContain('-1001');

    // без шага 4 (ключ бэкапов) мастер не завершается
    expect((await post('/api/setup/complete')).statusCode).toBe(409);
    await post('/api/setup/backup-key');
    expect((await post('/api/setup/complete')).statusCode).toBe(409);
    expect((await post('/api/setup/backup-key/confirm')).statusCode).toBe(200);
    expect((await post('/api/setup/complete')).statusCode).toBe(200);
    expect(existsSync(join(dir, 'wizard-code'))).toBe(false);
    for (const [m, u] of [['GET', '/api/setup/state'], ['POST', '/api/setup/start'], ['POST', '/api/setup/admin']] as const) {
      expect((await app.inject({ method: m, url: u, payload: m === 'POST' ? {} : undefined, cookies, headers: { origin: 'https://orbit.test' } })).statusCode).toBe(410);
    }
  });

  it('переменная уже есть и не секретная: ошибка, токен не пишется', async () => {
    await start();
    await step2();
    await post('/api/setup/telegram/test', tg);
    client.createVariable.mockRejectedValue(new KomodoError('/write', 409, 'exists'));
    client.getVariable.mockResolvedValue({ name: 'ORBIT_TELEGRAM_BOT_TOKEN', is_secret: false });
    const r = await post('/api/setup/telegram/confirm');
    expect(r.statusCode).toBe(409);
    expect(client.updateVariableValue).not.toHaveBeenCalled();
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

describe('шаг 4: ключ бэкапов', () => {
  it('создаётся один раз: повтор 409 без ключа, regenerate допустим до подтверждения, confirm без ключа 409', async () => {
    await start();
    expect((await post('/api/setup/backup-key/confirm')).statusCode).toBe(409);
    const first = await post('/api/setup/backup-key');
    expect(first.statusCode).toBe(200);
    const { privateKey, publicKey } = first.json();
    expect(privateKey).toMatch(/^AGE-SECRET-KEY-1/);
    expect(publicKey).toMatch(/^age1[0-9a-z]{58}$/);
    // в файле служебный ключ, не показанный главный
    expect(readFileSync(join(dir, 'backup-age.key'), 'utf8').trim()).toMatch(/^AGE-SECRET-KEY-1/);
    expect(readFileSync(join(dir, 'backup-age.key'), 'utf8')).not.toContain(privateKey);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'backup-age.key')).mode & 0o777).toBe(0o600);
    const again = await post('/api/setup/backup-key');
    expect(again.statusCode).toBe(409);
    expect(again.body).not.toContain(privateKey);
    const state = (await get('/api/setup/state')).json();
    expect(state).toMatchObject({ backupKeyCreated: true, steps: { backupKey: false } });
    expect(JSON.stringify(state)).not.toContain(privateKey);
    const next = await post('/api/setup/backup-key', { regenerate: true });
    expect(next.statusCode).toBe(200);
    expect(next.json().publicKey).not.toBe(publicKey);
    expect((await post('/api/setup/backup-key/confirm')).statusCode).toBe(200);
    expect(getSettingRow('setup.step4')).toEqual({ value: '1' });
    expect((await post('/api/setup/backup-key', { regenerate: true })).statusCode).toBe(409);
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toMatch(/AGE-SECRET-KEY/);
  });
});
