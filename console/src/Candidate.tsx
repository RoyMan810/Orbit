import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, saveDraft } from './api.ts';
import { IssueList } from './Issues.tsx';
import { markMultiline, shortDigest, withSecrets, type Candidate, type Issue, type ModuleInfo, type Topology } from './lib.ts';
import { Link, mayLeave, navigate } from './nav.tsx';
import { text } from './text.ts';

const t = text.rollback;
const version = (v: Candidate['versions'][number]['current']) => (v ? `${v.tag} (${shortDigest(v.digest)})` : t.noVersion);

/** Что получится и что ввести; onSave бросает ошибку, если черновик не сохранён. */
export function CandidateView({ data, onSave }: { data: Candidate; onSave: (topology: Topology) => Promise<void> }) {
  const [values, setValues] = useState<string[]>(() => data.secrets.map(() => ''));
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!mayLeave()) return;
    setBusy(true);
    setError(null);
    setIssues([]);
    try {
      await onSave(withSecrets(data.topology, data.secrets, values));
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        setIssues(e.body.issues as Issue[]);
        setError(text.saveRejected);
      } else setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {data.warnings.length > 0 && <ul role="status">{data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      {data.errors.length > 0 && (
        <>
          <p role="alert">{t.blocked}</p>
          <IssueList issues={data.errors} />
        </>
      )}
      {data.versions.length > 0 && (
        <>
          <h3>{t.versions}</h3>
          <p>{t.versionsHint} <Link href="/updates">{text.nav.updates}</Link></p>
          <table>
            <thead><tr><th>{t.what}</th><th>{t.image}</th><th>{t.then}</th><th>{t.now}</th></tr></thead>
            <tbody>
              {data.versions.map((v) => (
                <tr key={`${v.module ?? v.stack}/${v.image}`}><td>{v.module ?? v.stack}</td><td>{v.image}</td><td>{version(v.revision)}</td><td>{version(v.current)}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {data.secrets.length > 0 && (
        <fieldset>
          <legend>{t.secrets}</legend>
          <p>{t.secretsHint}</p>
          {data.secrets.map((s, i) => {
            const props = {
              value: values[i], required: true, autoComplete: 'off', spellCheck: false,
              onChange: (e: { target: { value: string } }) => setValues((x) => x.map((v, n) => (n === i ? e.target.value : v))),
            };
            return (
              <p key={s.name}>
                <label>{t.secretLabel(s.module, s.path.join('.'))}{' '}
                  {s.multiline ? <textarea {...props} rows={6} cols={64} style={{ WebkitTextSecurity: 'disc' } as React.CSSProperties} /> : <input {...props} type="password" />}
                </label>
              </p>
            );
          })}
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
      {issues.length > 0 && <IssueList issues={issues} />}
      <p><button type="submit" disabled={busy || data.errors.length > 0 || values.some((v) => !v)}>{t.save}</button></p>
    </form>
  );
}

/** Экран отката к ревизии: /rollback/<id>. */
export function Rollback({ id }: { id: string }) {
  const [data, setData] = useState<{ candidate: Candidate; n: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, modules] = await Promise.all([api<Candidate>(`/api/revisions/${id}/candidate`, 'POST'), api<ModuleInfo[]>('/api/modules')]);
      // n пересоздаёт форму: введённые значения не переживают новый расчёт
      setData((old) => ({ candidate: { ...c, secrets: markMultiline(c.secrets, modules) }, n: (old?.n ?? 0) + 1 }));
    } catch (e) {
      setData(null);
      setError(e instanceof ApiError && e.status === 502 ? t.unavailable : (e as Error).message);
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  const save = async (topology: Topology) => {
    setNotice(null);
    try {
      await saveDraft(topology);
      navigate('/plan', true);
    } catch (e) {
      // часть секретов не записана, но черновик сохранён: пересчитываем, чтобы спросить только недостающие
      if (!(e instanceof ApiError && e.body.topology)) throw e;
      setNotice(e.message);
      await load();
    }
  };

  return (
    <>
      <h2>{t.title(id)}</h2>
      <p>{t.intro}</p>
      <p>{t.keeps}</p>
      <p><Link href="/journal">{t.back}</Link></p>
      {notice && <p role="alert">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">{text.loading}</p>}
      {data && <CandidateView key={data.n} data={data.candidate} onSave={save} />}
    </>
  );
}
