// Содержимое окна плана: шаги по серверам, итог справа, ход применения и потерянные секреты.
import { useState, type ReactNode } from 'react';
import { Button, PasswordInput } from '@mantine/core';
import { api } from './api.ts';
import { Diff } from './Diff.tsx';
import { groupSteps } from './lib.ts';
import { progressOf, type ApplyRun, type PlanStep } from './Procedure.tsx';
import { text } from './text.ts';
import type { IconName } from './ui/icons.ts';
import { LongTask } from './ui/LongTask.tsx';
import type { TaskStep } from './ui/longTask.ts';
import { Ic, Section, Status } from './ui/ui.tsx';
import c from './Plan.module.css';

const t = text.plan;

export interface LostSecret { name: string; module: string; role: string; server: string; secret: string }

const KIND_ICON: Record<string, IconName> = { 'stack.deploy': 'restart', 'stack.remove': 'remove', 'ingress.switch': 'restart', 'firewall.apply': 'firewall' };

/** Прежнее значение секрета для данных, оставшихся на сервере; значение живёт только в поле ввода и стирается при отправке. */
export function LostSecretForm({ s, onSaved }: { s: LostSecret; onSaved: () => void }) {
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

const STATE: Record<'start' | 'done' | 'error', TaskStep['state']> = { start: 'running', done: 'done', error: 'error' };

/** Ход применения: пока идёт, все шаги плана с текущим; потом выполненные с сообщениями. */
export function Progress({ run }: { run: ApplyRun }) {
  const progress = progressOf(run);
  if (run.phase === 'running') {
    const seen = new Map(progress.map((e) => [e.id, e]));
    const steps = [
      ...run.steps.map((s): TaskStep => { const e = seen.get(s.id); return { title: e?.message ? `${s.summary}. ${e.message}` : s.summary, state: e ? STATE[e.state] : 'waiting' }; }),
      ...progress.filter((e) => !run.steps.some((s) => s.id === e.id)).map((e): TaskStep => ({ title: e.summary, state: STATE[e.state] })),
    ];
    return <LongTask title={progress.length ? t.applying : t.waiting} startedAt={run.startedAt} stays="server" steps={steps} />;
  }
  if (!progress.length) return null;
  return (
    <Section title={t.steps}>
      <ol className={c.steps}>
        {progress.map((e) => (
          <li key={e.id} className={c.step} data-danger={e.state === 'error' || undefined}>
            <div>{e.summary}{e.message && <div className={c.meta}>{e.message}</div>}</div>
            <Status kind={e.state === 'start' ? 'unknown' : e.state === 'done' ? 'ok' : 'fail'}>{e.state === 'start' ? t.stepLost : t.step[e.state]}</Status>
          </li>
        ))}
      </ol>
    </Section>
  );
}

/** Что опасного подтверждает администратор. */
export const DangerList = ({ steps }: { steps: PlanStep[] }) => (
  <ul className={c.what}>{steps.map((s) => <li key={s.id}><Ic name="danger" /><span><strong>{s.server} / {s.stack}</strong>: {s.summary}{s.restarts.length > 0 && `. ${t.restarts}: ${s.restarts.join(', ')}`}</span></li>)}</ul>
);

/** Шаги по серверам и сводка с кнопками (actions). */
export function PlanSteps({ steps, actions }: { steps: PlanStep[]; actions: ReactNode }) {
  const dangerous = steps.filter((s) => s.dangerous).length;
  return (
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
          <dd data-danger={dangerous > 0 || undefined}>{dangerous || t.noDangerous}</dd>
        </dl>
        {actions}
        <p>{dangerous ? t.willAsk : t.wontAsk}</p>
      </aside>
    </div>
  );
}
