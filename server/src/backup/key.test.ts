import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { registerTransfer } from './transfer.ts';
import { issueToken } from './tokens.ts';
import { confirmKey, createCandidate, createKey, hasKey, KEY_FILE, readIdentities, readPrivateKey, reconcileKey, RECIPIENT_RE } from './key.ts';
import { createAndConfirm } from '../../test/backup-key.ts';
import Fastify from 'fastify';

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
    const k = await createAndConfirm(db, dir);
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
  it('файлы backup-age.key* не трогаются и на серверы не отдаются', async () => {
    const legacy = await createKey();
    const older = await createKey();
    const files = { 'backup-age.key': `${legacy.privateKey}\n`, 'backup-age.key.20261201T000000Z': `${older.privateKey}\n` };
    for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), body);
    setSetting(db, 'backup.age_public', legacy.publicKey);
    expect(hasKey(db)).toBe(false);
    await createAndConfirm(db, dir);
    await createAndConfirm(db, dir);
    for (const [f, body] of Object.entries(files)) expect(readFileSync(join(dir, f), 'utf8')).toBe(body);
    const a = Fastify();
    registerTransfer(a, { db, config: { secretsDir: dir } } as never);
    const served = (await a.inject({ url: `/api/backup/key/${issueToken({ kind: 'key', server: 'main' })}` })).body;
    await a.close();
    for (const k of [legacy, older]) {
      expect(await readIdentities(dir)).not.toContain(k.privateKey);
      expect(served).not.toContain(k.privateKey);
    }
    expect(served).toContain((await readPrivateKey(dir))!);
  });

  it('прежний приватный ключ остаётся как backup-service.key.<UTC> (600), текущий новый', async () => {
    const a = await createAndConfirm(db, dir, () => new Date('2026-12-17T10:15:00Z'));
    const first = (await readPrivateKey(dir))!;
    const b = await createAndConfirm(db, dir, () => new Date('2026-12-17T10:16:00Z'));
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

  const active = async () => [getSetting(db, 'backup.age_public'), getSetting(db, 'backup.age_service_public'), await readPrivateKey(dir)];

  it('сбой записи файла: действующая пара цела, нового кандидата нет', async () => {
    await createAndConfirm(db, dir);
    const before = await active();
    mkdirSync(join(dir, `${KEY_FILE}.next.tmp`)); // writeFile в каталог падает
    await expect(createCandidate(db, dir)).rejects.toThrow();
    expect(await active()).toEqual(before);
    expect(getSetting(db, 'backup.age_pending')).toBe('');
  });

  it('неподтверждённый кандидат ничего не меняет, переживает перезапуск и подтверждается', async () => {
    await createAndConfirm(db, dir);
    const before = await active();
    const key = await createCandidate(db, dir);
    await reconcileKey(db, dir); // перезапуск
    expect(await active()).toEqual(before);
    expect(await readIdentities(dir)).toBe(before[2]); // .next в прежние ключи не попадает
    expect(await confirmKey(db, dir, (await createKey()).publicKey)).toBe('mismatch');
    expect(await active()).toEqual(before);
    expect(await confirmKey(db, dir, key.publicKey)).toEqual({ replaced: true, before: before[0] });
    expect(await confirmKey(db, dir, key.publicKey)).toBe('already');
    expect(getSetting(db, 'backup.age_public')).toBe(key.publicKey);
  });

  it('файл кандидата не соответствует pending: отказ, действующая пара цела', async () => {
    await createAndConfirm(db, dir);
    const before = await active();
    const key = await createCandidate(db, dir);
    writeFileSync(join(dir, `${KEY_FILE}.next`), `${(await createKey()).privateKey}\n`);
    expect(await confirmKey(db, dir, key.publicKey)).toBe('mismatch');
    expect(await active()).toEqual(before);
  });

  it('падение после переименования файла: настройки дофиксирует запуск приложения', async () => {
    await createAndConfirm(db, dir);
    const key = await createCandidate(db, dir);
    const service = JSON.parse(getSetting(db, 'backup.age_pending')!).service as string;
    renameSync(join(dir, `${KEY_FILE}.next`), join(dir, KEY_FILE));
    const app = await buildApp({ ...loadConfig({ KOMODO_URL: 'https://komodo.test', ORBIT_LOG_LEVEL: 'silent' }), dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir }, db, { getUser: vi.fn() } as never);
    expect(getSetting(db, 'backup.age_public')).toBe(key.publicKey);
    expect(getSetting(db, 'backup.age_service_public')).toBe(service);
    expect(getSetting(db, 'backup.age_pending')).toBe('');
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).toContain(key.publicKey);
    await app.close();
  });

  it('параллельные создания и подтверждения: действует только подтверждённый ключ, файл и настройки согласованы', async () => {
    const first = await createCandidate(db, dir);
    const [second, confirmedFirst, third] = await Promise.all([createCandidate(db, dir), confirmKey(db, dir, first.publicKey), createCandidate(db, dir)]);
    expect(confirmedFirst).toBe('mismatch'); // кандидата заменили раньше подтверждения
    expect(hasKey(db)).toBe(false);
    const results = await Promise.all([confirmKey(db, dir, second.publicKey), confirmKey(db, dir, third.publicKey), createCandidate(db, dir), confirmKey(db, dir, third.publicKey)]);
    expect([results[0], results[3]]).toEqual(['mismatch', 'already']);
    expect(getSetting(db, 'backup.age_public')).toBe(third.publicKey);
    expect(await identityToRecipient((await readPrivateKey(dir))!)).toBe(getSetting(db, 'backup.age_service_public'));
  });
});

describe('API мастера: ключ не попадает в логи', () => {
  it('показ один раз, ключа нет в записях лога, журнале и settings', async () => {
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
    const post = (url: string, payload = {}) => app.inject({ method: 'POST', url, payload, cookies, remoteAddress: '127.0.0.1', headers: h });
    const first = await post('/api/setup/backup-key');
    expect(first.statusCode).toBe(200);
    const { privateKey } = first.json();
    expect(privateKey).toMatch(/^AGE-SECRET-KEY-1/);
    const confirmed = await post('/api/setup/backup-key/confirm', { publicKey: first.json().publicKey });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.body).not.toContain(privateKey);
    expect(JSON.stringify([db.prepare('SELECT * FROM revisions').all()])).not.toContain(privateKey);
    await app.close();
    vi.restoreAllMocks();
    expect(written.length).toBeGreaterThan(0); // перехват действительно видит записи лога
    expect(written.join('')).not.toContain(privateKey);
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), 'utf8')).not.toContain(privateKey);
  });
});
