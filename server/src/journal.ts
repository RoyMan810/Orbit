import type { Db } from './db/index.ts';
import type { Topology } from './topology/types.ts';
import type { RevisionVersions } from './updates/pins.ts';

export interface Revision {
  id: number;
  created_at: string;
  author: string;
  summary: string;
  diff: string;
  /** Есть снимок топологии: к ревизии можно откатиться. */
  can_rollback: boolean;
}

/** Что ревизия помнит для отката и экспорта. */
export interface Snapshot {
  topology: Topology;
  versions: RevisionVersions;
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

/** deadman_url это секрет: в снимок не попадает, откат берёт его из черновика. */
function withoutSecrets(t: Topology): Topology {
  if (!t.notifications?.deadman_url) return t;
  const notifications = { ...t.notifications };
  delete notifications.deadman_url;
  return { ...t, notifications };
}

export function addRevision(db: Db, author: string, summary: string, diff: unknown = {}, snapshot?: Snapshot): number {
  const r = db
    .prepare('INSERT INTO revisions (created_at, author, summary, diff, topology, versions) VALUES (?, ?, ?, ?, ?, ?)')
    .run(now(), author, summary, JSON.stringify(diff), snapshot ? JSON.stringify(withoutSecrets(snapshot.topology)) : null, snapshot ? JSON.stringify(snapshot.versions) : null);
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

// Процедура, прерванная остановкой Orbit, имеет неизвестный исход: требуется сверка.
export function markInterruptedProcedures(db: Db): number {
  // у прерванного восстановления не выполнился finally: его окно обслуживания глушило бы инциденты дальше
  db.prepare("DELETE FROM maintenance_windows WHERE id IN (SELECT json_extract(details, '$.window_id') FROM procedures WHERE kind = 'backup.restore' AND status = 'running')").run();
  const r = db
    .prepare("UPDATE procedures SET status = 'unknown', finished_at = NULL WHERE status = 'running'")
    .run();
  return Number(r.changes);
}

export function listJournal(db: Db, limit = 50) {
  return {
    // полная топология каждой строки в список не отдаётся
    revisions: (db.prepare('SELECT id, created_at, author, summary, diff, topology IS NOT NULL AS can_rollback FROM revisions ORDER BY id DESC LIMIT ?').all(limit) as unknown as Revision[])
      .map((r) => ({ ...r, can_rollback: !!r.can_rollback })),
    procedures: // details с полными планами в список не отдаётся: это мегабайты
    db.prepare('SELECT id, kind, status, started_at, finished_at, author, error FROM procedures ORDER BY id DESC LIMIT ?').all(limit) as unknown as Omit<Procedure, 'details'>[],
  };
}
