import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { createAndStoreKey, createKey, hasKey, KEY_FILE, readIdentities, readPrivateKey, reconcileKey, RECIPIENT_RE } from './key.ts';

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

  it('в файле 600 только служебный ключ; главный нигде не остаётся, в SQLite только публичные части', async () => {
    expect(await readPrivateKey(dir)).toBeNull();
    const k = await createAndStoreKey(db, dir);
    if (process.platform !== 'win32') expect(statSync(join(dir, KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, `${KEY_FILE}.tmp`))).toBe(false);
    const service = (await readPrivateKey(dir))!;
    expect(service).not.toBe(k.privateKey);
    expect(getSetting(db, 'backup.age_public')).toBe(k.publicKey);
    expect(getSetting(db, 'backup.age_service_public')).toBe(await identityToRecipient(service));
    expect(getSetting(db, 'backup.age_created_at')).toBeTruthy();
    expect(readdirSync(dir)).toEqual([KEY_FILE]);
    expect(readFileSync(join(dir, KEY_FILE), 'utf8')).not.toContain(k.privateKey);
    expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toMatch(/AGE-SECRET-KEY/);
  });
});

describe('замена ключа', () => {
  const olds = () => readdirSync(dir).filter((f) => f.startsWith(`${KEY_FILE}.20`));
  it('единственный ключ до CR-55 не считается ключом и не попадает в прежние служебные', async () => {
    const legacy = await createKey();
    writeFileSync(join(dir, KEY_FILE), `${legacy.privateKey}\n`);
    setSetting(db, 'backup.age_public', legacy.publicKey);
    expect(hasKey(db)).toBe(false);
    await createAndStoreKey(db, dir);
    expect(olds()).toEqual([]);
    expect(await readIdentities(dir)).not.toContain(legacy.privateKey);
  });

  it('прежний приватный ключ остаётся как backup-age.key.<UTC> (600), текущий новый', async () => {
    const a = await createAndStoreKey(db, dir, () => new Date('2026-12-17T10:15:00Z'));
    const first = (await readPrivateKey(dir))!;
    const b = await createAndStoreKey(db, dir, () => new Date('2026-12-17T10:16:00Z'));
    const second = (await readPrivateKey(dir))!;
    expect(olds()).toEqual([`${KEY_FILE}.20261217T101600Z`]);
    expect(readFileSync(join(dir, olds()[0]), 'utf8').trim()).toBe(first);
    if (process.platform !== 'win32') expect(statSync(join(dir, olds()[0])).mode & 0o777).toBe(0o600);
    expect(second).not.toBe(first);
    expect(await readIdentities(dir)).toBe(`${second}\n${first}`); // старые копии расшифруются прежним служебным ключом
    expect(a.publicKey).not.toBe(b.publicKey);
    expect(getSetting(db, 'backup.age_public')).toBe(b.publicKey);
    expect(getSetting(db, 'backup.age_pending')).toBe('');
  });

  it('сбой записи файла: файл и настройка прежние, pending сброшен', async () => {
    const a = await createAndStoreKey(db, dir);
    const service = await readPrivateKey(dir);
    mkdirSync(join(dir, `${KEY_FILE}.tmp`)); // writeFile в каталог падает
    await expect(createAndStoreKey(db, dir)).rejects.toThrow();
    expect(await readPrivateKey(dir)).toBe(service);
    expect(getSetting(db, 'backup.age_public')).toBe(a.publicKey);
    expect(getSetting(db, 'backup.age_pending')).toBe('');
  });

  it('обрыв после записи файла: reconcileKey фиксирует настройку; если файл прежний, pending отбрасывается', async () => {
    const a = await createAndStoreKey(db, dir);
    const n = await createKey();
    const m = await createKey();
    const service = getSetting(db, 'backup.age_service_public');
    setSetting(db, 'backup.age_pending', JSON.stringify({ public: m.publicKey, service: n.publicKey, at: '2026-01-01T00:00:00.000Z' }));
    await reconcileKey(db, dir); // файл ещё прежний
    expect(getSetting(db, 'backup.age_public')).toBe(a.publicKey);
    expect(getSetting(db, 'backup.age_service_public')).toBe(service);
    setSetting(db, 'backup.age_pending', JSON.stringify({ public: m.publicKey, service: n.publicKey, at: '2026-01-01T00:00:00.000Z' }));
    writeFileSync(join(dir, KEY_FILE), `${n.privateKey}\n`);
    await reconcileKey(db, dir);
    expect(getSetting(db, 'backup.age_public')).toBe(m.publicKey);
    expect(getSetting(db, 'backup.age_service_public')).toBe(n.publicKey);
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
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), 'utf8')).not.toContain(privateKey);
  });
});
