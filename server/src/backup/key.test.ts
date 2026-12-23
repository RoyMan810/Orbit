import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter } from 'age-encryption';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { createAndStoreKey, createKey, KEY_FILE, readIdentities, readPrivateKey, reconcileKey, RECIPIENT_RE } from './key.ts';

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-key-'));
  db = openDb(':memory:');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('ключ бэкапов', () => {
  it('X25519: получатель age1 из 62 символов, приватный AGE-SECRET-KEY-1; шифрует и расшифровывает', async () => {
    const k = await createKey();
    expect(k.publicKey).toMatch(RECIPIENT_RE);
    expect(k.publicKey).toHaveLength(62);
    expect(k.privateKey).toMatch(/^AGE-SECRET-KEY-1/); // не PQ
    const e = new Encrypter();
    e.addRecipient(k.publicKey);
    const d = new Decrypter();
    d.addIdentity(k.privateKey);
    expect(await d.decrypt(await e.encrypt('x'), 'text')).toBe('x');
  });

  it('файл 600, приватный ключ читается, в SQLite только публичный', async () => {
    expect(await readPrivateKey(dir)).toBeNull();
    const k = await createAndStoreKey(db, dir);
    if (process.platform !== 'win32') expect(statSync(join(dir, KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, `${KEY_FILE}.tmp`))).toBe(false);
    expect(await readPrivateKey(dir)).toBe(k.privateKey);
    expect(getSetting(db, 'backup.age_public')).toBe(k.publicKey);
    expect(getSetting(db, 'backup.age_created_at')).toBeTruthy();
    expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toContain(k.privateKey);
  });
});

describe('замена ключа', () => {
  const olds = () => readdirSync(dir).filter((f) => f.startsWith(`${KEY_FILE}.20`));
  it('прежний приватный ключ остаётся как backup-age.key.<UTC> (600), текущий новый', async () => {
    const a = await createAndStoreKey(db, dir, () => new Date('2026-12-17T10:15:00Z'));
    const b = await createAndStoreKey(db, dir, () => new Date('2026-12-17T10:16:00Z'));
    expect(olds()).toEqual([`${KEY_FILE}.20261217T101600Z`]);
    expect(readFileSync(join(dir, olds()[0]), 'utf8').trim()).toBe(a.privateKey);
    if (process.platform !== 'win32') expect(statSync(join(dir, olds()[0])).mode & 0o777).toBe(0o600);
    expect(await readPrivateKey(dir)).toBe(b.privateKey);
    expect(await readIdentities(dir)).toBe(`${b.privateKey}\n${a.privateKey}`); // старые копии расшифруются прежним ключом
    expect(getSetting(db, 'backup.age_public')).toBe(b.publicKey);
    expect(getSetting(db, 'backup.age_pending')).toBe('');
  });

  it('сбой записи файла: файл и настройка прежние, pending сброшен', async () => {
    const a = await createAndStoreKey(db, dir);
    mkdirSync(join(dir, `${KEY_FILE}.tmp`)); // writeFile в каталог падает
    await expect(createAndStoreKey(db, dir)).rejects.toThrow();
    expect(await readPrivateKey(dir)).toBe(a.privateKey);
    expect(getSetting(db, 'backup.age_public')).toBe(a.publicKey);
    expect(getSetting(db, 'backup.age_pending')).toBe('');
  });

  it('обрыв после записи файла: reconcileKey фиксирует настройку; если файл прежний, pending отбрасывается', async () => {
    const a = await createAndStoreKey(db, dir);
    const n = await createKey();
    setSetting(db, 'backup.age_pending', JSON.stringify({ public: n.publicKey, at: '2026-01-01T00:00:00.000Z' }));
    await reconcileKey(db, dir); // файл ещё прежний
    expect(getSetting(db, 'backup.age_public')).toBe(a.publicKey);
    setSetting(db, 'backup.age_pending', JSON.stringify({ public: n.publicKey, at: '2026-01-01T00:00:00.000Z' }));
    writeFileSync(join(dir, KEY_FILE), `${n.privateKey}\n`);
    await reconcileKey(db, dir);
    expect(getSetting(db, 'backup.age_public')).toBe(n.publicKey);
    expect(getSetting(db, 'backup.age_created_at')).toBe('2026-01-01T00:00:00.000Z');
    expect(getSetting(db, 'backup.age_pending')).toBe('');
  });
});

describe('API мастера: ключ не попадает в логи', () => {
  it('показ один раз, повтор 409, ключа нет в записях лога, журнале и settings', async () => {
    const written: string[] = [];
    // pino пишет в stdout через fs.write/fs.writeSync: перехватываем оба
    for (const name of ['write', 'writeSync'] as const) {
      const real = fs[name] as (...x: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(((fd: number, ...a: unknown[]) => { written.push(String(a[0])); return real(fd, ...a); }) as never);
    }
    fs.writeFileSync(join(dir, 'wizard-code'), 'CODE\n');
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', ORBIT_DOMAIN: 'orbit.test', ORBIT_LOG_LEVEL: 'trace' }), dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir };
    const app = await buildApp(config, db, { getUser: vi.fn() } as never);
    const h = { 'x-forwarded-for': '203.0.113.1', origin: 'https://orbit.test' };
    const s = await app.inject({ method: 'POST', url: '/api/setup/start', payload: { code: 'CODE' }, remoteAddress: '127.0.0.1', headers: h });
    expect(s.statusCode).toBe(200);
    const cookies = { orbit_setup: s.cookies[0].value };
    const post = (url: string) => app.inject({ method: 'POST', url, payload: {}, cookies, remoteAddress: '127.0.0.1', headers: h });
    const first = await post('/api/setup/backup-key');
    expect(first.statusCode).toBe(200);
    const { privateKey } = first.json();
    expect(privateKey).toMatch(/^AGE-SECRET-KEY-1/);
    const again = await post('/api/setup/backup-key');
    expect(again.statusCode).toBe(409);
    expect(again.body).not.toContain(privateKey);
    expect(JSON.stringify([db.prepare('SELECT * FROM revisions').all()])).not.toContain(privateKey);
    await app.close();
    vi.restoreAllMocks();
    expect(written.length).toBeGreaterThan(0); // перехват действительно видит записи лога
    expect(written.join('')).not.toContain(privateKey);
    expect(readFileSync(join(dir, KEY_FILE), 'utf8')).toContain(privateKey);
  });
});
