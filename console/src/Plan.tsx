import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { IssueList } from './Issues.tsx';
import { groupSteps, parseDiff, type Issue } from './lib.ts';
import { text } from './text.ts';

interface Step { id: string; server: string; stack: string; kind: string; summary: string; diff?: string; restarts: string[]; dangerous: boolean }
interface LostSecret { name: string; module: string; role: string; server: string; secret: string }
interface PlanData { steps: Step[]; hash: string; warnings?: string[] }
type Ev = { type: 'step'; id: string; summary: string; state: 'start' | 'done' | 'error'; message?: string } | { type: 'done'; status: 'succeeded' | 'failed' | 'unknown'; error?: string };

const lineStyle = { add: { background: '#e6ffec', color: '#116329' }, del: { background: '#ffebe9', color: '#82071e' }, hunk: { color: '#0550ae' }, meta: { fontWeight: 'bold' }, ctx: {} } as const;

/** Unified diff с подсветкой +/− (без библиотек). */
export function Diff({ diff }: { diff: string }) {
  return (
    <pre style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12 }}>
      {parseDiff(diff).map((l, i) => <div key={i} data-kind={l.kind} style={lineStyle[l.kind]}>{l.text || ' '}</div>)}
    </pre>
  );
}

/** Прежнее значение секрета для данных, оставшихся на сервере; значение живёт только в поле ввода и стирается при отправке. */
function LostSecretForm({ s, onSaved }: { s: LostSecret; onSaved: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (form: HTMLFormElement) => {
    const value = String(new FormData(form).get('value'));
    form.reset();
    setBusy(true);
    setError(null);
    try {
      await api('/api/plan/secrets', 'POST', { name: s.name, value });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <form onSubmit={(e) => { e.preventDefault(); void send(e.currentTarget); }}>
      <label>{text.plan.oldSecret(s)} <input name="value" type="password" autoComplete="new-password" required /></label>{' '}
      <button type="submit" disabled={busy}>{text.plan.oldSecretSave}</button>
      <div><small>{text.plan.oldSecretHint}</small></div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function Plan() {
  const [plan, setPlan] = useState<PlanData | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [lost, setLost] = useState<LostSecret[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [events, setEvents] = useState<Ev[]>([]);
  const [result, setResult] = useState<Extract<Ev, { type: 'done' }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const source = useRef<EventSource | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setIssues([]);
    setLoading(true);
    try {
      setPlan(await api<PlanData>('/api/plan'));
      setLost([]);
    } catch (e) {
      setPlan(null);
      // список меняется только по ответу: перестроение плана не стирает введённое в соседнем поле
      setLost(e instanceof ApiError && Array.isArray(e.body.secrets) ? (e.body.secrets as LostSecret[]) : []);
      if (e instanceof ApiError && Array.isArray(e.body.issues)) {
        setIssues(e.body.issues as Issue[]);
        setError(text.plan.invalid);
      } else {
        setError((e as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, []);
  // после перезагрузки страницы подключаемся к идущему применению (процедура 'running' в журнале)
  useEffect(() => {
    void load();
    api<{ procedures: { id: number; kind: string; status: string }[] }>('/api/journal').then(
      (j) => {
        const run = j.procedures.find((p) => p.kind === 'apply' && p.status === 'running');
        if (run) {
          setBusy(true);
          setNotice(text.plan.attached);
          follow(run.id);
        }
      },
      () => undefined,
    );
    return () => source.current?.close();
  }, [load]);

  const follow = (id: number) => {
    const es = new EventSource(`/api/procedures/${id}/events`);
    source.current = es;
    es.onmessage = (m) => {
      const e = JSON.parse(m.data as string) as Ev;
      if (e.type === 'done') {
        setResult(e);
        setBusy(false);
        es.close();
        setNotice((n) => (n === text.plan.attached ? null : n));
        void load(); // показанный план уже применён или изменился
      } else setEvents((x) => [...x, e]);
    };
    // обрыв соединения не равен итогу: исход смотрим в журнале или сверкой
    es.onerror = () => {
      es.close();
      setBusy(false);
      setNotice(text.plan.lost);
    };
  };

  const apply = async () => {
    if (!plan) return;
    setConfirming(false);
    setBusy(true);
    setNotice(null);
    setEvents([]);
    setResult(null);
    try {
      const r = await api<{ procedure_id: number; warnings?: string[] }>('/api/apply', 'POST', { hash: plan.hash, confirm_dangerous: plan.steps.some((s) => s.dangerous) });
      if (r.warnings?.length) setNotice(r.warnings.join('; '));
      follow(r.procedure_id);
    } catch (e) {
      setBusy(false);
      if (e instanceof ApiError && e.status === 409 && Array.isArray(e.body.issues)) {
        setIssues(e.body.issues as Issue[]);
        setError(text.plan.invalid);
      } else if (e instanceof ApiError && e.status === 409 && e.body.error === 'plan_stale') {
        setNotice(text.plan.stale);
        await load();
      } else {
        setError((e as Error).message);
        if (e instanceof ApiError && Array.isArray(e.body.secrets)) setLost(e.body.secrets as LostSecret[]);
      }
    }
  };

  const dangerous = plan?.steps.filter((s) => s.dangerous) ?? [];
  return (
    <>
      <h2>{text.nav.plan}</h2>
      {error && <p role="alert">{error}</p>}
      {issues.length > 0 && <IssueList issues={issues} />}
      {lost.map((s) => <LostSecretForm key={`${s.server}/${s.role}/${s.name}`} s={s} onSaved={() => void load()} />)}
      {notice && <p role="status">{notice}</p>}
      {plan?.warnings && plan.warnings.length > 0 && <ul role="status">{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
      {loading && <p role="status">{text.loading}</p>}
      {plan && (plan.steps.length === 0 ? <p>{text.plan.empty}</p> : groupSteps(plan.steps).map((srv) => (
        <section key={srv.server}>
          <h3>{srv.server}</h3>
          {srv.stacks.map((st) => (
            <div key={st.stack}>
              <h4>{st.stack}</h4>
              {st.steps.map((s) => (
                <div key={s.id} style={s.dangerous ? { borderLeft: '4px solid #b00020', paddingLeft: 8 } : { paddingLeft: 12 }}>
                  {s.dangerous && <strong style={{ color: '#b00020' }}>{text.plan.dangerous} </strong>}
                  {s.summary}
                  {s.restarts.length > 0 && <div><small>{text.plan.restarts}: {s.restarts.join(', ')}</small></div>}
                  {s.diff && <details><summary>diff</summary><Diff diff={s.diff} /></details>}
                </div>
              ))}
            </div>
          ))}
        </section>
      )))}
      <p>
        <button onClick={() => void load()} disabled={busy || loading}>{text.plan.refresh}</button>{' '}
        <button disabled={!plan || plan.steps.length === 0 || busy || loading} onClick={() => (dangerous.length ? setConfirming(true) : void apply())}>{text.plan.apply}</button>
      </p>
      {confirming && (
        <div role="alertdialog" style={{ border: '2px solid #b00020', padding: 12 }}>
          <strong>{text.plan.confirmTitle}</strong>
          <ul>{dangerous.map((s) => <li key={s.id}>{s.server} / {s.stack}: {s.summary}</li>)}</ul>
          <button onClick={() => void apply()}>{text.plan.confirmOk}</button> <button onClick={() => setConfirming(false)}>{text.plan.cancel}</button>
        </div>
      )}
      {(events.length > 0 || busy) && (
        <>
          <h3>{text.plan.running}</h3>
          <ul>{events.map((e, i) => e.type === 'step' && <li key={i}>{e.state === 'start' ? '…' : e.state === 'done' ? 'ok' : 'ошибка'} {e.summary}{e.message ? `: ${e.message}` : ''}</li>)}</ul>
        </>
      )}
      {result && (
        <p role="status">
          <strong>{text.plan[result.status]}</strong>{result.error ? `: ${result.error}` : ''}{' '}
          {result.status === 'unknown' && <button onClick={() => void load()}>{text.plan.reconcile}</button>}
        </p>
      )}
    </>
  );
}
