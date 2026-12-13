import type { Db } from './db/index.ts';

export interface Revision {
  id: number;
  created_at: string;
  author: string;
  summary: string;
  diff: string;
}

export interface Procedure {
  id: number;
  kind: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown';
  started_at: string;
  finished_at: string | null;
  author: string;
  details: string;
  error: string | null;
}

const now = () => new Date().toISOString();

export function addRevision(db: Db, author: string, summary: string, diff: unknown = {}): number {
  const r = db
    .prepare('INSERT INTO revisions (created_at, author, summary, diff) VALUES (?, ?, ?, ?)')
    .run(now(), author, summary, JSON.stringify(diff));
  return Number(r.lastInsertRowid);
}

export function startProcedure(db: Db, kind: string, author: string, details: unknown = {}): number {
  const r = db
    .prepare("INSERT INTO procedures (kind, status, started_at, author, details) VALUES (?, 'running', ?, ?, ?)")
    .run(kind, now(), author, JSON.stringify(details));
  return Number(r.lastInsertRowid);
}

/** Завершает только running-процедуру; false, если она уже не running (например, помечена unknown). */
export function finishProcedure(db: Db, id: number, status: 'succeeded' | 'failed' | 'unknown', error?: string, reconcile = false): boolean {
  // unknown = исход неизвестен, времени завершения нет
  const finishedAt = status === 'unknown' ? null : now();
  const r = db
    .prepare(`UPDATE procedures SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status IN ('running'${reconcile ? ", 'unknown'" : ''})`)
    .run(status, finishedAt, error ?? null, id);
  return Number(r.changes) > 0;
}

// Процедура, прерванная остановкой Orbit, имеет неизвестный исход (ТЗ 5): требуется сверка.
export function markInterruptedProcedures(db: Db): number {
  const r = db
    .prepare("UPDATE procedures SET status = 'unknown', finished_at = NULL WHERE status = 'running'")
    .run();
  return Number(r.changes);
}

export function listJournal(db: Db, limit = 50) {
  return {
    revisions: db.prepare('SELECT * FROM revisions ORDER BY id DESC LIMIT ?').all(limit) as unknown as Revision[],
    procedures: db.prepare('SELECT * FROM procedures ORDER BY id DESC LIMIT ?').all(limit) as unknown as Procedure[],
  };
}
