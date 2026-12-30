import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, PasswordInput } from '@mantine/core';
import { api, ApiError, DRAFT_CHANGED, lostRun, runningProcedure } from './api.ts';
import { Diff } from './Diff.tsx';
import { IssueList } from './Issues.tsx';
import { groupSteps, type Issue } from './lib.ts';
import { LinkButton } from './nav.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import type { IconName } from './ui/icons.ts';
import { Process, type Stage } from './ui/Process.tsx';
import { Empty, Ic, Loading, Notice, Page, Section, Status } from './ui/ui.tsx';
import c from './Plan.module.css';

const t = text.plan;

interface Step { id: string; server: string; stack: string; kind: string; summary: string; diff?: string; restarts: string[]; dangerous: boolean }
interface LostSecret { name: string; module: string; role: string; server: string; secret: string }
interface PlanData { steps: Step[]; hash: string; warnings?: string[] }
type Ev = { type: 'step'; id: string; summary: string; state: 'start' | 'done' | 'error'; message?: string } | { type: 'done'; status: 'succeeded' | 'failed' | 'unknown'; error?: string };

const KIND_ICON: Record<string, IconName> = { 'stack.deploy': 'restart', 'stack.remove': 'remove', 'ingress.switch': 'restart', 'firewall.apply': 'firewall' };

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
    <form className={c.secret} onSubmit={(e) => { e.preventDefault(); void send(e.currentTarget); }}>
      <PasswordInput name="value" label={t.oldSecret(s)} description={t.oldSecretHint} autoComplete="new-password" required error={error} />
      <Button type="submit" loading={busy}>{t.oldSecretSave}</Button>
    </form>
  );
}

export function Plan() {
  const [plan, setPlan] = useState<PlanData | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [lost, setLost] = useState<LostSecret[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [events, setEvents] = useState<Ev[]>([]);
  const [result, setResult] = useState<Extract<Ev, { type: 'done' }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const source = useRef<EventSource | null>(null);
  const gone = useRef(false);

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
        setError(t.invalid);
      } else {
        setError((e as Error).message);
      }
    } finally {
      setLoading(false);
    }
  }, []);
  // после перезагрузки страницы подключаемся к идущему применению (процедура 'running' в журнале)
  useEffect(() => {
    let alive = true;
    gone.current = false;
    void load();
    void runningProcedure('apply').then((id) => {
      if (!alive || id === null) return;
      setBusy(true);
      setNotice(t.attached);
      follow(id);
    });
    return () => { alive = false; gone.current = true; source.current?.close(); };
  }, [load]);

  const follow = (id: number) => {
    if (gone.current) return; // ушли с экрана, пока ждали ответ: поток некому закрыть
    const es = new EventSource(`/api/procedures/${id}/events`);
    source.current = es;
    es.onmessage = (m) => {
      const e = JSON.parse(m.data as string) as Ev;
      if (e.type === 'done') {
        setResult(e);
        setBusy(false);
        es.close();
        setNotice((n) => (n === t.attached || n === text.proc.lostStart(true) ? null : n));
        dispatchEvent(new Event(DRAFT_CHANGED));
        void load(); // показанный план уже применён или изменился
      } else setEvents((x) => [...x, e]);
    };
    // обрыв соединения не равен итогу: исход смотрим в журнале или сверкой
    es.onerror = () => {
      es.close();
      setBusy(false);
      setNotice(t.lost);
    };
  };

  const apply = async () => {
    if (!plan) return;
    setBusy(true);
    setNotice(null);
    setEvents([]);
    setResult(null);
    try {
      const r = await api<{ procedure_id: number; warnings?: string[] }>('/api/apply', 'POST', { hash: plan.hash, confirm_dangerous: plan.steps.some((s) => s.dangerous) });
      if (r.warnings?.length) setNotice(r.warnings.join('; '));
      follow(r.procedure_id);
    } catch (e) {
      const lost = await lostRun(e, 'apply');
      setBusy(lost !== null && lost.id !== null);
      if (lost) {
        setNotice(text.proc.lostStart(lost.id !== null));
        if (lost.id !== null) follow(lost.id);
        else await load();
      } else if (e instanceof ApiError && e.status === 409 && Array.isArray(e.body.issues)) {
        setIssues(e.body.issues as Issue[]);
        setError(t.invalid);
      } else if (e instanceof ApiError && e.status === 409 && e.body.error === 'plan_stale') {
        setNotice(t.stale);
        await load();
      } else {
        setError((e as Error).message);
        if (e instanceof ApiError && Array.isArray(e.body.secrets)) setLost(e.body.secrets as LostSecret[]);
      }
    }
  };

  const steps = plan?.steps ?? [];
  const dangerous = steps.filter((s) => s.dangerous);
  const confirmApply = async () => {
    if (dangerous.length && !(await ask({
      title: t.confirmTitle, danger: true, ok: t.confirmOk, undo: t.undo,
      what: <ul className={c.what}>{dangerous.map((s) => <li key={s.id}><Ic name="danger" /><span><strong>{s.server} / {s.stack}</strong>: {s.summary}{s.restarts.length > 0 && `. ${t.restarts}: ${s.restarts.join(', ')}`}</span></li>)}</ul>,
    }))) return;
    void apply();
  };
  // последнее событие шага: начат, выполнен или сорвался
  const progress = [...new Map(events.flatMap((e) => (e.type === 'step' ? [[e.id, e] as const] : []))).values()];
  const finished = result ? ({ succeeded: 'done', failed: 'failed', unknown: 'unknown' } as const)[result.status] : null;
  const stage: Stage = busy ? 'apply' : finished ?? 'plan';
  const canApply = !!plan && steps.length > 0 && !busy && !loading;
  const servers = new Set(steps.map((s) => s.server)).size;
  const title = busy ? t.running : result ? t[result.status] : steps.length ? t.title(steps.length, servers) : text.nav.plan;
  // новый взгляд на план: итог прошлого применения больше не про него
  const reload = () => { setResult(null); setEvents([]); void load(); };
  const refresh = <Button leftSection={<Ic name="refresh" />} onClick={reload} disabled={busy || loading}>{t.refresh}</Button>;

  return (
    <Page title={title}>
      <Process stage={stage} note={{ plan: stage === 'plan' && error ? t.notBuilt : undefined, apply: finished ? t.stageEnd[finished] : undefined }} />
      {result && (
        <Notice kind={finished === 'done' ? 'ok' : finished === 'failed' ? 'fail' : 'unknown'} title={t[result.status]}
          action={result.status === 'unknown' ? <Button onClick={reload}>{t.reconcile}</Button> : <LinkButton href={result.status === 'succeeded' ? '/' : '/journal'}>{result.status === 'succeeded' ? text.shell.toOverview : text.proc.journal}</LinkButton>}>
          {result.error}
        </Notice>
      )}
      {notice && <Notice kind={notice === t.lost || notice === text.proc.lostStart(true) || notice === text.proc.lostStart(false) ? 'unknown' : 'info'}>{notice}</Notice>}
      {(progress.length > 0 || busy) && (
        <Section title={busy ? t.running : t.steps}>
          {progress.length === 0 && <Loading>{t.waiting}</Loading>}
          <ol className={c.steps} aria-live="polite">
            {progress.map((e) => (
              <li key={e.id} className={c.step} data-danger={e.state === 'error' || undefined}>
                <div>{e.summary}{e.message && <div className={c.meta}>{e.message}</div>}</div>
                <Status kind={e.state === 'start' ? (busy ? 'running' : 'unknown') : e.state === 'done' ? 'ok' : 'fail'}>{e.state === 'start' && !busy ? t.stepLost : t.step[e.state]}</Status>
              </li>
            ))}
          </ol>
        </Section>
      )}
      {error && <Notice kind="fail" title={t.notBuilt} action={refresh}><span className={c.lines}>{error}</span></Notice>}
      {issues.length > 0 && <IssueList issues={issues} />}
      {issues.length > 0 && <LinkButton href="/topology">{t.toDraft}</LinkButton>}
      {lost.map((s) => <LostSecretForm key={`${s.server}/${s.role}/${s.name}`} s={s} onSaved={() => void load()} />)}
      {plan?.warnings && plan.warnings.length > 0 && <Notice kind="warn" title={text.warning}><ul>{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></Notice>}
      {loading && <Loading>{t.building}</Loading>}
      {/* во время применения показан ход, прежний план рядом только путал бы */}
      {plan && !busy && (steps.length === 0 ? (!loading && <Empty action={refresh}>{t.empty}</Empty>) : (
        <div className={c.cols}>
          <div>
            {groupSteps(steps).map((srv) => (
              <section key={srv.server} className={c.server}>
                <h2><Ic name="servers" />{srv.server}</h2>
                {srv.stacks.map((st) => (
                  <div key={st.stack} className={c.stack}>
                    <h3>{st.stack}</h3>
                    <ul className={c.steps}>
                      {st.steps.map((s) => (
                        <li key={s.id} className={c.step} data-danger={s.dangerous || undefined}>
                          <Ic name={KIND_ICON[s.kind] ?? 'file'} />
                          <div>{s.summary}{s.restarts.length > 0 && <div className={c.meta}><Ic name="restart" />{t.restarts}: {s.restarts.join(', ')}</div>}</div>
                          {s.dangerous && <Status kind="danger">{t.dangerous}</Status>}
                          {s.diff && <details><summary>{t.diff}</summary><Diff diff={s.diff} /></details>}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            ))}
          </div>
          <aside className={c.sum}>
            <h2>{t.what}</h2>
            <dl>
              <dt>{t.restarts}</dt>
              <dd>{steps.some((s) => s.restarts.length) ? <ul>{[...new Set(steps.flatMap((s) => s.restarts.map((r) => t.restartOn(r, s.server))))].map((r) => <li key={r}>{r}</li>)}</ul> : t.noRestarts}</dd>
              <dt>{t.dangerousCount}</dt>
              <dd data-danger={dangerous.length > 0 || undefined}>{dangerous.length || t.noDangerous}</dd>
            </dl>
            <Button fullWidth variant="filled" leftSection={<Ic name="apply" />} disabled={!canApply} onClick={() => void confirmApply()}>{t.apply}</Button>
            {refresh}
            <p>{dangerous.length ? t.willAsk : t.wontAsk}</p>
          </aside>
        </div>
      ))}
    </Page>
  );
}
