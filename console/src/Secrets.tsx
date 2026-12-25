import { useEffect, useState } from 'react';
import { api, ApiError } from './api.ts';
import { labelled, rotateFailure, rotateSuccess, when, type RotateOutcome, type SecretItem } from './lib.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';

const t = text.secrets;
const DOC = 'https://github.com/RoyMan810/Orbit/blob/main/docs/secrets.md';
const COLORS = { done: '#1b5e20', planned: '#1b5e20', incomplete: '#8a6d00', unknown: '#8a6d00', error: '#b00020' } as const;

/**
 * Раздел «Секреты» (CR-48): значений секретов здесь нет, только состояние и перевыпуск.
 * revision растёт, когда ключ меняют в соседнем разделе: список перечитывается.
 */
export function Secrets({ revision }: { revision: number }) {
  const [items, setItems] = useState<SecretItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [result, setResult] = useState<(RotateOutcome & { title: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = () => api<{ secrets: SecretItem[] }>('/api/secrets').then(
    (r) => { setItems(r.secrets); setLoadError(null); },
    (e: Error) => setLoadError(e.message),
  );
  useEffect(() => void load(), [revision]);

  const rotate = async (s: SecretItem) => {
    if (!window.confirm(t.confirm(s.title, s.used_by, s.apply!))) return;
    setBusy(s.id);
    setResult(null);
    try {
      setResult({ ...rotateSuccess(await api(s.action!.path, s.action!.method, s.action!.body), t.lost(s.apply!)), title: s.title });
    } catch (e) {
      const status = e instanceof ApiError ? e.status : undefined;
      const code = e instanceof ApiError ? e.body.error : undefined;
      setResult({ ...rotateFailure(status, code, (e as Error).message, t.lost(s.apply!)), title: s.title });
    }
    await load();
    setBusy(null);
  };

  return (
    <section>
      <h3>{t.title}</h3>
      <p>{t.intro}</p>
      {loadError && <p role="alert">{t.loadFailed}: {loadError} <button onClick={() => void load()}>{t.reload}</button></p>}
      {busy && <p role="status">{t.working}</p>}
      {result && (
        <p role={result.kind === 'done' || result.kind === 'planned' ? 'status' : 'alert'} style={{ color: COLORS[result.kind] }}>
          <strong>{result.title}.</strong> {labelled(t.result[result.kind], result.text)}
          {result.kind === 'unknown' && <> <button onClick={() => void load()}>{t.refresh}</button></>}
          {result.kind === 'planned' && <> {t.plannedHint} <Link href="/plan">{t.toPlan}</Link></>}
        </p>
      )}
      {!items && !loadError && <p>{text.loading}</p>}
      {items && (
        <table>
          <thead><tr>{t.columns.map((c) => <th key={c} scope="col">{c}</th>)}</tr></thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.id}>
                <th scope="row">{s.title}</th>
                <td>{s.what}</td>
                <td>{s.used_by}</td>
                <td>{s.rotated_at ? when(s.rotated_at) : t.never}</td>
                <td>
                  {s.reason && <div>{s.reason}</div>}
                  {s.pending && <div style={{ color: COLORS.incomplete }}>{s.pending}</div>}
                  {!s.reason && !s.pending && t.ready}
                </td>
                <td>
                  {s.method === 'procedure' ? <>{t.manual} <a href={DOC} target="_blank" rel="noreferrer" aria-label={`${t.doc}: ${s.title}`}>{t.doc}</a></>
                    // ключ экспорта меняется в своём разделе: там предупреждения и новая открытая часть
                    : s.action?.path === '/api/export/key' ? <a href="#export-git">{t.toExport}</a>
                      : <button disabled={!s.available || busy !== null} aria-label={`${t.rotate}: ${s.title}`} onClick={() => void rotate(s)}>{t.rotate}</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
