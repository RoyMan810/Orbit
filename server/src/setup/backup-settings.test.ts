import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';

let dir: string;
let db: Db;
let app: Awaited<ReturnType<typeof buildApp>>;
let cookie: string;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-bset-'));
  db = openDb(':memory:');
  const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir };
  const komodo = komodoStub();
  app = await buildApp(config, db, komodo as never);
  const login = await loginCookie(app);
  cookie = login;
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('API настроек бэкапов', () => {
  it('без сессии 401', async () => {
    expect((await app.inject({ url: '/api/settings/backup' })).statusCode).toBe(401);
  });

  it('создание не включает ключ до подтверждения; замена тоже, в журнале только публичные ключи', async () => {
    const view = async () => (await call('GET', '/api/settings/backup')).json();
    const confirm = (publicKey: string) => call('POST', '/api/settings/backup-key/confirm', { publicKey });
    expect(await view()).toEqual({ age_public: null, age_created_at: null, notify_success: false });
    const first = (await call('POST', '/api/settings/backup-key', {})).json();
    expect(first.privateKey).toMatch(/^AGE-SECRET-KEY-1/);
    expect(first.previous).toBe(false);
    expect((await view()).age_public).toBeNull();
    expect((await confirm(`age1${'q'.repeat(58)}`)).statusCode).toBe(409);
    expect((await confirm(first.publicKey)).statusCode).toBe(200);
    expect((await confirm(first.publicKey)).statusCode).toBe(200); // потерянный ответ и повтор
    expect((await view()).age_public).toBe(first.publicKey);
    expect(JSON.stringify(await view())).not.toContain(first.privateKey);

    const second = (await call('POST', '/api/settings/backup-key', {})).json();
    expect(second.previous).toBe(true);
    expect((await view()).age_public).toBe(first.publicKey);
    expect((await confirm(second.publicKey)).statusCode).toBe(200);
    expect((await view()).age_public).toBe(second.publicKey);
    expect((await confirm(first.publicKey)).statusCode).toBe(409);
    expect(readFileSync(join(dir, 'backup-service.key'), 'utf8')).not.toContain(second.privateKey);
    const journal = JSON.stringify(db.prepare('SELECT * FROM revisions').all());
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE '%ключ шифрования%'").get()).toEqual({ n: 2 });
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
