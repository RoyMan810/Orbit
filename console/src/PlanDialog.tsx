// Окно плана поверх экрана (адрес /plan): сохраняет черновик, строит план, спрашивает про опасные шаги и показывает ход применения.
import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '@mantine/core';
import { api, ApiError, interruptedRemoval } from './api.ts';
import { useSharedDraft, type SaveResult } from './draft.tsx';
import { IssueList } from './Issues.tsx';
import type { Issue } from './lib.ts';
import { closePlan, forgetRemoval, LinkButton } from './nav.tsx';
import { DangerList, DomainWarnings, LostSecretForm, PlanSteps, Progress, ReadyServices, type LostSecret } from './Plan.tsx';
import type { PlanStep } from './Procedure.tsx';
import { removedServer } from './services.ts';
import { text } from './text.ts';
import { ask, isAsking, useFocusBack } from './ui/dialog.tsx';
import { LongTask } from './ui/LongTask.tsx';
import { Empty, ErrorText, Ic, Notice } from './ui/ui.tsx';
import c from './Plan.module.css';

const t = text.plan;
interface PlanData { steps: PlanStep[]; hash: string; warnings?: string[] }

/** removeServer: окно открыла кнопка «Убрать сервер», и удаление ещё не начато. restore: она же убрала сервер из черновика. */
export function PlanDialog({ open, removeServer, restore }: { open: boolean; removeServer?: string; restore: boolean }) {
  const { topology, applied, modules, discard, run: { seen, state, unread } } = useSharedDraft();
  const removing = useRef<string>(undefined);
  useEffect(() => {
    if (open) { removing.current = restore ? removeServer : undefined; return; }
    // «Убрать сервер» закрыли, ничего не запустив: черновик возвращается, если в нём только это удаление
    if (removing.current && !unread && (!state || state.phase === 'refused') && topology && removedServer(topology, applied, modules, [removing.current])) void discard();
    removing.current = undefined;
    seen();
  }, [open]);
  // применение началось: что-то могло уже остановиться, и закрытие окна черновик не вернёт, даже если повтор получит отказ
  const begun = !!state && (state.id !== undefined || state.phase === 'lost');
  useEffect(() => { if (begun) removing.current = undefined; }, [begun]);
  return open && <PlanWindow removeServer={removeServer} />;
}

function PlanWindow({ removeServer: asked }: { removeServer?: string }) {
  const d = useSharedDraft();
  const { save } = d;
  const { state: run, attach, start, dismiss } = d.run;
  const [plan, setPlan] = useState<PlanData | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [lost, setLost] = useState<LostSecret[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SaveResult>('saved');
  /** Когда начали строить план; null: не строится. */
  const [building, setBuilding] = useState<number | null>(Date.now);
  // прошлое применение после сверки забывается, а кого оно убирало, ещё нужно
  const [before] = useState(d.run.state?.removeServer);
  // окно открывают и с полосы, и из «Журнала», и после F5: сорванное удаление должно и там отключить сервер
  const [interrupted, setInterrupted] = useState<string>();
  // журнал помнит и удаление, которое потом завершили без плана: сервера в применённом уже нет, а под этим именем может быть новый
  const unfinished = d.applied?.servers.some((s) => s.id === interrupted) ? interrupted : undefined;
  const removeServer = d.topology ? removedServer(d.topology, d.applied, d.modules, [asked, run?.removeServer, before, unfinished]) : undefined;
  useFocusBack();

  const load = async () => {
    setError(null);
    setIssues([]);
    setBuilding(Date.now());
    try {
      // план строится по черновику на сервере: он обязан совпадать с экраном
      const r = await save();
      setSaved(r);
      if (r !== 'saved') setPlan(null);
      if (r === 'changed') return closePlan(); // о чужой правке говорит полоса
      if (r !== 'saved') return;
      const [next, name] = await Promise.all([api<PlanData>('/api/plan'), interruptedRemoval()]);
      setInterrupted(name);
      setPlan(next);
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
      setBuilding(null);
    }
  };
  /** Сверка: сначала не идёт ли применение, потом новый план. */
  const check = async () => {
    setBuilding(Date.now());
    try {
      if (await attach()) return setBuilding(null);
    } catch (e) {
      // не прочитано не значит «ничего не идёт»: ни плана, ни конца неизвестному исходу
      setPlan(null);
      setSaved('saved');
      setError(t.journalUnread((e as Error).message));
      return setBuilding(null);
    }
    if (phase === 'lost') dismiss();
    await load();
  };

  const phase = run?.phase;
  const succeeded = run?.result?.status === 'succeeded';
  const ready = d.topology !== null;
  const opened = useRef(false);
  useEffect(() => {
    if (!ready) return;
    const first = !opened.current;
    opened.current = true;
    // показанный план уже применён или изменился; после отказа и неудачи нужен новый
    if (phase === 'refused' || (phase === 'ended' && !succeeded)) void load();
    else if (phase === 'running' || phase === 'ended') { setPlan(null); setError(null); setBuilding(null); }
    // исход неизвестен и процедуры нет: сверяет только кнопка
    else if (first && phase === 'lost' && run?.id === undefined) setBuilding(null);
    else if (first) void check();
  }, [ready, phase]);

  // «Применить» исчезает вместе с фокусом: итог забирает его себе
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => outcome.current?.focus(), [run?.result]);

  const steps = plan?.steps ?? [];
  const dangerous = steps.filter((s) => s.dangerous);
  const busy = phase === 'running' || building !== null;
  const apply = async () => {
    if (!plan) return;
    if (dangerous.length && !(await ask({ title: t.confirmTitle, danger: true, ok: t.confirmOk, undo: t.undo, what: <DangerList steps={dangerous} /> }))) return;
    forgetRemoval();
    const fresh = d.topology!.servers.flatMap((s) => s.roles.filter((role) => !d.applied?.servers.find((x) => x.id === s.id)?.roles.includes(role)).map((role) => ({ server: s.id, role })));
    void start(plan, removeServer, fresh);
  };
  const title = phase === 'running' ? t.running : run?.result ? t.resultTitle : removeServer ? t.removing(removeServer) : steps.length ? t.title(steps.length, new Set(steps.map((s) => s.server)).size) : t.name;
  const refresh = <Button leftSection={<Ic name="refresh" />} onClick={() => void check()} disabled={busy}>{t.refresh}</Button>;
  const reconcile = <Button disabled={busy} onClick={() => void check()}>{t.reconcile}</Button>;
  const applyButton = <Button variant="filled" leftSection={<Ic name="apply" />} disabled={busy} onClick={() => void apply()}>{t.apply}</Button>;
  const problem = saved === 'rejected' ? t.invalid : saved === 'failed' ? d.status : error;
  const found = saved === 'rejected' ? d.issues : issues;
  const refusal = run?.error instanceof ApiError && run.error.body.error === 'plan_stale' ? t.stale : run?.error instanceof ApiError && Array.isArray(run.error.body.issues) ? t.invalid : run?.error?.message;

  return (
    <Modal opened onClose={() => { if (!isAsking()) closePlan(); }} title={title} size="min(1120px, calc(100vw - 96px))" closeButtonProps={{ 'aria-label': text.ui.dialog.close }} transitionProps={{ duration: 0 }} returnFocus={false}>
      <div className={c.window}>
        {d.error && <Notice kind="fail" title={t.notBuilt} action={<Button onClick={() => void d.reload()}>{text.ui.retry}</Button>}>{d.error}</Notice>}
        {run?.result && (
          <div ref={outcome} tabIndex={-1}><Notice kind={succeeded ? 'ok' : run.result.status === 'failed' ? 'fail' : 'unknown'} title={t[run.result.status]}
            action={!succeeded && <LinkButton href="/journal">{text.proc.journal}</LinkButton>}>
            {[run.result.message, run.result.error].filter(Boolean).join(' ')}
          </Notice></div>
        )}
        {run?.note && <Notice kind="unknown" action={phase === 'lost' && <LinkButton href="/journal">{text.proc.journal}</LinkButton>}>{run.note}</Notice>}
        {phase === 'lost' && !run?.note && <Notice kind="unknown" title={t.lostTitle} action={reconcile}>{t.lost}</Notice>}
        {phase === 'lost' && run?.note && !busy && reconcile}
        {refusal && <Notice kind="warn" title={t.notStarted}>{refusal}</Notice>}
        {!!run?.warnings?.length && <Notice kind="warn"><ul>{run.warnings.map((w) => <li key={w}><ErrorText>{w}</ErrorText></li>)}</ul></Notice>}
        {run && succeeded && <ReadyServices run={run} />}
        {run && <Progress run={run} />}
        {problem && building === null && <Notice kind="fail" title={t.notBuilt} action={saved !== 'rejected' && phase !== 'lost' && refresh}><span className={c.lines}>{problem}</span></Notice>}
        {building === null && found.length > 0 && <IssueList issues={found} linked />}
        {lost.map((s) => <LostSecretForm key={`${s.server}/${s.role}/${s.name}`} s={s} onSaved={() => void load()} />)}
        {building !== null && phase !== 'running' && !d.error && <LongTask key={building} title={t.building} startedAt={building} stays="screen" />}
        {/* во время применения показан ход, прежний план рядом только путал бы */}
        {plan && phase !== 'running' && (
          <>
            {!!plan.warnings?.length && <Notice kind="warn" title={text.warning}><ul>{plan.warnings.map((w, i) => <li key={i}><ErrorText>{w}</ErrorText></li>)}</ul></Notice>}
            <DomainWarnings plan={plan} />
            {steps.length > 0 ? <PlanSteps steps={steps} actions={<>{applyButton}{refresh}</>} />
              : building === null && <Empty action={removeServer ? applyButton : refresh}>{removeServer ? t.removeOnly(removeServer) : t.empty}</Empty>}
          </>
        )}
      </div>
    </Modal>
  );
}
