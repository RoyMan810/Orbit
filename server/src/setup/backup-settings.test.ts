import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { getSetting } from './index.ts';

let dir: string;
let db: Db;
let app: Awaited<ReturnType<typeof buildApp>>;
let cookie: string;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-bset-'));
  db = openDb(':memory:');
  const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir };
  const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
  app = await buildApp(config, db, komodo as never);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
  cookie = `orbit_session=${login.cookies[0].value}`;
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('API настроек бэкапов', () => {
  it('без сессии 401', async () => {
    expect((await app.inject({ url: '/api/settings/backup' })).statusCode).toBe(401);
  });

  it('ключа нет: создать; повтор без replace 409; замена с replace, в журнале только публичные ключи', async () => {
    expect((await call('GET', '/api/settings/backup')).json()).toEqual({ age_public: null, age_created_at: null, notify_success: false });
    const first = (await call('POST', '/api/settings/backup-key', {})).json();
    expect(first.privateKey).toMatch(/^AGE-SECRET-KEY-1/);
    const view = (await call('GET', '/api/settings/backup')).json();
    expect(view.age_public).toBe(first.publicKey);
    expect(JSON.stringify(view)).not.toContain(first.privateKey);

    const dup = await call('POST', '/api/settings/backup-key', {});
    expect(dup.statusCode).toBe(409);
    expect(dup.body).not.toContain(first.privateKey);
    expect(getSetting(db, 'backup.age_public')).toBe(first.publicKey);

    const second = (await call('POST', '/api/settings/backup-key', { replace: true })).json();
    expect(second.publicKey).not.toBe(first.publicKey);
    expect(readFileSync(join(dir, 'backup-age.key'), 'utf8').trim()).toBe(second.privateKey);
    const journal = JSON.stringify(db.prepare('SELECT * FROM revisions').all());
    expect(journal).toContain('заменён ключ');
    expect(journal).toContain(second.publicKey);
    expect(journal + JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toMatch(/AGE-SECRET-KEY/);
  });

  it('notify_success: по умолчанию выключен, включение пишется в журнал, повтор не дублирует', async () => {
    expect((await call('PUT', '/api/settings/backup-notify', { notify_success: 'yes' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/settings/backup-notify', { notify_success: true })).statusCode).toBe(200);
    expect((await call('GET', '/api/settings/backup')).json().notify_success).toBe(true);
    await call('PUT', '/api/settings/backup-notify', { notify_success: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE '%успешном бэкапе%'").get()).toEqual({ n: 1 });
    await call('PUT', '/api/settings/backup-notify', { notify_success: false });
    expect((await call('GET', '/api/settings/backup')).json().notify_success).toBe(false);
  });
});
