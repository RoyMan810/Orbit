import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, saveDraft } from './api.ts';
import { IssueList } from './Issues.tsx';
import { dropLostEdits, markMultiline, shortDigest, withSecrets, type Candidate, type Issue, type ModuleInfo, type Topology } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { text } from './text.ts';

const t = text.rollback;
const version = (v: Candidate['versions'][number]['current'], none: string) => (v ? `${v.tag} (${shortDigest(v.digest)})` : none);
const masked = () => typeof CSS !== 'undefined' && CSS.supports('-webkit-text-security', 'disc');

/** Что получится и что ввести; onSave бросает ошибку, если черновик не сохранён. */
export function CandidateView({ data, onSave, disabled }: { disabled?: boolean; data: Omit<Candidate, 'versions'> & Partial<Pick<Candidate, 'versions'>>; onSave: (topology: Topology) => Promise<void> }) {
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // новый расчёт: прежние ошибки сохранения к нему не относятся (поля с секретами не трогаются)
  useEffect(() => {
    setIssues([]);
    setError(null);
  }, [data]);

  // поля неуправляемые: значения читаются из формы и стираются до отправки при любом её исходе
  const save = async (form: HTMLFormElement) => {
    const entered = new FormData(form);
    const topology = withSecrets(data.topology, data.secrets, data.secrets.map((_, i) => String(entered.get(String(i)))));
    form.reset();
    setBusy(true);
    setError(null);
    setIssues([]);
    try {
      await onSave(topology);
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        setIssues(e.body.issues as Issue[]);
        setError(text.saveRejected);
      } else setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(e.currentTarget); }}>
      {data.warnings.length > 0 && <ul role="status">{data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      {data.errors.length > 0 && (
        <>
          <p role="alert">{t.blocked}</p>
          <IssueList issues={data.errors} />
        </>
      )}
      {/* различия версий есть только у отката: у импорта версии идут с настройками */}
      {data.versions && data.versions.length > 0 && (
        <>
          <h3>{t.versions}</h3>
          <p>{t.versionsHint} <Link href="/updates">{text.nav.updates}</Link></p>
          <table>
            <thead><tr><th>{t.what}</th><th>{t.image}</th><th>{t.then}</th><th>{t.now}</th></tr></thead>
            <tbody>
              {data.versions.map((v) => (
                <tr key={`${v.module ?? v.stack}/${v.image}`}><td>{v.module ?? v.stack}</td><td>{v.image}</td><td>{version(v.revision, t.noVersion)}</td><td>{version(v.current, t.noCurrent)}</td></tr>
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
            const props = { name: String(i), required: true, autoComplete: 'new-password', spellCheck: false };
            return (
              <p key={s.name}>
                <label>{t.secretLabel(s.module, s.path.join('.'))}{' '}
                  {s.multiline ? <textarea {...props} rows={6} cols={64} style={{ WebkitTextSecurity: 'disc' } as React.CSSProperties} /> : <input {...props} type="password" />}
                </label>
                {s.multiline && !masked() && <><br /><small role="status">{t.visible}</small></>}
              </p>
            );
          })}
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
      {issues.length > 0 && <IssueList issues={issues} />}
      <p><button type="submit" disabled={busy || disabled || data.errors.length > 0}>{t.save}</button></p>
    </form>
  );
}

/** Экран отката к ревизии: /rollback/<id>. */
export function Rollback({ id }: { id: string }) {
  if (/^\d+$/.test(id)) return <RollbackTo id={id} />;
  return (
    <>
      <p role="alert">{t.notFound}</p>
      <p><Link href="/journal">{t.back}</Link></p>
    </>
  );
}

function RollbackTo({ id }: { id: string }) {
  const [data, setData] = useState<{ candidate: Candidate; n: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // saved: черновик уже заменён этим экраном, предупреждение о потере его правок больше не к месту
  const load = useCallback(async (saved = false) => {
    try {
      const [c, modules] = await Promise.all([api<Candidate>(`/api/revisions/${id}/candidate`, 'POST'), api<ModuleInfo[]>('/api/modules')]);
      // n пересоздаёт форму: введённые значения не переживают новый расчёт
      const warnings = saved ? dropLostEdits(c.warnings) : c.warnings;
      setData((old) => ({ candidate: { ...c, warnings, secrets: markMultiline(c.secrets, modules) }, n: (old?.n ?? 0) + 1 }));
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
      // пока шёл ответ, пользователь мог уйти: его не уводим, иначе пропадут правки другого экрана
      if (location.pathname === `/rollback/${id}`) navigate('/plan', true);
    } catch (e) {
      // часть секретов не записана, но черновик сохранён: пересчитываем, чтобы спросить только недостающие
      if (!(e instanceof ApiError && e.body.topology)) throw e;
      setNotice(t.partial);
      await load(true);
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
