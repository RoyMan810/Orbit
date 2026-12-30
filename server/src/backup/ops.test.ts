import { createHash } from 'node:crypto';
import { createAndConfirm } from '../../test/backup-key.ts';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLock } from '../apply/apply.ts';
import { openDb, type Db } from '../db/index.ts';
import { markInterruptedProcedures } from '../journal.ts';
import { loadModules, type ModuleRegistry } from '../modules/registry.ts';
import { formatMessage } from '../notifier/texts.ts';
import { registerPlan } from '../plan/routes.ts';
import { writeMarker } from '../setup/controller-restore.ts';
import { setSetting } from '../setup/index.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { startControllerUpdate, updateServers } from '../updates/controller.ts';
import { claimModule } from '../updates/module-update.ts';
import { backupCommand } from './job.ts';
import { KEY_FILE, readPrivateKey } from './key.ts';
import { buildOp, runOp } from './ops.ts';
import { planRestore, registerRestore, startRestore, type RestoreDeps } from './restore.ts';
import { expectedLabel, isBusy, startBackup } from './run.ts';
import { runScheduledBackups } from './scheduler.ts';
import { issueToken, maskBackupUrl, redeemToken, resetTokens, TOKEN_TTL_MS } from './tokens.ts';
import { cleanupTransfers, MAX_TRANSFER_BYTES, receiveFile, registerTransfer, TRANSFER_MAX_AGE_MS } from './transfer.ts';
import { backupWarnings, startVerify, verifyState } from './verify.ts';

const fixtures = resolve(import.meta.dirname, '../../test/fixtures');
const FILE = 'main-svc-daily-20261217T030000Z.tar.gz.age';
const DATA = Buffer.concat([Buffer.from('age-encryption.org/v1\n'), Buffer.from('payload-payload')]);
const SHA = createHash('sha256').update(DATA).digest('hex');
const NOW = new Date('2026-12-17T06:00:00Z');

let dir: string;
let db: Db;
let registry: ModuleRegistry;
let privateKey: string;

function topo(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'bpanel'] },
      { id: 'sub', address: '203.0.113.12', roles: ['bpanel'] },
      { id: 'bare', address: '203.0.113.13', roles: [] },
    ],
    modules: { 'test-bpanel': {}, 'test-backup': {} },
    domains: { controller: 'orbit.example.com' },
  };
}
const setApplied = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));
const addCopy = (o: Partial<{ server: string; file: string; roles: string[] | null; verified_at: string | null; verify_ok: number | null; created_at: string; telegram_status: string }> = {}) =>
  Number(db.prepare('INSERT INTO backups (server, scope, level, file, bytes, sha256, created_at, dir, roles, verified_at, verify_ok, telegram_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(o.server ?? 'main', 'service', 'daily', o.file ?? FILE, DATA.length, SHA, o.created_at ?? '2026-12-16T03:00:00.000Z', '/var/backups/orbit', o.roles === null ? null : JSON.stringify(o.roles ?? ['test-bpanel.bpanel']), o.verified_at ?? null, o.verify_ok ?? null, o.telegram_status ?? 'sent').lastInsertRowid);

type Handler = (server: string, job: Record<string, unknown>) => { ok: boolean; [k: string]: unknown } | Promise<{ ok: boolean; [k: string]: unknown }> | Error;
const calls: { server: string; terminal: string; command: string; job?: Record<string, unknown> }[] = [];
/** Команды rm -f на серверах (удаление перенесённой копии). */
const rms: { server: string; command: string }[] = [];
let handler: Handler;
const deps = (extra: Partial<RestoreDeps> = {}): RestoreDeps => ({
  db, registry, log: { warn: vi.fn(), error: vi.fn() }, now: () => NOW,
  config: { secretsDir: dir, komodoUrl: 'https://k.test', orbitDomain: 'orbit.example.com', dataDir: dir },
  makeClient: () => ({
    getVersion: async () => ({ version: '2.3.4' }),
    executeTerminal: async (server: string, command: string, terminal = 'orbit') => {
      if (/rm -f --/.test(command)) {
        rms.push({ server, command });
        return { lines: [], exitCode: 0 };
      }
      if (command.includes('orbit.backup.sha256')) return { lines: [(expectedLabel(topo(), registry, server) ?? '').padEnd(64, '0')], exitCode: 0 };
      const job = JSON.parse(Buffer.from(command.split(' ').at(-1)!, 'base64').toString()) as Record<string, unknown>;
      calls.push({ server, terminal, command, job });
      const r = await handler(server, job);
      if (r instanceof Error) throw r;
      return { lines: [JSON.stringify({ mode: job.mode, ...r })], exitCode: r.ok ? 0 : 1 };
    },
  }),
  health: async () => ({ ok: true, detail: '' }),
  ...extra,
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-ops-'));
  writeFileSync(join(dir, 'komodo-service.json'), JSON.stringify({ key: 'K', secret: 'S' }));
  db = openDb(':memory:');
  registry = loadModules(join(fixtures, 'backup-modules'));
  setApplied(topo());
  setSetting(db, 'telegram.chat_id', '-1001');
  privateKey = (await createAndConfirm(db, dir)).privateKey;
  calls.length = 0;
  rms.length = 0;
  resetTokens();
  handler = () => ({ ok: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })); // Windows: файл может быть ещё открыт

describe('одноразовые токены', () => {
  it('одно использование, срок, вид', () => {
    const t = issueToken({ kind: 'key' }, 1000);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(redeemToken(t, 'key', 2000)).not.toBeNull();
    expect(redeemToken(t, 'key', 2000)).toBeNull();
    const old = issueToken({ kind: 'key' }, 1000);
    expect(redeemToken(old, 'key', 1000 + TOKEN_TTL_MS + 1)).toBeNull();
    // срок не продлевается сверх 10 минут
    const long = issueToken({ kind: 'key' }, 1000, 3600_000);
    expect(redeemToken(long, 'key', 1000 + TOKEN_TTL_MS + 1)).toBeNull();
    const wrong = issueToken({ kind: 'upload' }, 1000);
    expect(redeemToken(wrong, 'key', 1500)).toBeNull();
    expect(redeemToken(wrong, 'upload', 1500)).toBeNull(); // неверная попытка тоже гасит
  });
  it('токен маскируется в URL логов', () => {
    expect(maskBackupUrl('/api/backup/key/SECRETTOKEN')).toBe('/api/backup/key/***');
    expect(maskBackupUrl('/api/backup/upload/SECRETTOKEN?x=1')).toBe('/api/backup/upload/***?x=1');
    expect(maskBackupUrl('/api/backups')).toBe('/api/backups');
  });
});

describe('маршруты ключа, загрузки и скачивания', () => {
  async function app() {
    const a = Fastify();
    a.addHook('onRequest', async (r) => { r.session = { username: 'admin', jwt: 'j', checkedAt: 0 }; });
    registerTransfer(a, deps());
    await a.ready();
    return a;
  }
  it('ключ: отдаётся один раз, no-store; повтор и просроченная ссылка дают 404', async () => {
    const a = await app();
    const t = issueToken({ kind: 'key', server: 'main' });
    const r = await a.inject({ url: `/api/backup/key/${t}` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body.trim()).toBe(await readPrivateKey(dir)); // только служебный
    expect(r.body).not.toContain(privateKey);
    expect((await a.inject({ url: `/api/backup/key/${t}` })).statusCode).toBe(404);
    expect((await a.inject({ url: '/api/backup/key/' + 'x'.repeat(43) })).statusCode).toBe(404);
    const exp = issueToken({ kind: 'key' }, Date.now() - TOKEN_TTL_MS - 1000);
    expect((await a.inject({ url: `/api/backup/key/${exp}` })).statusCode).toBe(404);
  });
  it('загрузка по токену: файл на диске 600, запись, повтор токена 404, неверный sha256 отклоняется без файла', async () => {
    const a = await app();
    const up = (sha?: string) => a.inject({ method: 'PUT', url: `/api/backup/upload/${issueToken({ kind: 'upload', server: 'main', file: FILE, sha256: sha })}`, headers: { 'content-type': 'application/octet-stream' }, payload: DATA });
    const bad = await up('0'.repeat(64));
    expect(bad.statusCode).toBe(422);
    expect(existsSync(join(dir, 'transfer', FILE))).toBe(false);
    const ok = await up(SHA);
    expect(ok.statusCode).toBe(201);
    expect(readFileSync(join(dir, 'transfer', FILE))).toEqual(DATA);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'transfer', FILE)).mode & 0o777).toBe(0o600);
    expect(db.prepare('SELECT sha256, source FROM transfers WHERE file = ?').get(FILE)).toEqual({ sha256: SHA, source: 'main' });
    const t = issueToken({ kind: 'upload', server: 'main', file: FILE });
    expect((await a.inject({ method: 'PUT', url: `/api/backup/upload/${t}`, headers: { 'content-type': 'application/octet-stream' }, payload: DATA })).statusCode).toBe(201);
    expect((await a.inject({ method: 'PUT', url: `/api/backup/upload/${t}`, headers: { 'content-type': 'application/octet-stream' }, payload: DATA })).statusCode).toBe(404);
  });
  it('неверный токен загрузки: 404 до чтения тела (поток не потребляется), любые Content-Type', async () => {
    const a = await app();
    for (const type of ['application/json', 'application/octet-stream', 'text/plain']) {
      let produced = 0;
      async function* big() {
        while (produced < 3000) { produced++; yield Buffer.alloc(64 * 1024); }
      }
      const r = await a.inject({ method: 'PUT', url: `/api/backup/upload/${'x'.repeat(43)}`, headers: { 'content-type': type }, payload: Readable.from(big()) });
      expect(r.statusCode).toBe(404);
      expect(produced).toBeLessThan(200);
    }
  });
  it('загрузка администратором без сессии: 401 до чтения тела', async () => {
    const a = Fastify();
    a.addHook('onRequest', async (_r, reply) => reply.code(401).send({ error: 'unauthorized' }));
    registerTransfer(a, deps());
    await a.ready();
    let produced = 0;
    async function* big() { while (produced < 3000) { produced++; yield Buffer.alloc(64 * 1024); } }
    const r = await a.inject({ method: 'PUT', url: `/api/transfers/upload?name=${FILE}`, headers: { 'content-type': 'application/json' }, payload: Readable.from(big()) });
    expect(r.statusCode).toBe(401);
    expect(produced).toBeLessThan(200);
  });
  it('scope по шаблону имени: сервер с ctl в названии остаётся service', async () => {
    const svc = await receiveFile(deps(), Readable.from([DATA]), 'my-ctl-1-svc-daily-20261217T030000Z.tar.gz.age', 'x');
    expect(svc.scope).toBe('service');
    const ctl = await receiveFile(deps(), Readable.from([DATA]), 'main-ctl-daily-20261217T030000Z.tar.gz.age', 'main');
    expect(ctl.scope).toBe('controller');
  });
  it('скачивание цели и браузера: одноразовые, содержимое то же', async () => {
    const a = await app();
    await receiveFile(deps(), Readable.from([DATA]), FILE, 'main');
    const t = issueToken({ kind: 'transfer', file: FILE });
    const r = await a.inject({ url: `/api/backup/transfer/${t}` });
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload).toEqual(DATA);
    expect((await a.inject({ url: `/api/backup/transfer/${t}` })).statusCode).toBe(404);
    const id = (db.prepare('SELECT id FROM transfers').get() as { id: number }).id;
    const link = (await a.inject({ method: 'POST', url: `/api/transfers/${id}/link` })).json<{ url: string }>().url;
    expect(link).toMatch(/^https:\/\/orbit\.example\.com\/api\/backup\/download\/[A-Za-z0-9_-]{43}$/);
    expect((await a.inject({ url: new URL(link).pathname })).statusCode).toBe(200);
    expect((await a.inject({ url: new URL(link).pathname })).statusCode).toBe(404);
  });
  it('загрузка администратором: имя по шаблону, заголовок age, запись и удаление', async () => {
    const a = await app();
    const put = (name: string, payload: Buffer) => a.inject({ method: 'PUT', url: `/api/transfers/upload?name=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload });
    expect((await put('../evil.tar.gz.age', DATA)).statusCode).toBe(422);
    expect((await put(FILE, Buffer.from('not an age file'))).statusCode).toBe(422);
    const ok = await put(FILE, DATA);
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ file: FILE, source: 'upload', sha256: SHA, bytes: DATA.length });
    expect((await a.inject({ method: 'DELETE', url: `/api/transfers/${ok.json<{ id: number }>().id}` })).statusCode).toBe(200);
    expect(existsSync(join(dir, 'transfer', FILE))).toBe(false);
  });
});

describe('потоковая запись и очистка', () => {
  it('большой файл принимается потоком по чанкам, предел размера', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 1);
    let produced = 0;
    async function* gen() {
      yield Buffer.from('age-encryption.org/v1\n');
      for (let i = 0; i < 16; i++) { produced++; yield chunk; }
    }
    const row = await receiveFile(deps(), Readable.from(gen()), FILE, 'main');
    expect(produced).toBe(16);
    expect(row.bytes).toBe(16 * 1024 * 1024 + 22);
    expect(MAX_TRANSFER_BYTES).toBeGreaterThan(row.bytes);
    const src = readFileSync(resolve(import.meta.dirname, 'transfer.ts'), 'utf8');
    expect(src).toContain('pipeline(stream, meter, createWriteStream');
  });
  it('автоочистка: записи и файлы старше 24 часов удаляются, свежие остаются', async () => {
    await receiveFile(deps(), Readable.from([DATA]), FILE, 'main');
    const f2 = 'main-svc-daily-20261216T030000Z.tar.gz.age';
    await receiveFile(deps(), Readable.from([DATA]), f2, 'main');
    db.prepare('UPDATE transfers SET created_at = ? WHERE file = ?').run(new Date(NOW.getTime() - TRANSFER_MAX_AGE_MS - 1000).toISOString(), f2);
    expect(await cleanupTransfers(deps())).toBe(1);
    expect(existsSync(join(dir, 'transfer', f2))).toBe(false);
    expect(existsSync(join(dir, 'transfer', FILE))).toBe(true);
  });
  it('автоочистка: старый файл без записи удаляется, свежий и файл маркера восстановления остаются', async () => {
    const a = 'main-ctl-daily-20261215T030000Z.tar.gz.age';
    const marked = 'main-ctl-daily-20261216T030000Z.tar.gz.age';
    const fresh = 'main-ctl-daily-20261217T030000Z.tar.gz.age';
    mkdirSync(join(dir, 'transfer'));
    const old = new Date(NOW.getTime() - TRANSFER_MAX_AGE_MS - 1000);
    for (const f of [a, marked, fresh]) writeFileSync(join(dir, 'transfer', f), DATA);
    for (const f of [a, marked]) utimesSync(join(dir, 'transfer', f), old, old);
    utimesSync(join(dir, 'transfer', fresh), NOW, NOW);
    await writeMarker({ dataDir: dir }, marked);
    await cleanupTransfers(deps());
    expect(readdirSync(join(dir, 'transfer')).sort()).toEqual([marked, fresh]);
  });
  it('автоочистка: свежая запись без файла (после восстановления контроллера) удаляется', async () => {
    await receiveFile(deps(), Readable.from([DATA]), FILE, 'main');
    rmSync(join(dir, 'transfer', FILE));
    expect(await cleanupTransfers(deps())).toBe(1);
    expect(db.prepare('SELECT count(*) n FROM transfers').get()).toEqual({ n: 0 });
  });
});

describe('ключ в задании и командах', () => {
  it('verify: в команде ссылка с токеном, приватного ключа нет; после операции токен погашен', async () => {
    addCopy();
    handler = () => ({ ok: true, checks: [{ name: 'a', ok: true }] });
    await runOp(deps(), { server: 'main', mode: 'verify', file: FILE });
    const c = calls[0];
    expect(c.command).not.toContain(privateKey);
    expect(c.command).not.toContain('AGE-SECRET-KEY');
    expect(c.job?.key_url).toMatch(/^https:\/\/orbit\.example\.com\/api\/backup\/key\/[A-Za-z0-9_-]{43}$/);
    expect(c.terminal).toBe('orbit-backup');
    expect(redeemToken(String(c.job?.key_url).split('/').at(-1)!, 'key')).toBeNull();
  });
  it('restore: тома и данные (files) пишутся, compare_files (.env) только для чтения, stop из манифеста роли', () => {
    const b = buildOp(deps(), { server: 'main', mode: 'restore', file: FILE, roles: ['test-bpanel.bpanel'] }, { key: 'https://orbit.example.com/api/backup/key/' + 'A'.repeat(43) });
    expect(b.mounts.find((m) => m.includes('/backup/volumes/'))).not.toMatch(/:ro$/);
    expect(b.mounts.find((m) => m.includes('data_conf.json'))).not.toMatch(/:ro$/);
    expect(b.mounts.find((m) => m.includes('.env:/backup/files/'))).toMatch(/:ro$/);
    expect(b.job).toMatchObject({ files: ['test-bpanel.bpanel.data_conf.json'], compare_files: ['test-bpanel.bpanel.env'] });
    expect(b.job.no_start).toBeUndefined();
    expect(backupCommand(b)).toContain('backup-run restore ');
  });
  it('restore noStart: флаг no_start в задании; роли фильтруют и файлы', () => {
    const b = buildOp(deps(), { server: 'main', mode: 'restore', file: FILE, roles: ['test-bpanel.bpanel'], noStart: true }, { key: 'https://orbit.example.com/api/backup/key/' + 'A'.repeat(43) });
    expect(b.job.no_start).toBe(true);
    const none = buildOp(deps(), { server: 'main', mode: 'restore', file: FILE, roles: ['other.role'] }, { key: 'https://orbit.example.com/api/backup/key/' + 'A'.repeat(43) });
    expect(none.job).toMatchObject({ postgres: [], volumes: [], files: [], compare_files: [] });
  });
});

describe('ежемесячная проверка', () => {
  const queued = () => db.prepare('SELECT kind, payload FROM notify_queue ORDER BY id').all() as { kind: string; payload: string }[];
  it('успех: отметка в копии, уведомление', async () => {
    const id = addCopy();
    handler = () => ({ ok: true, checks: [{ name: 'test-bpanel.bpanel.db', ok: true, rows: { users: 3 }, migration: 'm1' }] });
    await startVerify(deps(), 'main', 'admin').done;
    expect(db.prepare('SELECT verify_ok, verified_at FROM backups WHERE id = ?').get(id)).toMatchObject({ verify_ok: 1, verified_at: NOW.toISOString() });
    expect(JSON.parse(queued().at(-1)!.payload)).toMatchObject({ ok: true, server: 'main' });
    expect(calls[0].job?.postgres).toEqual([expect.objectContaining({ verify_image: expect.stringContaining('postgres:') })]);
  });
  it('сбой проверки: verify_ok=0 с причиной и процедура failed', async () => {
    const id = addCopy();
    handler = () => ({ ok: false, checks: [{ name: 'x', ok: false, error: 'таблица users пуста' }], error: undefined });
    await startVerify(deps(), 'main', 'admin').done;
    expect(db.prepare('SELECT verify_ok, verify_detail FROM backups WHERE id = ?').get(id)).toMatchObject({ verify_ok: 0, verify_detail: expect.stringContaining('users пуста') });
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.verify'").get()).toEqual({ status: 'failed' });
  });
  it('обрыв терминала: исход неизвестен, отметки нет', async () => {
    const id = addCopy();
    handler = () => new Error('connection reset');
    await startVerify(deps(), 'main', 'admin').done;
    expect(db.prepare('SELECT verify_ok FROM backups WHERE id = ?').get(id)).toEqual({ verify_ok: null });
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.verify'").get()).toEqual({ status: 'unknown' });
    expect(formatMessage('backup.verify', JSON.parse(queued().at(-1)!.payload))).toContain('неизвестен');
  });
  it('роль добавлена после копии: в задании только роли копии', async () => {
    const id = addCopy({ roles: ['test-bpanel.bpanel'] });
    // роль, появившаяся на сервере позже копии: её дампа в архиве нет
    const mods = join(dir, 'modules');
    cpSync(join(fixtures, 'backup-modules'), mods, { recursive: true });
    appendFileSync(join(mods, 'test-bpanel', 'module.yaml'), '\n  other:\n    backup:\n      postgres:\n        - {name: db, container: other-db, database: app, user: app}\n');
    registry = loadModules(mods);
    const t = topo();
    t.servers[0].roles.push('other');
    setApplied(t);
    handler = () => ({ ok: true, checks: [{ name: 'test-bpanel.bpanel.db', ok: true }] });
    await startVerify(deps(), 'main', 'admin').done;
    expect((calls[0].job?.postgres as { name: string }[]).map((x) => x.name)).toEqual(['test-bpanel.bpanel.db']);
    expect(db.prepare('SELECT verify_ok FROM backups WHERE id = ?').get(id)).toEqual({ verify_ok: 1 });
  });
  it('роль копии снята с сервера: не ok, названа непроверенная роль', async () => {
    const id = addCopy({ roles: ['test-bpanel.bpanel', 'test-bpanel.gone'] });
    handler = () => ({ ok: true, checks: [{ name: 'test-bpanel.bpanel.db', ok: true }] });
    await startVerify(deps(), 'main', 'admin').done;
    expect(db.prepare('SELECT verify_ok, verify_detail FROM backups WHERE id = ?').get(id)).toEqual({ verify_ok: 0, verify_detail: expect.stringContaining('не проверены роли test-bpanel.gone') });
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.verify'").get()).toEqual({ status: 'failed' });
  });
  it('нет копий или нет ключа: отказ до запуска', () => {
    expect(() => startVerify(deps(), 'main', 'a')).toThrow(/нет копий/);
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
    expect(() => startVerify(deps(), 'main', 'a')).toThrow(/нет ключа/);
  });
  it('состояние: ok, stale (35 дней), failed, never; предупреждения Обзора', () => {
    const day = 86_400_000;
    expect(verifyState({ verified_at: new Date(NOW.getTime() - 3 * day).toISOString(), verify_ok: 1 }, NOW)).toBe('ok');
    expect(verifyState({ verified_at: new Date(NOW.getTime() - 36 * day).toISOString(), verify_ok: 1 }, NOW)).toBe('stale');
    expect(verifyState({ verified_at: NOW.toISOString(), verify_ok: 0 }, NOW)).toBe('failed');
    expect(verifyState({ verified_at: null, verify_ok: null }, NOW)).toBe('never');
    addCopy({ created_at: new Date(NOW.getTime() - 40 * day).toISOString() });
    const codes = () => backupWarnings({ db, registry, now: () => NOW }).map((w) => `${w.code}${w.server ? ':' + w.server : ''}`);
    expect(codes()).toEqual(['single_external', 'stale:main', 'not_verified:main']);
    db.prepare('UPDATE backups SET verified_at = ?, verify_ok = 1').run(new Date(NOW.getTime() - day).toISOString());
    expect(codes()).toEqual(['single_external', 'stale:main']);
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
    expect(codes()).toContain('no_key');
  });
  describe('копий давно нет: два пропуска расписания подряд', () => {
    const DAY = 86_400_000;
    const HOUR = 3_600_000;
    const at = (ms: number) => new Date(new Date(2026, 11, 14, 3, 0, 5).getTime() + ms); // понедельник, 3:00
    const stale = (now: Date) => backupWarnings({ db, registry, now: () => now }).filter((w) => w.code === 'stale').map((w) => w.message);
    const schedule = (cron: string) => { const t = topo(); t.backups = { ...t.backups, schedule: cron }; setApplied(t); };
    const copyAt = (d: Date) => db.prepare('UPDATE backups SET created_at = ? WHERE id = ?').run(d.toISOString(), addCopy());
    const attempt = (d: Date) => db.prepare("INSERT INTO procedures (kind, status, started_at, author, details) VALUES ('backup.run', 'failed', ?, 'scheduler', ?)").run(d.toISOString(), JSON.stringify({ server: 'main', level: 'daily' }));

    it('ежедневное: один пропуск молчит, второй предупреждает после запаса на саму копию', () => {
      copyAt(at(0));
      expect(stale(at(1.5 * DAY))).toEqual([]);
      expect(stale(at(2 * DAY + HOUR))).toEqual([]);
      expect(stale(at(2 * DAY + 3 * HOUR))).toEqual([expect.stringContaining('main')]);
    });
    it('еженедельное: срок считается по расписанию', () => {
      schedule('0 3 * * 1');
      copyAt(at(0));
      expect(stale(at(10 * DAY))).toEqual([]);
      expect(stale(at(14 * DAY + 3 * HOUR))).toHaveLength(1);
    });
    it('копий нет совсем: отсчёт от первой попытки, новый сервер молчит', () => {
      expect(stale(at(30 * DAY))).toEqual([]);
      attempt(at(0));
      expect(stale(at(3 * HOUR))).toEqual([]);
      expect(stale(at(DAY + 3 * HOUR))).toEqual(['сервера main', 'контроллера'].map((x) => expect.stringContaining(`У ${x} нет ни одной копии`)));
    });
  });
  it('ключа нет и серверов с backup нет: предупреждение о ключе остаётся', () => {
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
    db.prepare("DELETE FROM drafts WHERE id = 'applied'").run();
    expect(backupWarnings({ db, registry, now: () => NOW }).map((x) => x.code)).toEqual(['no_key']);
    db.prepare("DELETE FROM settings WHERE key = 'telegram.chat_id'").run();
    expect(backupWarnings({ db, registry, now: () => NOW }).map((x) => x.code)).toEqual(['no_key', 'no_telegram']);
  });
});

describe('копия по расписанию при занятом сервере', () => {
  it.each([
    ['идёт проверка копии', async () => startVerify(deps(), 'main', 'a').done],
    ['идёт восстановление', async (id: number) => (await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'skip' }, 'a')).done],
  ])('%s: отказ в журнале и в очереди', async (why, start) => {
    const id = addCopy();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    handler = async (server, job) => {
      if (server === 'main' && job.mode !== 'run') await gate;
      return { ok: true };
    };
    const op = start(id);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await runScheduledBackups(deps(), NOW);
    const errors = (db.prepare("SELECT error FROM procedures WHERE kind = 'backup.run' AND status = 'failed'").all() as { error: string }[]).map((x) => x.error);
    release();
    await op;
    expect(errors).toContain(`на сервере "main" ${why}, копия не запущена`);
    expect(db.prepare("SELECT count(*) n FROM notify_queue WHERE kind = 'backup.failed' AND payload LIKE ?").get(`%${why}%`)).not.toEqual({ n: 0 });
  });
});

describe('восстановление', () => {
  it('план на том же сервере: роли, остановка, замена, предупреждения', async () => {
    const id = addCopy();
    const p = await planRestore(deps(), { kind: 'backup', id });
    expect(p).toMatchObject({ target: 'main', transfer: false, roles: ['test-bpanel.bpanel'], pre_restore: 'required' });
    expect(p.replaced.postgres).toEqual(['test-bpanel.bpanel.db']);
    expect(p.warnings.join(' ')).toContain('пропадут');
    expect(JSON.stringify(p)).not.toContain(privateKey);
  });
  it('принятая установка на соседнем сервере восстановлению не мешает', async () => {
    const t = topo();
    t.servers[1].adopted = [{ project: 'p', run_directory: '/opt/p', files: ['docker-compose.yml'], level: 'observe', roles: { bpanel: { containers: ['ab'] } } }];
    setApplied(t);
    expect(await planRestore(deps(), { kind: 'backup', id: addCopy() })).toMatchObject({ target: 'main' });
  });
  it('другой сервер с теми же ролями: перенос; нет ролей на цели: отказ; нет роли backup: отказ', async () => {
    const id = addCopy({ roles: ['test-bpanel.bpanel'] });
    expect(await planRestore(deps(), { kind: 'backup', id }, 'sub')).toMatchObject({ target: 'sub', transfer: true });
    const moved = addCopy({ file: 'main-svc-daily-20261216T030000Z.tar.gz.age', roles: ['test-bpanel.other'] });
    await expect(planRestore(deps(), { kind: 'backup', id: moved }, 'sub')).rejects.toMatchObject({ code: 'roles_missing' });
    await expect(planRestore(deps(), { kind: 'backup', id }, 'bare')).rejects.toMatchObject({ code: 'no_backup_role' });
  });
  it('файл, забранный в Orbit с сервера без ролей (перенос): роли из записи копии', async () => {
    const file = 'gone-svc-daily-20261217T030000Z.tar.gz.age';
    addCopy({ server: 'gone', file, roles: ['test-bpanel.bpanel'] });
    const tid = Number(db.prepare("INSERT INTO transfers (file, scope, source, sha256, bytes, created_at) VALUES (?, 'service', 'gone', 'x', 1, ?)").run(file, new Date().toISOString()).lastInsertRowid);
    expect(await planRestore(deps(), { kind: 'transfer', id: tid }, 'sub')).toMatchObject({ target: 'sub', roles: ['test-bpanel.bpanel'] });
  });
  it('копия из прежнего каталога: restore берёт dir копии, pre_restore не удаляет её ротацией', async () => {
    const id = addCopy();
    setApplied({ ...topo(), backups: { local_dir: '/srv/bk' } });
    handler = (_s, job) => (job.mode === 'run' ? { ok: true, file: 'main-svc-pre_restore-20261217T060000Z.tar.gz.age', bytes: 1, sha256: 'b'.repeat(64) } : { ok: true, files: [] });
    calls.length = 0;
    const { done } = await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'required' }, 'a');
    await done;
    expect(calls.map((c) => c.job!.mode)).toEqual(['run', 'restore']);
    expect(calls[0].job!.file).toBe(FILE);
    expect(calls[0].command).toContain("'/srv/bk:/archive'");
    expect(calls[1].command).toContain("'/var/backups/orbit:/archive'");
  });
  it('нет ключа, копия контроллера: отказ', async () => {
    const id = addCopy();
    rmSync(join(dir, KEY_FILE));
    await expect(planRestore(deps(), { kind: 'backup', id })).rejects.toMatchObject({ code: 'no_key' });
    db.prepare("UPDATE backups SET scope = 'controller'").run();
    await expect(planRestore(deps(), { kind: 'backup', id })).rejects.toMatchObject({ code: 'controller_scope' });
  });
  it('маршрут: без confirm план, без confirm_dangerous 400, с обоими запуск', async () => {
    const id = addCopy();
    handler = (server, job) => (job.mode === 'run' ? { ok: true, file: `${server}-svc-pre_restore-20261217T060000Z.tar.gz.age`, bytes: 5, sha256: 'a'.repeat(64) } : { ok: true, files: [{ name: 'f', same: false }] });
    const a = Fastify();
    a.addHook('onRequest', async (r) => { r.session = { username: 'admin', jwt: 'j', checkedAt: 0 }; });
    registerRestore(a, deps());
    const post = (body: object) => a.inject({ method: 'POST', url: `/api/backups/${id}/restore`, payload: body });
    const shown = (await post({})).json<{ plan: { hash: string } }>();
    expect(shown).toMatchObject({ plan: { target: 'main' }, needs_confirm: ['confirm', 'hash', 'confirm_dangerous'] });
    const { hash } = shown.plan;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await post({ confirm: true, confirm_dangerous: true })).statusCode).toBe(400); // без hash
    expect((await post({ confirm: true, confirm_dangerous: true, hash: 'f'.repeat(64) })).statusCode).toBe(409); // план устарел
    expect((await post({ confirm: true, hash })).statusCode).toBe(400);
    expect(calls).toHaveLength(0);
    const r = await post({ confirm: true, confirm_dangerous: true, hash });
    expect(r.statusCode).toBe(202);
    await vi.waitFor(() => expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.restore'").get()).toEqual({ status: 'succeeded' }));
    expect(calls.map((c) => c.job?.mode)).toEqual(['run', 'restore']);
    expect(calls[0].job?.level).toBe('pre_restore');
    expect(calls[1].job?.stop).toEqual([]);
  });
  it('замок цели держится всю процедуру: бэкап и операции не берут его повторно, после конца замок свободен', async () => {
    const id = addCopy();
    const busyAt: Record<string, boolean> = {};
    handler = (_s, job) => {
      busyAt[String(job.mode)] = isBusy('main');
      return job.mode === 'run' ? { ok: true, file: 'main-svc-pre_restore-20261217T060000Z.tar.gz.age', bytes: 5, sha256: 'a'.repeat(64) } : { ok: true, files: [] };
    };
    const { done } = await startRestore(deps({ health: async () => ({ ok: !isBusy('x') && isBusy('main'), detail: 'замок не держится на health' }) }), { kind: 'backup', id }, { preRestore: 'required' }, 'admin');
    expect(isBusy('main')).toBe(true);
    await expect(startRestore(deps(), { kind: 'backup', id }, { preRestore: 'skip' }, 'admin')).rejects.toMatchObject({ code: 'busy' });
    await done;
    expect(busyAt).toEqual({ run: true, restore: true });
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.restore'").get()).toEqual({ status: 'succeeded' });
    expect(isBusy('main')).toBe(false);
  });
  it('роли отката: только роли модуля, соседние роли сервера не затрагиваются', async () => {
    const id = addCopy({ roles: ['test-bpanel.bpanel', 'test-bpanel.other'] });
    await expect(planRestore(deps(), { kind: 'backup', id }, undefined, 'skip')).rejects.toMatchObject({ code: 'roles_missing' });
    const p = await planRestore(deps(), { kind: 'backup', id }, undefined, 'skip', ['test-bpanel.bpanel']);
    expect(p.roles).toEqual(['test-bpanel.bpanel']);
    await expect(planRestore(deps(), { kind: 'backup', id }, undefined, 'skip', ['x.y'])).rejects.toMatchObject({ code: 'no_roles' });
    expect(p.files_replaced).toEqual(['test-bpanel.bpanel.data_conf.json']);
    expect(p.files_compared).toEqual(['test-bpanel.bpanel.env']);
    const copy = addCopy({ file: 'main-svc-daily-20261216T030000Z.tar.gz.age', roles: ['test-bpanel.bpanel', 'test-bpanel.other'] });
    await (await startRestore(deps(), { kind: 'backup', id: copy }, { preRestore: 'skip', roles: ['test-bpanel.bpanel'], noStart: true }, 'admin')).done;
    expect(calls.map((c) => c.job?.no_start)).toEqual([true]);
    expect(calls[0].job?.postgres).toHaveLength(1);
  });
  it('finish заменяет health: сбой finish = процедура failed; успех = succeeded', async () => {
    const id = addCopy();
    const health = vi.fn(async () => ({ ok: true, detail: '' }));
    await (await startRestore(deps({ health }), { kind: 'backup', id }, { preRestore: 'skip', finish: async () => ({ ok: false, detail: 'выкатка старого образа не удалась' }) }, 'admin')).done;
    expect(health).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.restore'").get()).toMatchObject({ status: 'failed', error: expect.stringContaining('выкатка старого образа') });
  });
  it('transfer-файл копии самой цели: перенос не нужен, пока копия не удалена ротацией', async () => {
    const id = addCopy();
    await receiveFile(deps(), Readable.from([DATA]), FILE, 'main');
    const tid = (db.prepare('SELECT id FROM transfers').get() as { id: number }).id;
    expect(await planRestore(deps(), { kind: 'transfer', id: tid })).toMatchObject({ target: 'main', transfer: false });
    expect(await planRestore(deps(), { kind: 'transfer', id: tid }, 'sub')).toMatchObject({ transfer: true });
    db.prepare('UPDATE backups SET deleted_at = ? WHERE id = ?').run('2026-12-17T00:00:00Z', id);
    expect(await planRestore(deps(), { kind: 'transfer', id: tid })).toMatchObject({ target: 'main', transfer: true });
  });
  it('копия контроллера без данных сервисов забирается в Orbit, а проверка на нём отказывает', () => {
    setApplied({ ...topo(), servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller'] }] });
    expect(buildOp(deps(), { server: 'main', mode: 'put', file: FILE }, { transfer: 'https://orbit.example.com/api/backup/upload/' + 'A'.repeat(43) }).job).toMatchObject({ mode: 'put', volumes: [], files: [] });
    expect(() => buildOp(deps(), { server: 'main', mode: 'verify', file: FILE }, { key: 'https://orbit.example.com/api/backup/key/' + 'A'.repeat(43) })).toThrow('нет данных сервисов');
  });
  it('перенесённый файл удаляется с цели только после успеха и только если его создал перенос', async () => {
    const id = addCopy();
    const flow = (getResult: Record<string, unknown>) => async (server: string, job: Record<string, unknown>) => {
      if (job.mode === 'put') { await receiveFile(deps(), Readable.from([DATA]), FILE, server); return { ok: true }; }
      if (job.mode === 'get') return getResult as { ok: boolean };
      if (job.mode === 'run') return { ok: true, file: `${server}-svc-pre_restore-20261217T060000Z.tar.gz.age`, bytes: 5, sha256: 'a'.repeat(64) };
      return { ok: true, files: [] };
    };
    const go = async () => (await startRestore(deps(), { kind: 'backup', id }, { server: 'sub', preRestore: 'skip' }, 'admin')).done;
    // создан переносом + успех: удаляем на цели (sub), не на источнике
    handler = flow({ ok: true, file: FILE, sha256: SHA });
    await go();
    expect(rms.map((r) => r.server)).toEqual(['sub']);
    expect(rms[0].command).toContain(FILE);
    // файл уже был на цели с тем же содержимым: восстанавливаем из него и не удаляем
    rms.length = 0;
    handler = flow({ ok: false, exists: true, file: FILE, sha256: SHA, error: 'файл уже есть' });
    await go();
    expect(rms).toEqual([]);
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.restore' ORDER BY id DESC").get()).toEqual({ status: 'succeeded' });
    expect(calls.at(-1)?.job?.mode).toBe('restore');
    // файл с таким именем, но другим содержимым: отказ, ничего не удаляем и не восстанавливаем
    calls.length = 0;
    handler = flow({ ok: false, exists: true, file: FILE, sha256: 'c'.repeat(64), error: 'файл уже есть' });
    await go();
    expect(rms).toEqual([]);
    expect(calls.some((c) => c.job?.mode === 'restore')).toBe(false);
    expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.restore' ORDER BY id DESC").get()).toMatchObject({ status: 'failed', error: expect.stringContaining('другим содержимым') });
    // сбой восстановления: перенесённый файл остаётся (нужен для повтора)
    handler = (s, j) => (j.mode === 'restore' ? { ok: false, error: 'pg_restore' } : (flow({ ok: true, file: FILE, sha256: SHA }))(s, j));
    await go();
    expect(rms).toEqual([]);
    // повтор: файл остался от прошлой попытки (тот же sha256), после успеха он удаляется как созданный переносом
    handler = flow({ ok: false, exists: true, file: FILE, sha256: SHA, error: 'файл уже есть' });
    await go();
    expect(rms.map((r) => r.server)).toEqual(['sub']);
    // и больше не считается нашим
    rms.length = 0;
    await go();
    expect(rms).toEqual([]);
  });
  it('битый файл (sha256 не совпал) удаляется с цели', async () => {
    const id = addCopy();
    handler = async (server, job) => {
      if (job.mode === 'put') { await receiveFile(deps(), Readable.from([DATA]), FILE, server); return { ok: true }; }
      return { ok: true, file: FILE, sha256: 'b'.repeat(64) };
    };
    await (await startRestore(deps(), { kind: 'backup', id }, { server: 'sub', preRestore: 'skip' }, 'admin')).done;
    expect(rms.map((r) => r.server)).toEqual(['sub']);
  });
  it('на другой сервер: pull с источника, push на цель, затем pre_restore и restore; перенесённая копия убирается', async () => {
    const id = addCopy();
    handler = async (server, job) => {
      if (job.mode === 'put') {
        await receiveFile(deps(), Readable.from([DATA]), FILE, server);
        return { ok: true };
      }
      if (job.mode === 'get') return { ok: true, file: FILE, sha256: SHA };
      if (job.mode === 'run') return { ok: true, file: `${server}-svc-pre_restore-20261217T060000Z.tar.gz.age`, bytes: 5, sha256: 'a'.repeat(64) };
      return { ok: true, files: [] };
    };
    const { done } = await startRestore(deps(), { kind: 'backup', id }, { server: 'sub', preRestore: 'required' }, 'admin');
    await done;
    expect(calls.map((c) => `${c.server}:${c.job?.mode}`)).toEqual(['main:put', 'sub:get', 'sub:run', 'sub:restore']);
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.restore'").get()).toEqual({ status: 'succeeded' });
  });
  it('неверный sha256 на цели: восстановление не начинается', async () => {
    const id = addCopy();
    handler = async (server, job) => {
      if (job.mode === 'put') { await receiveFile(deps(), Readable.from([DATA]), FILE, server); return { ok: true }; }
      return { ok: true, file: FILE, sha256: 'b'.repeat(64) };
    };
    await (await startRestore(deps(), { kind: 'backup', id }, { server: 'sub', preRestore: 'required' }, 'admin')).done;
    expect(calls.some((c) => c.job?.mode === 'restore')).toBe(false);
    expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.restore'").get()).toMatchObject({ status: 'failed', error: expect.stringContaining('sha256') });
  });
  it('обрыв терминала на restore: исход неизвестен, уведомление; сбой pre_restore останавливает, режим try продолжает', async () => {
    const id = addCopy();
    handler = (_s, job) => (job.mode === 'run' ? { ok: true, file: 'main-svc-pre_restore-20261217T060000Z.tar.gz.age', bytes: 5, sha256: 'a'.repeat(64) } : new Error('socket hang up'));
    await (await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'required' }, 'admin')).done;
    expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.restore'").get()).toMatchObject({ status: 'unknown', error: expect.stringContaining('исход неизвестен') });
    expect(formatMessage('backup.restore', JSON.parse((db.prepare("SELECT payload FROM notify_queue WHERE kind = 'backup.restore'").get() as { payload: string }).payload))).toContain('неизвестен');

    calls.length = 0;
    handler = (_s, job) => (job.mode === 'run' ? { ok: false, error: 'нет контейнеров' } : { ok: true, files: [] });
    await (await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'required' }, 'admin')).done;
    expect(calls.map((c) => c.job?.mode)).toEqual(['run']);
    calls.length = 0;
    await (await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'try' }, 'admin')).done;
    expect(calls.map((c) => c.job?.mode)).toEqual(['run', 'restore']);
  });
  it('окно обслуживания: открыто на restore и health, закрыто после успеха и сбоя; откат обновления своё не открывает', async () => {
    const id = addCopy();
    const windows = () => (db.prepare('SELECT scope, duration_minutes FROM maintenance_windows').all() as { scope: string; duration_minutes: number }[]).map((w) => ({ ...w }));
    const open = [{ scope: '["service:main:test-bpanel.bpanel"]', duration_minutes: 90 }];
    const seen: Record<string, unknown> = {};
    handler = (_s, job) => {
      seen[String(job.mode)] = windows();
      return job.mode === 'run' ? { ok: true, file: 'main-svc-pre_restore-20261217T060000Z.tar.gz.age', bytes: 5, sha256: 'a'.repeat(64) } : { ok: true, files: [] };
    };
    const health = (ok: boolean) => async () => { seen.health = windows(); return { ok, detail: 'x' }; };
    for (const ok of [true, false]) {
      await (await startRestore(deps({ health: health(ok) }), { kind: 'backup', id }, { preRestore: 'required' }, 'admin')).done;
      expect(seen).toEqual({ run: [], restore: open, health: open });
      expect(windows()).toEqual([]);
    }
    await (await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'skip', finish: health(true) }, 'admin')).done;
    expect(seen).toMatchObject({ restore: [], health: [] });
  });
  it('перезапуск Orbit посреди восстановления закрывает его окно', async () => {
    const id = addCopy();
    handler = (_s, job) => (job.mode === 'run' ? { ok: true, file: 'main-svc-pre_restore-20261217T060000Z.tar.gz.age', bytes: 5, sha256: 'a'.repeat(64) } : { ok: true, files: [] });
    const gate: { open?: () => void } = {};
    const health = () => new Promise<{ ok: boolean; detail: string }>((r) => { gate.open = () => r({ ok: true, detail: '' }); });
    const { done } = await startRestore(deps({ health }), { kind: 'backup', id }, { preRestore: 'skip' }, 'admin');
    await vi.waitFor(() => expect(gate.open).toBeTypeOf('function'));
    markInterruptedProcedures(db);
    expect(db.prepare('SELECT COUNT(*) AS n FROM maintenance_windows').get()).toEqual({ n: 0 });
    gate.open!();
    await done;
  });
  it('health не прошёл: процедура failed', async () => {
    const id = addCopy();
    await (await startRestore(deps({ health: async () => ({ ok: false, detail: 'RestartCount растёт' }) }), { kind: 'backup', id }, { preRestore: 'skip' }, 'admin')).done;
    expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.restore'").get()).toMatchObject({ status: 'failed', error: expect.stringContaining('RestartCount') });
  });
});

describe('операции, меняющие серверы, не идут одновременно', () => {
  /** Чем отвечает каждый вход: null = не отказал из-за другой операции. */
  const tryApply = async () => {
    const app = Fastify();
    app.addHook('onRequest', async (r) => { (r as { session?: object }).session = { jwt: 'j', username: 'admin' }; });
    registerPlan(app, db, registry, () => ({}) as never);
    const r = await app.inject({ method: 'POST', url: '/api/apply', payload: { hash: 'x' } });
    await app.close();
    return r.statusCode === 409 ? (r.json() as { message: string }).message : null;
  };
  const text = (p: () => unknown) => Promise.resolve().then(p).then(() => null, (e: unknown) => ((e as { code?: string }).code === 'busy' ? (e as Error).message : null));
  const tryModule = () => text(() => claimModule(db, 'm')());
  const tryController = () => text(() => startControllerUpdate({ db, config: {} } as never, {} as never, 'admin'));
  const tryServers = () => text(() => updateServers({ db, client: { getVersion: async () => { throw new Error('down'); } } } as never, 'admin'));
  const tryRestore = async () => {
    const id = addCopy({ file: 'main-svc-daily-20261215T030000Z.tar.gz.age' });
    return text(async () => (await startRestore(deps(), { kind: 'backup', id }, { preRestore: 'skip' }, 'admin')).done);
  };
  /** Держит команду на сервере до open(). */
  const gate = () => {
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    handler = async () => (await wait, { ok: true, file: FILE, bytes: 5, sha256: 'a'.repeat(64), files: [] });
    return open;
  };

  it('идёт восстановление: применение, обновления модуля, контроллера и серверов отказывают, после него доступны', async () => {
    const open = gate();
    const { done } = await startRestore(deps(), { kind: 'backup', id: addCopy() }, { preRestore: 'skip' }, 'admin');
    for (const attempt of [tryApply, tryModule, tryController, tryServers]) expect(await attempt(), attempt.name).toContain('восстановление');
    open();
    await done;
    for (const attempt of [tryApply, tryModule, tryServers]) expect(await attempt(), attempt.name).toBeNull();
  });
  it('восстановление (в том числе откат обновления) отказывает во время применения и любого обновления, на сервер ничего не уходит', async () => {
    applyLock.running = true;
    try { expect(await tryRestore()).toContain('применение'); } finally { applyLock.running = false; }
    const release = claimModule(db, 'm');
    try { expect(await tryRestore()).toContain('обновление модуля'); } finally { release(); }
    setSetting(db, 'controller.upgrade_pending', JSON.stringify({ procedure_id: 1 }));
    expect(await tryRestore()).toContain('обновление контроллера');
    db.prepare("DELETE FROM settings WHERE key = 'controller.upgrade_pending'").run();
    expect(calls).toEqual([]);
    expect(isBusy('main')).toBe(false);
    expect(await tryRestore()).toBeNull();
  });
  it('идёт обновление серверов: применение, обновление модуля и восстановление отказывают', async () => {
    let fail!: (e: Error) => void;
    const running = updateServers({ db, client: { getVersion: () => new Promise((_, no) => (fail = no)) } } as never, 'admin').catch(() => null);
    try {
      for (const attempt of [tryApply, tryModule, tryRestore]) expect(await attempt(), attempt.name).toContain('обновление серверов');
    } finally {
      fail(new Error('down'));
      await running;
    }
  });
  it('обновление серверов не начинается во время применения и обновления модуля', async () => {
    applyLock.running = true;
    try { expect(await tryServers()).toContain('применение'); } finally { applyLock.running = false; }
    const release = claimModule(db, 'm');
    try { expect(await tryServers()).toContain('обновление модуля'); } finally { release(); }
  });
  it('обычный бэкап: контроллер и серверы не обновляются (перезапуск оборвал бы копию), применение разрешено', async () => {
    const open = gate();
    const { done } = startBackup(deps(), 'main', 'manual', 'admin');
    expect(await tryController()).toContain('бэкап');
    expect(await tryServers()).toContain('бэкап');
    expect(await tryApply()).toBeNull();
    open();
    await done;
  });
});
