import { useEffect, useState } from 'react';
import { revisionDiff } from './lib.ts';
import { navigate } from './nav.tsx';
import { Diff } from './Plan.tsx';
import { text } from './text.ts';

interface Revision { id: number; created_at: string; author: string; summary: string; diff: string; can_rollback: boolean }
interface Procedure { id: number; kind: string; status: string; started_at: string; finished_at: string | null; author: string; error: string | null }

const statusLabel = (s: string) => (s === 'unknown' ? 'исход неизвестен' : s);

function Changes({ source }: { source: string }) {
  const { diffs, rows, raw } = revisionDiff(source);
  if (!diffs.length && !rows.length && raw === undefined) return null;
  const labels: Record<string, string> = text.journal.keys;
  return (
    <details>
      <summary>{text.journal.changes}</summary>
      {diffs.map((d, i) => <Diff key={i} diff={d} />)}
      {rows.length > 0 && <ul>{rows.map((r) => <li key={r.key}>{labels[r.key] ?? r.key}: {Array.isArray(r.value) ? <ul>{r.value.map((v, i) => <li key={i}>{v}</li>)}</ul> : r.value}</li>)}</ul>}
      {raw !== undefined && <pre style={{ whiteSpace: 'pre-wrap' }}>{raw}</pre>}
    </details>
  );
}

export function Journal() {
  const [data, setData] = useState<{ revisions: Revision[]; procedures: Procedure[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/journal')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(setData, (e: Error) => setError(e.message));
  }, []);

  if (error) return <p>Не удалось загрузить журнал: {error}</p>;
  if (!data) return <p>Загрузка…</p>;
  return (
    <>
      <h2>Ревизии</h2>
      <table>
        <thead><tr><th>#</th><th>Время</th><th>Автор</th><th>Описание</th><th>{text.journal.rollbackColumn}</th></tr></thead>
        <tbody>
          {data.revisions.map((r) => (
            <tr key={r.id}>
              <td>{r.id}</td><td>{r.created_at}</td><td>{r.author}</td><td style={{ overflowWrap: 'anywhere' }}>{r.summary}<Changes source={r.diff} /></td>
              <td>{r.can_rollback ? <button aria-label={text.journal.rollbackTo(r.id)} onClick={() => navigate(`/rollback/${r.id}`)}>{text.journal.rollback}</button> : <small>{text.journal.noRollback}</small>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Процедуры</h2>
      <table>
        <thead><tr><th>#</th><th>Тип</th><th>Статус</th><th>Начало</th><th>Конец</th><th>Автор</th><th>Ошибка</th></tr></thead>
        <tbody>
          {data.procedures.map((p) => (
            <tr key={p.id}>
              <td>{p.id}</td><td>{p.kind}</td><td>{statusLabel(p.status)}</td><td>{p.started_at}</td>
              <td>{p.finished_at ?? ''}</td><td>{p.author}</td><td style={{ overflowWrap: 'anywhere' }}>{p.error ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
