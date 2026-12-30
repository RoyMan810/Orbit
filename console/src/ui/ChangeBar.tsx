// Полоса изменений внизу любого экрана: что не применено, идущее применение и чужая правка черновика.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button } from '@mantine/core';
import { useSharedDraft } from '../draft.tsx';
import { changeSummary, draftDiffers } from '../lib.ts';
import { progressOf } from '../Procedure.tsx';
import { text } from '../text.ts';
import { ask } from './dialog.tsx';
import { Ic, Row, Status, type StatusKind } from './ui.tsx';
import c from './ChangeBar.module.css';

const t = text.bar;

/** planOpen: ход, итог и ошибки сейчас показывает окно, полоса их не повторяет. */
export function ChangeBar({ planOpen }: { planOpen: boolean }) {
  const d = useSharedDraft();
  const { topology, applied, modules, dirty } = d;
  const [busy, setBusy] = useState(false);
  const lines = useMemo(() => (topology ? changeSummary(applied, topology, modules) : []), [topology, applied, modules]);
  const run = planOpen ? null : d.run.state;
  const status = planOpen ? null : d.status;
  const shown = topology !== null && (dirty || lines.length > 0 || d.changed || !!run || !!status);
  // полоса появляется от первой же правки: поле с фокусом не должно под ней спрятаться
  useEffect(() => { if (shown) document.activeElement?.scrollIntoView({ block: 'nearest' }); }, [shown]);
  if (!shown) return null;

  const wait = (fn: () => Promise<unknown>) => { setBusy(true); void fn().finally(() => setBusy(false)); };
  const reread = async () => { if (!dirty || (await ask({ ...t.rereadAsk, danger: true }))) wait(d.reload); };
  // пока на сервере то же, что применено (или ничего не применялось), пропадают только несохранённые правки
  const toApplied = applied !== null && draftDiffers(topology, applied);
  const discard = async () => {
    const what = <>{toApplied ? <>{t.discardLost}<ul className={c.list}>{lines.map((l) => <li key={l}>{l}</li>)}</ul></> : t.discardUnsaved}</>;
    if (await ask({ title: t.discardAsk.title, what, undo: t.discardAsk.undo, ok: t.discardAsk.ok, cancel: t.discardAsk.cancel, danger: true })) wait(d.discard);
  };

  const bar = (kind: 'draft' | 'running' | 'alert', body: ReactNode, actions: ReactNode) => (
    <section className={c.bar} data-kind={kind} data-change-bar aria-label={t.label}><div className={c.body}>{body}</div><Row>{actions}</Row></section>
  );
  const show = <Button onClick={() => d.openPlan()}>{run?.phase === 'running' ? t.showRun : t.showResult}</Button>;

  if (run?.phase === 'running') {
    const step = progressOf(run).findLast((e) => e.state === 'start');
    return bar('running', <><span role="status"><Status kind="running">{t.running}</Status></span><span className={c.cut}>{dirty ? t.later : step?.summary}</span></>, show);
  }
  if (d.changed) return bar('alert', <span role="alert"><Status kind="warn">{t.changed}</Status></span>, <Button variant="filled" loading={busy} onClick={() => void reread()}>{t.reread}</Button>);
  if (run) {
    const [kind, label]: [StatusKind, string] = run.phase === 'refused' ? ['warn', text.plan.notStarted] : run.phase === 'lost' ? ['unknown', text.plan.lostTitle]
      : run.result!.status === 'succeeded' ? ['ok', text.plan.succeeded] : run.result!.status === 'failed' ? ['fail', text.plan.failed] : ['unknown', text.plan.unknown];
    return bar(kind === 'ok' ? 'running' : 'alert', <><span role={kind === 'ok' ? 'status' : 'alert'}><Status kind={kind}>{label}</Status></span><span className={c.cut}>{run.error?.message ?? run.result?.error}</span></>,
      <>{!(run.phase === 'lost' && run.id !== undefined) && <Button variant="subtle" onClick={d.run.dismiss}>{t.hide}</Button>}{show}</>);
  }
  const canDiscard = dirty || toApplied;
  return bar(status ? 'alert' : 'draft', (
    <>
      <strong>{lines.length ? t.count(lines.length) : t.unsaved}</strong>
      {status ? <span role="alert"><Status kind="fail">{status}</Status></span> : <span className={c.cut} title={lines.join('\n')}>{lines.join('; ')}</span>}
    </>
  ), (
    <>
      {canDiscard && <Button leftSection={<Ic name="undo" />} loading={busy} onClick={() => void discard()}>{t.discard}</Button>}
      <Button variant="filled" leftSection={<Ic name="plan" />} disabled={busy} onClick={() => d.openPlan()}>{t.review}</Button>
    </>
  ));
}
