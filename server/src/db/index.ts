import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const defaultMigrationsDir = resolve(import.meta.dirname, '../../migrations');

// Применяет NNNN_name.sql с номером больше PRAGMA user_version; каждая в своей транзакции.
export function migrate(db: Db, dir = defaultMigrationsDir): void {
  const files = readdirSync(dir).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (const file of files) {
    const version = Number(file.slice(0, 4));
    if (version <= current) continue;
    db.exec('BEGIN');
    try {
      db.exec(readFileSync(join(dir, file), 'utf8'));
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`миграция ${file} не применена: ${(err as Error).message}`, { cause: err });
    }
  }
}

// Открывает orbit.db в dataDir (или ':memory:') и применяет миграции.
export function openDb(dataDir: string, migrationsDir?: string): Db {
  if (dataDir !== ':memory:') mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dataDir === ':memory:' ? dataDir : join(dataDir, 'orbit.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON');
  migrate(db, migrationsDir);
  return db;
}
