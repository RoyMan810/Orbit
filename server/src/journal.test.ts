import { copyFileSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate, openDb } from './db/index.ts';
import { addRevision, finishProcedure, listJournal, markInterruptedProcedures, startProcedure } from './journal.ts';
import { komodoStub, loginCookie } from '../test/auth.ts';

const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

describe('migrate', () => {
  it('применяет миграции на чистой БД и повторный запуск ничего не делает', () => {
    const db = openDb(':memory:');
    expect(version(db)).toBe(20);
    migrate(db);
    expect(version(db)).toBe(20);
    expect(listJournal(db)).toEqual({ revisions: [], procedures: [] });
  });

  it('ошибка в миграции откатывает её и не повышает user_version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-mig-'));
    writeFileSync(join(dir, '0001_ok.sql'), 'CREATE TABLE a (x);');
    writeFileSync(join(dir, '0002_bad.sql'), 'CREATE TABLE b (x); INSERT INTO nope VALUES (1);');
    const db = new DatabaseSync(':memory:');
    expect(() => migrate(db, dir)).toThrow(/0002_bad\.sql/);
    expect(version(db)).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get()).toBeUndefined();
  });
});

describe('migrate: окна администратора (0016)', () => {
  it('отмечает только окно, чьё начало совпадает с записью журнала', () => {
    const src = join(import.meta.dirname, '../migrations');
    const dir = mkdtempSync(join(tmpdir(), 'orbit-mig-'));
    for (const f of readdirSync(src).filter((n) => n < '0016')) copyFileSync(join(src, f), join(dir, f));
    const db = openDb(':memory:', dir);
    const window = db.prepare('INSERT INTO maintenance_windows (id, title, starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, ?, ?, 5, ?, ?, ?)');
    window.run(1, 'моё', '2026-01-01T00:00:00.000Z', 'none', '[]', '');
    // id 2 раньше принадлежал окну администратора, теперь это окно процедуры
    window.run(2, 'Обновление', '2026-02-02T00:00:00.000Z', 'none', '[]', '');
    const revision = db.prepare('INSERT INTO revisions (created_at, author, summary, diff) VALUES (?, ?, ?, ?)');
    for (const id of [1, 2]) revision.run('', 'admin', `Окно обслуживания #${id} добавлено`, JSON.stringify({ window: { id, starts_at: '2026-01-01T00:00:00.000Z' } }));
    migrate(db);
    expect(db.prepare('SELECT admin FROM maintenance_windows ORDER BY id').all().map((r) => r.admin)).toEqual([1, 0]);
  });
});

describe('migrate: база версии 6', () => {
  it('получает point_status и firewall_apply, которых не было в 0006', () => {
    const src = join(import.meta.dirname, '../migrations');
    const dir = mkdtempSync(join(tmpdir(), 'orbit-mig-'));
    for (const f of readdirSync(src).filter((n) => n < '0007')) copyFileSync(join(src, f), join(dir, f));
    const db = new DatabaseSync(':memory:');
    migrate(db, dir);
    expect(version(db)).toBe(6);
    const has = (t: string) => db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(t);
    expect(has('point_status')).toBeUndefined();
    migrate(db);
    expect(version(db)).toBe(20);
    expect(has('point_status')).toBeTruthy();
    expect(has('firewall_apply')).toBeTruthy();
  });
});

describe('migrate: защита версий', () => {
  it('0018: удалённая настройка бота убирается из сохранённых топологий, остальное не меняется', () => {
    const db = openDb(':memory:');
    // откат схем 0019 и 0020, чтобы они применились заново: заодно проверяется база с уже открытыми инцидентами
    db.exec('ALTER TABLE signals DROP COLUMN level; ALTER TABLE signals DROP COLUMN alert_id; ALTER TABLE incidents DROP COLUMN level; DROP TABLE observed');
    const inc = db.prepare("INSERT INTO incidents (object, state, cause_check, title, started_at, opened_at) VALUES (?, ?, 'c', 't', 'x', 'x')");
    inc.run('resource:n1:mem', 'open');
    inc.run('resource:n1:cpu', 'closed');
    inc.run('server:n1', 'open');
    db.exec('PRAGMA user_version = 17');
    const ins = db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, 'a', 'x')");
    ins.run('topology', '{"modules":{"bedolaga":{"config":{"builtin_backup":true,"x":1}}}}');
    ins.run('applied', '{"modules":{}}');
    migrate(db);
    expect(db.prepare('SELECT id, body FROM drafts ORDER BY id').all()).toEqual([
      { id: 'applied', body: '{"modules":{}}' }, { id: 'topology', body: '{"modules":{"bedolaga":{"config":{"x":1}}}}' },
    ]);
    expect(db.prepare('SELECT level FROM incidents ORDER BY id').all().map((r) => r.level)).toEqual(['warning', null, null]);
  });
  it('user_version новее миграций -> ошибка', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 99');
    expect(() => migrate(db)).toThrow(/новее/);
  });
  it('повтор и пропуск номеров -> ошибка', () => {
    for (const names of [['0001_a.sql', '0001_b.sql'], ['0001_a.sql', '0003_c.sql']]) {
      const dir = mkdtempSync(join(tmpdir(), 'orbit-mig-'));
      for (const n of names) writeFileSync(join(dir, n), 'SELECT 1;');
      expect(() => migrate(new DatabaseSync(':memory:'), dir)).toThrow(/подряд/);
    }
  });
});

describe('journal', () => {
  it('finishProcedure не переписывает не-running; unknown без finished_at', () => {
    const db = openDb(':memory:');
    const a = startProcedure(db, 'deploy', 'admin');
    expect(finishProcedure(db, a, 'unknown')).toBe(true);
    expect(listJournal(db).procedures[0]).toMatchObject({ status: 'unknown', finished_at: null });
    expect(finishProcedure(db, a, 'succeeded')).toBe(false);
    expect(listJournal(db).procedures[0].status).toBe('unknown');
  });

  it('running -> unknown при старте, завершённые не трогаются', () => {
    const db = openDb(':memory:');
    const a = startProcedure(db, 'deploy', 'admin');
    const b = startProcedure(db, 'backup', 'admin');
    finishProcedure(db, b, 'succeeded');
    expect(markInterruptedProcedures(db)).toBe(1);
    const byId = Object.fromEntries(listJournal(db).procedures.map((p) => [p.id, p.status]));
    expect(byId).toEqual({ [a]: 'unknown', [b]: 'succeeded' });
  });

  it('GET /api/journal', async () => {
    const db = openDb(':memory:');
    addRevision(db, 'admin', 'first', { a: 1 });
    startProcedure(db, 'deploy', 'admin');
    const app = await buildApp({ ...loadConfig({ KOMODO_URL: 'https://k.test' }), consoleDir: tmpdir() }, db, komodoStub());
    const login = await loginCookie(app, 'a');
    const cookies = { orbit_session: login.slice('orbit_session='.length) };
    const res = await app.inject({ url: '/api/journal', cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json().revisions[0].summary).toBe('first');
    // план в details занимает мегабайты, а список его не показывает
    expect(Object.keys(res.json().procedures[0]).sort()).toEqual(['author', 'error', 'finished_at', 'id', 'kind', 'started_at', 'status']);
    // процедура была running до buildApp, теперь исход неизвестен
    expect(res.json().procedures[0].status).toBe('unknown');
    const one = await app.inject({ url: `/api/procedures/${res.json().procedures[0].id}`, cookies });
    expect(one.json()).toMatchObject({ status: 'unknown' });
    expect((await app.inject({ url: '/api/procedures/99999', cookies })).statusCode).toBe(404);
    await app.close();
  });
});
