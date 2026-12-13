import { useEffect, useState } from 'react';

interface Revision { id: number; created_at: string; author: string; summary: string }
interface Procedure { id: number; kind: string; status: string; started_at: string; finished_at: string | null; author: string; error: string | null }

const statusLabel = (s: string) => (s === 'unknown' ? 'исход неизвестен' : s);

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
        <thead><tr><th>#</th><th>Время</th><th>Автор</th><th>Описание</th></tr></thead>
        <tbody>
          {data.revisions.map((r) => (
            <tr key={r.id}><td>{r.id}</td><td>{r.created_at}</td><td>{r.author}</td><td>{r.summary}</td></tr>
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
              <td>{p.finished_at ?? ''}</td><td>{p.author}</td><td>{p.error ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
