import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { Diff } from './Plan.tsx';
import { numOrUndef, patchMaintenance, shortDigest, updateResultKey, type UpdateImage, type UpdateModule, type UpdateRow } from './lib.ts';
import { ControllerUpdates } from './ControllerUpdates.tsx';
import { Link, navigate } from './nav.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';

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
  const [proc, setProc] = useState<number | null>(null);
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
  const show = async () => {
    setErr(null);
    try {
      setPlan((await call(null)).plan ?? null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  useEffect(() => { if (!needUnverified) void show(); }, []);
  const run = async () => {
    if (!plan) return;
    setErr(null);
    try {
      setProc((await call({ hash: plan.hash, dangerous: plan.steps.some((s) => s.dangerous) })).procedure_id ?? null);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'plan_stale') { setErr(t.planStale); await show(); } else setErr((e as Error).message);
    }
  };
  const dangerous = plan?.steps.filter((s) => s.dangerous) ?? [];
  return (
    <div style={{ border: '1px solid #888', padding: 12, margin: '8px 0' }}>
      <strong>{job.kind === 'unpin' ? t.unpinTitle : job.kind === 'pin' ? (job.restore ? t.restoreTitle : t.pinTitle) : t.planTitle}: {job.module} / {job.image}</strong>
      {needUnverified && !plan && (
        <p role="alert"><label><input type="checkbox" checked={unverifiedOk} onChange={(e) => setUnverifiedOk(e.target.checked)} /> {t.unverified}. {t.confirmUnverified}</label>{' '}
          <button disabled={!unverifiedOk} onClick={() => void show()}>{text.backups.showPlan}</button></p>
      )}
      {err && <p role="alert">{err}</p>}
      {plan && (
        <div>
          <ul>
            <li>{t.from}: {plan.from.tag} ({shortDigest(plan.from.digest)})</li>
            <li>{t.to}: {plan.to.tag} ({shortDigest(plan.to.digest)}){!plan.verified && <strong style={{ color: '#b00020' }}> {t.verifiedNo}</strong>}</li>
            <li>{t.stacks}: {plan.stacks.map((s) => `${s.server}/${s.stack}${s.migrates_on_start ? ` (${t.migratesStack})` : ''}`).join(', ')}</li>
            {plan.backup_servers.length > 0 && <li>{t.backupServers}: {plan.backup_servers.join(', ')}</li>}
            <li>{t.window(plan.window_minutes)}</li>
          </ul>
          {plan.notes.length > 0 && <ul>{plan.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
          {plan.steps.map((s) => (
            <div key={s.id} style={s.dangerous ? { borderLeft: '4px solid #b00020', paddingLeft: 8 } : { paddingLeft: 12 }}>
              {s.dangerous && <strong style={{ color: '#b00020' }}>{text.plan.dangerous} </strong>}{s.stack}: {s.summary}
              {s.diff && <details><summary>diff</summary><Diff diff={s.diff} /></details>}
            </div>
          ))}
          {proc === null && (
            <div role={dangerous.length ? 'alertdialog' : undefined} style={dangerous.length ? { border: '2px solid #b00020', padding: 12, marginTop: 8 } : { marginTop: 8 }}>
              {dangerous.length > 0 && <><strong>{t.dangerSteps}:</strong><ul>{dangerous.map((s) => <li key={s.id}>{s.stack}: {s.summary}</li>)}</ul></>}
              <button onClick={() => void run()}>{t.confirm}</button>
            </div>
          )}
        </div>
      )}
      {proc !== null && <Procedure id={proc} />}
      <p><button onClick={onClose}>{proc === null ? t.cancel : text.backups.close}</button></p>
    </div>
  );
}

function Decision({ m, u, onDone }: { m: UpdateModule; u: UpdateRow; onDone: () => void }) {
  const id = u.id;
  const backup = u.details.backup_id ?? null;
  const [ask, setAsk] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const rb = u.rollback ?? null;
  // ход отката: свежезапущенный или уже идущий (после перезагрузки страницы); карточка остаётся, пока откат не завершился успехом
  const [askResolve, setAskResolve] = useState(false);
  const [procId, setProcId] = useState<number | null>(rb?.status === 'running' ? rb.procedure_id : null);
  const go = async () => {
    setErr(null);
    try {
      setProcId((await api<{ procedure_id: number }>(`/api/updates/${id}/rollback`, 'POST', { confirm_restore: true })).procedure_id);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const resolve = async () => {
    setErr(null);
    try {
      await api(`/api/updates/${id}/resolve`, 'POST', { confirm_resolved: true });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div role="alert" style={{ border: '3px solid #b00020', padding: 12, margin: '8px 0' }}>
      <strong>{t.decision}: {m.module} (#{id})</strong>
      <p>{backup ? t.decisionText(backup) : t.noBackupId}</p>
      {err && <p role="alert">{err}</p>}
      {rb && rb.status !== 'running' && rb.status !== 'succeeded' && procId === null && <p role="alert">{t.rollbackFailed(rb.status === 'unknown', rb.error)} <Link href="/journal">{text.proc.journal}</Link></p>}
      {procId !== null ? <><Procedure id={procId} onDone={onDone} /> <Link href="/journal">{text.proc.journal}</Link></> : backup && (ask ? (
        <div role="alertdialog" style={{ border: '2px solid #b00020', padding: 12 }}>
          <strong>{t.rollbackDanger}</strong>{' '}
          <button onClick={() => void go()}>{t.rollbackOk}</button> <button onClick={() => setAsk(false)}>{t.cancel}</button>
        </div>
      ) : <button onClick={() => setAsk(true)}>{t.rollback(backup)}</button>)}
      {procId === null && (askResolve ? (
        <div role="alertdialog" style={{ border: '2px solid #b00020', padding: 12 }}>
          <strong>{t.resolveDanger}</strong>{' '}
          <button onClick={() => void resolve()}>{t.resolveOk}</button> <button onClick={() => setAskResolve(false)}>{t.cancel}</button>
        </div>
      ) : <p><button onClick={() => setAskResolve(true)}>{t.resolve}</button></p>)}
    </div>
  );
}

/** Окно обновления (maintenance.update_window_minutes) в черновике; пусто = умолчание сервера. */
function WindowEditor({ def }: { def: number }) {
  const d = useDraft();
  const top = d.topology;
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!top) return <p>{text.loading}</p>;
  return (
    <>
      <h3>{t.windowTitle}</h3>
      <IssueList issues={d.issues} />
      <div>
        <label>{t.windowLabel} <input type="number" min={0} style={{ width: 80 }} value={top.maintenance?.update_window_minutes ?? ''} placeholder={String(def)} onChange={(e) => d.setTopology(patchMaintenance(top, numOrUndef(e.target.value)))} /></label>{' '}
        <small>{t.windowHint(def)}</small>
        <FieldIssues issues={d.issues} path="maintenance" deep />
      </div>
      <p>
        <button onClick={() => void d.validate(top)}>{text.validate}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected)}>{text.settings.saveDraft}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected).then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button> {d.status}
      </p>
    </>
  );
}

export function Updates() {
  const [mods, setMods] = useState<UpdateModule[] | null>(null);
  const [winDef, setWinDef] = useState(30); // перезаписывается значением сервера
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [checks, setChecks] = useState(0);
  const load = useCallback(() => api<{ modules: UpdateModule[]; window_default: number }>('/api/updates').then((r) => { setMods(r.modules); setWinDef(r.window_default); }, (e: Error) => setErr(e.message)), []);
  useEffect(() => void load(), [load]);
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
  if (!mods) return <><h2>{text.nav.updates}</h2>{err ? <p role="alert">{err}</p> : <p>{text.loading}</p>}</>;
  const pins = mods.flatMap((m) => m.roles.flatMap((r) => r.images.filter((i) => i.pin_id !== null).map((i) => ({ m, i }))));
  const imgRow = (m: UpdateModule, i: UpdateImage) => (
    <tr key={i.image}>
      <td>{i.image}</td>
      <td>{i.current_tag ?? '—'} ({shortDigest(i.current_digest)}){i.pin_id !== null && <small> {t.pinned}</small>}</td>
      <td>{i.available_tag ?? '—'}{i.available_digest && ` (${shortDigest(i.available_digest)})`}</td>
      <td>{!i.checked_at ? '—' : i.verified ? t.verifiedYes : <strong style={{ color: '#b00020' }}>{t.verifiedNo}</strong>}</td>
      <td>{i.checked_at ?? t.notChecked}</td>
      <td>{t.status[i.status]}{i.error && <div role="alert" style={{ color: '#b00020' }}>{t.checkError(i.error)}</div>}</td>
      <td>
        {i.status === 'update_available' && i.available_tag && (
          <button disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'update', module: m.module, image: i.image, tag: i.available_tag!, digest: i.available_digest, verified: i.verified })}>{t.update}</button>
        )}
      </td>
    </tr>
  );
  const adoptedList = (m: UpdateModule, i: UpdateImage) => i.adopted.length > 0 && (
    <div key={i.image}>
      <p>{t.adopted}:</p>
      <ul>
        {i.adopted.map((a) => (
          <li key={a.stack}>
            {a.server}, {a.project}: {a.tag ?? t.unknownVersion}{a.pinned ? ` (${t.pinned})` : a.built ? ` (${t.built})` : ''}{a.seen_at && ` (${t.seenAt(new Date(a.seen_at).toLocaleString('ru-RU'))})`}{a.drifted && <strong> {t.drifted}</strong>}{a.outdated && <strong> {t.status.update_available}</strong>}.{' '}
            {a.level === 'observe' ? <small>{t.observeOnly} <Link href="/servers">{text.nav.servers}</Link></small>
              : <><button disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'pin', module: m.module, image: i.image, stack: a.stack })}>{a.built ? t.pinBuilt : a.pinned || a.drifted ? t.pinAgain : t.pin}</button>{!a.pinned && <small> {t.pinHint}</small>}</>}
          </li>
        ))}
      </ul>
    </div>
  );
  return (
    <>
      <h2>{text.nav.updates}</h2>
      <p>{t.intro}</p>
      {err && <p role="alert">{err}</p>}
      <p><button disabled={busy} onClick={() => void check()}>{busy ? t.checking : t.check}</button></p>
      <ControllerUpdates revision={checks} />
      <WindowEditor def={winDef} />
      <h3>{text.nav.modules}</h3>
      {job && <Flow key={`${job.kind}${job.module}${job.image}${job.kind === 'pin' ? job.stack : ''}`} job={job} onClose={close} />}
      {mods.length === 0 && <p>{t.none}</p>}
      {mods.map((m) => (
        <section key={m.module}>
          <h3>{m.module}{m.updating && <small> ({text.backups.running})</small>}</h3>
          {m.pending.map((u) => <Decision key={u.id} m={m} u={u} onDone={() => void load()} />)}
          <p>{t.auto}: {m.auto_update ? t.autoOn : t.autoOff}. <small>{t.autoHint} <Link href="/modules">{text.nav.modules}</Link></small></p>
          {m.auto_refusal && <p role="alert" style={{ color: '#8a6d00' }}>{t.autoRefused(m.auto_refusal.at, m.auto_refusal.tag, m.auto_refusal.message)}</p>}
          {m.roles.map((r) => (
            <div key={r.role}>
              <h4>{r.role}{r.migrates_on_start && <small> ({t.migrates})</small>}</h4>
              {r.auto_update_risk && <p role="alert" style={{ color: '#8a6d00' }}>{t.autoRisk}</p>}
              <table>
                <thead><tr>{Object.values(t.cols).map((c) => <th key={c}>{c}</th>)}</tr></thead>
                <tbody>{r.images.map((i) => imgRow(m, i))}</tbody>
              </table>
              {r.images.map((i) => adoptedList(m, i))}
            </div>
          ))}
          {m.last_update && (() => {
            const lu = m.last_update;
            // после отката или отметки «решено вручную» needs_restore снят, а result остаётся needs_restore: показываем итог, не «нужно решение»
            const res = updateResultKey(lu.details);
            const restored = res === 'restored' || res === 'resolved_manually';
            return <p>{t.result}: {t.res[(res ?? lu.status) as keyof typeof t.res] ?? res ?? lu.status}{!restored && lu.error ? ` (${lu.error})` : ''}</p>;
          })()}
        </section>
      ))}
      <h3>{t.pins}</h3>
      {pins.length === 0 ? <p>{t.noPins}</p> : (
        <ul>
          {pins.map(({ m, i }) => (
            <li key={`${m.module}${i.image}`}>{m.module} / {i.image}: {i.current_tag}{' '}
              <button disabled={m.updating || job !== null} onClick={() => setJob({ kind: 'unpin', module: m.module, image: i.image, pinId: i.pin_id! })}>{t.unpin}</button></li>
          ))}
        </ul>
      )}
    </>
  );
}
