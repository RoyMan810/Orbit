import { useCallback, useEffect, useState } from 'react';
import { Button, Checkbox, NumberInput, Table } from '@mantine/core';
import { api, ApiError, lostRun, usePoll } from './api.ts';
import { useSharedDraft } from './draft.tsx';
import { FieldIssues } from './Issues.tsx';
import { Diff } from './Diff.tsx';
import { numOrUndef, patchMaintenance, roleTitles, shortDigest, updateResultKey, when, type TModule, type UpdateImage, type UpdateModule, type UpdateRow } from './lib.ts';
import { ControllerUpdates } from './ControllerUpdates.tsx';
import { Link } from './nav.tsx';
import { Danger, Panel } from './Operation.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Facts, Hint, Ic, Loading, LoadError, Notice, Page, Row, Section, Stack, Status, type StatusKind } from './ui/ui.tsx';
import c from './Operation.module.css';
import p from './Plan.module.css';

const t = text.updates;

interface UPlan {
  module: string; image: string; from: { tag: string; digest: string }; to: { tag: string; digest: string }; unpin: boolean; verified: boolean; role: string;
  stacks: { stack: string; server: string; role: string; migrates_on_start: boolean }[]; backup_servers: string[]; window_minutes: number;
  notes: string[]; steps: { id: string; stack: string; summary: string; diff?: string; dangerous: boolean }[]; hash: string;
}
/** Что именно делаем: обновление образа до тега, снятие закрепления или закрепление работающей версии принятой установки. */
type Job = { kind: 'update'; module: string; image: string; tag: string; digest: string | null; verified: boolean } | { kind: 'unpin'; module: string; image: string; pinId: number } | { kind: 'pin'; module: string; image: string; stack: string; restore?: boolean };

/** План -> подтверждение (непроверенная версия и опасные шаги отдельно) -> ход процедуры. */
export function Flow({ job, onClose }: { job: Job; onClose: () => void }) {
  const [plan, setPlan] = useState<UPlan | null>(null);
  const [unverifiedOk, setUnverifiedOk] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [proc, setProc] = useState<number | null>(null);
  const [unsure, setUnsure] = useState<string | null>(null);
  const needUnverified = job.kind === 'update' && !job.verified;
  const call = useCallback((confirm: { hash: string; dangerous: boolean } | null) => {
    if (job.kind === 'unpin') {
      const q = confirm ? `?confirm=true&hash=${confirm.hash}${confirm.dangerous ? '&confirm_dangerous=true' : ''}` : '';
      return api<{ plan?: UPlan; procedure_id?: number }>(`/api/updates/pins/${job.pinId}${q}`, 'DELETE');
    }
    const what = job.kind === 'pin' ? { stack: job.stack, ...(job.restore ? { restore: true } : {}) } : { tag: job.tag, ...(job.digest ? { digest: job.digest } : {}), ...(needUnverified ? { confirm_unverified: true } : {}) };
    return api<{ plan?: UPlan; procedure_id?: number }>(job.kind === 'pin' ? '/api/updates/pin' : '/api/updates', 'POST', {
      module: job.module, image: job.image, ...what,
      ...(confirm ? { confirm: true, hash: confirm.hash, ...(confirm.dangerous ? { confirm_dangerous: true } : {}) } : {}),
    });
  }, [job, needUnverified]);
  /** true, если план получен. */
  const show = async (): Promise<boolean> => {
    setErr(null);
    setUnsure(null);
    setBusy(true);
    let ok = false;
    try {
      setPlan((await call(null)).plan ?? null);
      ok = true;
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
    return ok;
  };
  useEffect(() => { if (!needUnverified) void show(); }, []);
  const run = async () => {
    if (!plan) return;
    setErr(null);
    setBusy(true);
    try {
      setProc((await call({ hash: plan.hash, dangerous: plan.steps.some((s) => s.dangerous) })).procedure_id ?? null);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'plan_stale') { if (await show()) setErr(t.planStale); }
      else {
        const lost = await lostRun(e, 'module.update');
        if (!lost) setErr((e as Error).message);
        else {
          setUnsure(text.proc.lostStart(lost.id !== null));
          if (lost.id !== null) setProc(lost.id);
          else setPlan(null);
        }
      }
    }
    setBusy(false);
  };
  const dangerous = plan?.steps.filter((s) => s.dangerous) ?? [];
  const title = job.kind === 'unpin' ? t.unpinTitle : job.kind === 'pin' ? (job.restore ? t.restoreTitle : t.pinTitle) : t.planTitle;
  const confirm = <Button variant="filled" color={dangerous.length ? 'fail' : 'action'} loading={busy} onClick={() => void run()}>{t.confirm}</Button>;
  return (
    <Panel title={`${title}: ${job.module} / ${job.image}`} actions={<Button onClick={onClose}>{proc === null ? t.cancel : text.backups.close}</Button>}>
      {needUnverified && !plan && (
        <form onSubmit={(e) => { e.preventDefault(); void show(); }}>
          <Notice kind="warn">{t.unverified}.</Notice>
          <Stack>
            <Checkbox label={t.confirmUnverified} checked={unverifiedOk} onChange={(e) => setUnverifiedOk(e.target.checked)} />
            <Button type="submit" variant="filled" leftSection={<Ic name="plan" />} loading={busy} disabled={!unverifiedOk}>{text.backups.showPlan}</Button>
          </Stack>
        </form>
      )}
      {busy && !plan && <Loading>{t.preparing}</Loading>}
      {err && <Notice kind={err === t.planStale ? 'warn' : 'fail'} action={!plan && !needUnverified && <Button leftSection={<Ic name="refresh" />} onClick={() => void show()}>{text.ui.retry}</Button>}>{err}</Notice>}
      {unsure && <Notice kind="unknown" action={proc === null && <Button leftSection={<Ic name="refresh" />} onClick={() => void show()}>{text.ui.retry}</Button>}>{unsure}</Notice>}
      {plan && (
        <>
          <Facts items={[
            [t.from, <>{plan.from.tag} <Hint>({shortDigest(plan.from.digest)})</Hint></>],
            [t.to, <>{plan.to.tag} <Hint>({shortDigest(plan.to.digest)})</Hint>{!plan.verified && <div><Status kind="warn">{t.verifiedNo}</Status></div>}</>],
            [t.stacks, plan.stacks.map((s) => `${s.server}/${s.stack}${s.migrates_on_start ? ` (${t.migratesStack})` : ''}`).join(', ')],
            ...(plan.backup_servers.length ? [[t.backupServers, plan.backup_servers.join(', ')] as [string, string]] : []),
          ]} />
          <p>{t.window(plan.window_minutes)}</p>
          {plan.notes.length > 0 && <Notice kind="info" quiet><ul>{plan.notes.map((n) => <li key={n}>{n}</li>)}</ul></Notice>}
          {plan.steps.length > 0 && <h3>{t.planSteps}</h3>}
          <ul className={p.steps}>
            {plan.steps.map((s) => (
              <li key={s.id} className={p.step} data-danger={s.dangerous || undefined}>
                <div>{s.stack}: {s.summary}</div>
                {s.dangerous && <Status kind="danger">{text.plan.dangerous}</Status>}
                {s.diff && <details><summary>{t.diff}</summary><Diff diff={s.diff} /></details>}
              </li>
            ))}
          </ul>
          {proc === null && (dangerous.length > 0
            ? <Danger title={t.dangerSteps} actions={confirm}><ul>{dangerous.map((s) => <li key={s.id}>{s.stack}: {s.summary}</li>)}</ul></Danger>
            : <div className={c.gap}>{confirm}</div>)}
        </>
      )}
      {proc !== null && <Procedure id={proc} />}
    </Panel>
  );
}

/** Сбой обновления с миграцией БД: откат с восстановлением копии или отметка «решено вручную». */
function Decision({ m, u, onDone }: { m: UpdateModule; u: UpdateRow; onDone: () => void }) {
  const id = u.id;
  const backup = u.details.backup_id ?? null;
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unsure, setUnsure] = useState<string | null>(null);
  const rb = u.rollback ?? null;
  // ход отката: свежезапущенный или уже идущий (после перезагрузки страницы); карточка остаётся, пока откат не завершился успехом
  const [procId, setProcId] = useState<number | null>(rb?.status === 'running' ? rb.procedure_id : null);
  const send = async (fn: () => Promise<void>) => {
    setErr(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };
  const go = async () => {
    if (await ask({ ...t.rollbackAsk, danger: true })) void send(async () => {
      setUnsure(null);
      try {
        setProcId((await api<{ procedure_id: number }>(`/api/updates/${id}/rollback`, 'POST', { confirm_restore: true })).procedure_id);
      } catch (e) {
        const lost = await lostRun(e, 'backup.restore');
        if (!lost) throw e;
        setUnsure(text.proc.lostStart(lost.id !== null));
        setProcId(lost.id);
      }
    });
  };
  const resolve = async () => {
    if (await ask({ ...t.resolveAsk, danger: true })) void send(async () => { await api(`/api/updates/${id}/resolve`, 'POST', { confirm_resolved: true }); onDone(); });
  };
  return (
    <>
      <Notice kind="fail" title={`${t.decision}: ${m.module} (#${id})`} action={procId !== null && <Link href="/journal">{text.proc.journal}</Link>}>
        <p>{backup ? t.decisionText(backup) : t.noBackupId}</p>
        {rb && rb.status !== 'running' && rb.status !== 'succeeded' && procId === null && <p><strong>{t.rollbackFailed(rb.status === 'unknown', rb.error)}</strong> <Link href="/journal">{text.proc.journal}</Link></p>}
        {procId === null && (
          <div className={c.gap}>
            <Row>
              {backup && <Button leftSection={<Ic name="undo" />} disabled={busy} onClick={() => void go()}>{t.rollback(backup)}</Button>}
              <Button disabled={busy} onClick={() => void resolve()}>{t.resolve}</Button>
            </Row>
          </div>
        )}
      </Notice>
      {err && <Notice kind="fail">{err}</Notice>}
      {unsure && <Notice kind="unknown">{unsure}</Notice>}
      {procId !== null && <Procedure id={procId} onDone={onDone} />}
    </>
  );
}

/** Окно обновления (maintenance.update_window_minutes) в черновике; пусто = умолчание сервера. */
function WindowEditor({ def }: { def: number }) {
  const d = useSharedDraft();
  const top = d.topology;
  if (d.error) return <Section title={t.windowTitle}><LoadError onRetry={() => void d.reload()}>{d.error}</LoadError></Section>;
  if (!top) return <Section title={t.windowTitle}><Loading /></Section>;
  return (
    <>
      <Section title={t.windowTitle}>
        <NumberInput className={c.field} maw={420} min={0} label={t.windowLabel} description={t.windowHint(def)} value={top.maintenance?.update_window_minutes ?? ''} onChange={(v) => d.setTopology(patchMaintenance(top, numOrUndef(String(v))))} />
        <FieldIssues issues={d.issues} path="maintenance" deep />
      </Section>
    </>
  );
}

/** Название модуля из манифеста. */
function useModuleTitle() {
  const { modules } = useSharedDraft();
  return (id: string) => modules.find((m) => m.id === id)?.title ?? id;
}

/** Автообновление и latest модуля в черновике. */
function Policy({ id }: { id: string }) {
  const d = useSharedDraft();
  const top = d.topology;
  const cur = top?.modules[id];
  if (!top || !cur) return null;
  const set = (patch: TModule) => d.setTopology({ ...top, modules: { ...top.modules, [id]: { ...cur, ...patch } } });
  return (
    <div className={c.policy}>
      <Checkbox label={t.auto} description={t.autoHint} checked={!!cur.auto_update} onChange={(e) => set({ auto_update: e.target.checked })} />
      <Checkbox label={t.latest} description={t.latestHint} checked={!!cur.allow_latest} onChange={(e) => set({ allow_latest: e.target.checked })} />
    </div>
  );
}

/** Модули черновика, версий которых здесь нет: ещё не применены или не обновляются. */
function OtherModules({ shown }: { shown: string[] }) {
  const { topology, modules } = useSharedDraft();
  const title = useModuleTitle();
  // модулю без источников версий автообновлять нечего
  const ids = Object.keys(topology?.modules ?? {}).filter((id) => !shown.includes(id) && modules.find((m) => m.id === id)?.updatable);
  if (!ids.length) return null;
  return (
    <Section title={t.others} hint={t.othersHint}>
      {ids.map((id) => (
        <div key={id} className={c.other} role="group" aria-label={title(id)}>
          <h3>{title(id)}</h3>
          <Policy id={id} />
        </div>
      ))}
    </Section>
  );
}

const IMAGE: Record<UpdateImage['status'], StatusKind> = { current: 'ok', update_available: 'warn', unknown: 'unknown', unused: 'disabled' };
// незнакомый итог это «неизвестно», а не «успешно»
const RESULT: Record<string, StatusKind> = { running: 'running', succeeded: 'ok', partial: 'warn', rolled_back: 'warn', needs_restore: 'fail', restored: 'warn', resolved_manually: 'warn', failed: 'fail' };

export function Updates() {
  const [mods, setMods] = useState<UpdateModule[] | null>(null);
  const [winDef, setWinDef] = useState(30); // перезаписывается значением сервера
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [checks, setChecks] = useState(0);
  const { modules } = useSharedDraft();
  const title = useModuleTitle();
  const roleTitle = roleTitles(modules);
  const load = useCallback(() => api<{ modules: UpdateModule[]; window_default: number }>('/api/updates').then((r) => { setMods(r.modules); setWinDef(r.window_default); }, (e: Error) => setErr(e.message)), []);
  useEffect(() => void load(), [load]);
  // сбой фонового опроса не оставляет на экране ошибку: следующий повторит
  const refresh = useCallback(() => api<{ modules: UpdateModule[] }>('/api/updates').then((r) => setMods(r.modules), () => undefined), []);
  usePoll(!!mods?.some((m) => m.updating), refresh);
  const check = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api('/api/updates/check', 'POST');
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
    setChecks((n) => n + 1);
    void load();
  };
  const close = () => { setJob(null); void load(); };
  if (!mods) return <Page title={text.nav.updates} intro={t.intro} wide>{err ? <LoadError onRetry={() => { setErr(null); void load(); }}>{err}</LoadError> : <Loading />}</Page>;
  const pins = mods.flatMap((m) => m.roles.flatMap((r) => r.images.filter((i) => i.pin_id !== null).map((i) => ({ m, i }))));
  const imgRow = (m: UpdateModule, i: UpdateImage) => (
    <Table.Tr key={i.image}>
      <Table.Td>{i.image}</Table.Td>
      <Table.Td>{i.current_tag ?? '—'}{i.pin_id !== null && `, ${t.pinned}`}<div><Hint>{shortDigest(i.current_digest)}</Hint></div></Table.Td>
      <Table.Td>{i.available_tag ?? '—'}{i.available_digest && <div><Hint>{shortDigest(i.available_digest)}</Hint></div>}</Table.Td>
      <Table.Td>{!i.checked_at ? '—' : <Status kind={i.verified ? 'ok' : 'warn'}>{i.verified ? t.verifiedYes : t.verifiedNo}</Status>}</Table.Td>
      <Table.Td>{i.checked_at ? when(i.checked_at) : t.notChecked}</Table.Td>
      <Table.Td><Status kind={IMAGE[i.status]}>{t.status[i.status]}</Status>{i.error && <div role="alert"><Hint>{t.checkError(i.error)}</Hint></div>}</Table.Td>
      <Table.Td>
        <div className={c.actions}>
          {i.status === 'update_available' && i.available_tag && (
            <Button size="xs" aria-label={`${t.update}: ${i.image}`} disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'update', module: m.module, image: i.image, tag: i.available_tag!, digest: i.available_digest, verified: i.verified })}>{t.update}</Button>
          )}
          {m.allow_latest && i.status !== 'unused' && (
            <Button size="xs" aria-label={`${t.setLatest}: ${i.image}`} disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'update', module: m.module, image: i.image, tag: 'latest', digest: null, verified: false })}>{t.setLatest}</Button>
          )}
        </div>
      </Table.Td>
    </Table.Tr>
  );
  const adoptedList = (m: UpdateModule, i: UpdateImage) => i.adopted.length > 0 && (
    <div key={i.image} className={c.adopted}>
      <h4>{t.adopted}: {i.image}</h4>
      <ul>
        {i.adopted.map((a) => (
          <li key={a.stack}>
            <div>
              <strong>{a.server}</strong>, {a.project}: {a.tag ?? t.unknownVersion}{a.pinned ? ` (${t.pinned})` : a.built ? ` (${t.built})` : ''}
              {a.seen_at && <> <Hint>{t.seenAt(when(a.seen_at))}</Hint></>}
              {a.level === 'observe' ? <div><Hint>{t.observeOnly} <Link href="/servers">{text.nav.servers}</Link></Hint></div> : !a.pinned && <div><Hint>{t.pinHint}</Hint></div>}
            </div>
            {a.drifted && <Status kind="warn">{t.drifted}</Status>}
            {a.outdated && <Status kind="warn">{t.status.update_available}</Status>}
            {a.level !== 'observe' && <Button size="xs" disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'pin', module: m.module, image: i.image, stack: a.stack })}>{a.built ? t.pinBuilt : a.pinned || a.drifted ? t.pinAgain : t.pin}</Button>}
          </li>
        ))}
      </ul>
    </div>
  );
  const lastUpdate = (lu: UpdateRow) => {
    // после отката или отметки «решено вручную» needs_restore снят, а result остаётся needs_restore: показываем итог, не «нужно решение»
    const res = updateResultKey(lu.details);
    const restored = res === 'restored' || res === 'resolved_manually';
    const key = res ?? lu.status;
    return <Row><span>{t.result}:</span><Status kind={RESULT[key] ?? 'unknown'}>{t.res[key as keyof typeof t.res] ?? key}</Status>{!restored && lu.error && <span>{lu.error}</span>}</Row>;
  };
  return (
    <Page title={text.nav.updates} intro={t.intro} wide actions={<Button leftSection={<Ic name="refresh" />} loading={busy} onClick={() => void check()}>{busy ? t.checking : t.check}</Button>}>
      {err && <Notice kind="fail">{err}</Notice>}
      {mods.flatMap((m) => m.pending.map((u) => <Decision key={u.id} m={m} u={u} onDone={() => void load()} />))}
      {job && <Flow key={`${job.kind}${job.module}${job.image}${job.kind === 'pin' ? job.stack : ''}`} job={job} onClose={close} />}
      <div className={c.columns}>
        <div className={c.main}>
          {mods.length === 0 && <Empty>{t.none}</Empty>}
          {mods.map((m) => (
            <Section key={m.module} title={title(m.module)} actions={m.updating && <Status kind="running">{text.backups.running}</Status>}>
              <Policy id={m.module} />
              {m.last_update && lastUpdate(m.last_update)}
              {m.auto_refusal && <Notice kind="warn">{t.autoRefused(when(m.auto_refusal.at), m.auto_refusal.tag, m.auto_refusal.message)}</Notice>}
              {m.roles.map((r) => (
                <div key={r.role} className={c.sub}>
                  <h3>{roleTitle(r.role, m.module)}{r.migrates_on_start && <Hint> ({t.migrates})</Hint>}</h3>
                  {r.auto_update_risk && <Notice kind="warn">{t.autoRisk}</Notice>}
                  <Table>
                    <Table.Thead><Table.Tr>{Object.entries(t.cols).map(([k, h]) => <Table.Th key={k} ta={k === 'actions' ? 'right' : undefined}>{h}</Table.Th>)}</Table.Tr></Table.Thead>
                    <Table.Tbody>{r.images.map((i) => imgRow(m, i))}</Table.Tbody>
                  </Table>
                  {r.images.map((i) => adoptedList(m, i))}
                </div>
              ))}
            </Section>
          ))}
        </div>
        <div className={c.side}>
          <WindowEditor def={winDef} />
          <OtherModules shown={mods.map((m) => m.module)} />
          <Section title={t.pins}>
            {pins.length === 0 ? <Hint>{t.noPins}</Hint> : (
              <Table>
                <Table.Tbody>
                  {pins.map(({ m, i }) => (
                    <Table.Tr key={`${m.module}${i.image}`}>
                      <Table.Td>{title(m.module)} / {i.image}</Table.Td><Table.Td>{i.current_tag}</Table.Td>
                      <Table.Td><div className={c.actions}><Button size="xs" leftSection={<Ic name="undo" />} disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'unpin', module: m.module, image: i.image, pinId: i.pin_id! })}>{t.unpin}</Button></div></Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
        </div>
      </div>
      {/* длинный блок под сеткой: в столбце он оставлял соседний пустым */}
      <ControllerUpdates revision={checks} />
    </Page>
  );
}
