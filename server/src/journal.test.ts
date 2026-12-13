import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate, openDb } from './db/index.ts';
import { addRevision, finishProcedure, listJournal, markInterruptedProcedures, startProcedure } from './journal.ts';

const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

describe('migrate', () => {
  it('применяет миграции на чистой БД и повторный запуск ничего не делает', () => {
    const db = openDb(':memory:');
    expect(version(db)).toBe(1);
    migrate(db);
    expect(version(db)).toBe(1);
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

describe('journal', () => {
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
    const app = await buildApp({ ...loadConfig({}), consoleDir: tmpdir() }, db);
    const res = await app.inject('/api/journal');
    expect(res.statusCode).toBe(200);
    expect(res.json().revisions[0].summary).toBe('first');
    // процедура была running до buildApp, теперь исход неизвестен
    expect(res.json().procedures[0].status).toBe('unknown');
    await app.close();
  });
});
