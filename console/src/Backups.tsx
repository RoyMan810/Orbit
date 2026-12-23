import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { fmtBytes, missingTables, numOrUndef, patchBackups, pct, type BackupCopy, type BackupsData, type BackupsDefaults, type TransferItem } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';

const t = text.backups;

interface RestorePlan { file: string; source_server: string | null; target: string; transfer: boolean; roles: string[]; stop: string[]; replaced: { postgres: string[]; volumes: string[] }; files_compared: string[]; files_replaced: string[]; hash: string; pre_restore: string; warnings: string[]; steps: string[] }

/** Восстановление: план -> опасное подтверждение -> ход. Для копии сервера (kind=backups) и файла в Orbit (kind=transfers). */
function Restore({ kind, id, file, servers, initial, onClose }: { kind: 'backups' | 'transfers'; id: number; file: string; servers: string[]; initial: string; onClose: () => void }) {
  const [target, setTarget] = useState(initial);
  const [skip, setSkip] = useState(false);
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [proc, setProc] = useState<number | null>(null);
  const body = (extra: object) => ({ ...(target ? { server: target } : {}), ...(skip ? { skip_pre_restore: true } : {}), ...extra });
  const show = async () => {
    setErr(null);
    setPlan(null);
    try {
      setPlan((await api<{ plan: RestorePlan }>(`/api/${kind}/${id}/restore`, 'POST', body({}))).plan);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const run = async () => {
    setErr(null);
    try {
      setProc((await api<{ procedure_id: number }>(`/api/${kind}/${id}/restore`, 'POST', body({ confirm: true, confirm_dangerous: true, hash: plan?.hash }))).procedure_id);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div style={{ border: '1px solid #888', padding: 12, margin: '8px 0' }}>
      <strong>{t.restoreTitle(file)}</strong>
      <p>
        <label>{t.target}{' '}
          <select value={target} disabled={proc !== null} onChange={(e) => { setTarget(e.target.value); setPlan(null); }}>
            {kind === 'transfers' && <option value="">—</option>}
            {servers.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label> <small>{t.targetHint}</small>
      </p>
      <p><label><input type="checkbox" checked={skip} disabled={proc !== null} onChange={(e) => { setSkip(e.target.checked); setPlan(null); }} /> {t.skipPre}</label></p>
      {proc === null && <button disabled={!target} onClick={() => void show()}>{t.showPlan}</button>}{' '}
      <button onClick={onClose}>{t.close}</button>
      {err && <p role="alert">{err}</p>}
      {plan && proc === null && (
        <div>
          <h4>{t.plan}</h4>
          <ul>
            <li>{t.target}: {plan.target}{plan.transfer && <> ({t.transfer})</>}</li>
            <li>{t.roles}: {plan.roles.join(', ')}</li>
            {plan.stop.length > 0 && <li>{t.stop}: {plan.stop.join(', ')}</li>}
            {plan.replaced.postgres.length > 0 && <li>{t.postgres}: {plan.replaced.postgres.join(', ')}</li>}
            {plan.replaced.volumes.length > 0 && <li>{t.volumes}: {plan.replaced.volumes.join(', ')}</li>}
            {plan.files_replaced.length > 0 && <li>{t.filesReplaced}: {plan.files_replaced.join(', ')}</li>}
            {plan.files_compared.length > 0 && <li>{t.compared}: {plan.files_compared.join(', ')}</li>}
            <li>{plan.pre_restore === 'skip' ? t.skipPre : t.preRestore}</li>
          </ul>
          {plan.warnings.length > 0 && <ul role="status">{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
          <ol>{plan.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          <div role="alertdialog" style={{ border: '2px solid #b00020', padding: 12 }}>
            <strong>{t.dangerTitle}</strong>{' '}
            <button onClick={() => void run()}>{t.dangerOk}</button>
          </div>
        </div>
      )}
      {proc !== null && <Procedure id={proc} />}
    </div>
  );
}

const tgLabel = (s: string | null) => (s === 'sent' || s === 'failed' || s === 'disabled' ? t.telegram[s] : t.telegram.none);

function Upload({ onDone }: { onDone: () => void }) {
  const [progress, setProgress] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const send = (f: File) => {
    setMsg(null);
    setProgress(0);
    const x = new XMLHttpRequest();
    xhr.current = x;
    x.open('PUT', `/api/transfers/upload?name=${encodeURIComponent(f.name)}`);
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => setProgress(pct(e.loaded, e.total));
    x.onload = () => {
      setProgress(null);
      if (x.status === 201) { setMsg(t.uploadDone); onDone(); return; }
      let m = `HTTP ${x.status}`;
      try { m = (JSON.parse(x.responseText) as { message?: string }).message ?? m; } catch { /* тело не JSON */ }
      setMsg(m);
    };
    x.onerror = () => { setProgress(null); setMsg(text.error); };
    x.onabort = () => { setProgress(null); setMsg(t.uploadCancelled); };
    x.send(f);
  };
  return (
    <p>
      <label>{t.uploadLabel} <input type="file" disabled={progress !== null} onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = ''; }} /></label>{' '}
      {progress !== null && <><progress max={100} value={progress} /> {t.uploading(progress)} <button onClick={() => xhr.current?.abort()}>{t.cancel}</button></>}
      {msg && <span role="status"> {msg}</span>}
    </p>
  );
}

const KEEP = ['daily', 'weekly', 'monthly', 'pre_update'] as const;

/** Редактор topology.backups в черновике; пустое поле = умолчание сервера (ключ удаляется). */
function PolicyEditor({ defaults }: { defaults: BackupsDefaults }) {
  const d = useDraft();
  const top = d.topology;
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!top) return <p>{text.loading}</p>;
  const b = top.backups ?? {};
  const edit = d.setTopology;
  return (
    <>
      <h4>{t.editor}</h4>
      <p><small>{t.editorHint}</small></p>
      <IssueList issues={d.issues} />
      <div>
        <label>{t.schedule} <input value={b.schedule ?? ''} placeholder={defaults.schedule} size={20} onChange={(e) => edit(patchBackups(top, { schedule: e.target.value }))} /></label> <small>({t.defaultWord}: {defaults.schedule})</small>
        <FieldIssues issues={d.issues} path="backups.schedule" />
      </div>
      <div>
        {KEEP.map((k) => (
          <label key={k} style={{ marginRight: 12 }}>{t.keepLabels[k]} <input type="number" min={1} style={{ width: 60 }} value={b.retention?.[k] ?? ''} placeholder={String(defaults.retention[k])}
            onChange={(e) => edit(patchBackups(top, { retention: { ...b.retention, [k]: numOrUndef(e.target.value) } }))} /></label>
        ))}
        <small>({t.defaultWord}: {KEEP.map((k) => defaults.retention[k]).join('/')})</small>
        <FieldIssues issues={d.issues} path="backups.retention" deep />
      </div>
      <div>
        <label>{t.dir} <input value={b.local_dir ?? ''} placeholder={defaults.local_dir} size={30} onChange={(e) => edit(patchBackups(top, { local_dir: e.target.value }))} /></label> <small>({t.defaultWord}: {defaults.local_dir})</small>
        <FieldIssues issues={d.issues} path="backups.local_dir" />
      </div>
      <div>
        <label>Telegram{' '}
          <select value={b.telegram === undefined ? '' : String(b.telegram)} onChange={(e) => edit(patchBackups(top, { telegram: e.target.value === '' ? undefined : e.target.value === 'true' }))}>
            <option value="">{t.telegramDefault}</option>
            <option value="true">{t.telegramOn}</option>
            <option value="false">{t.telegramOff}</option>
          </select>
        </label>
        <FieldIssues issues={d.issues} path="backups.telegram" />
      </div>
      <p>
        <button onClick={() => void d.validate(top)}>{text.validate}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected)}>{t.saveDraft}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected).then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button> {d.status}
      </p>
    </>
  );
}

export function Backups() {
  const [data, setData] = useState<BackupsData | null>(null);
  const [warns, setWarns] = useState<{ code: string; message: string }[]>([]);
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [proc, setProc] = useState<number | null>(null);
  const [restore, setRestore] = useState<{ kind: 'backups' | 'transfers'; id: number; file: string; server: string } | null>(null);
  const load = useCallback(() => {
    api<BackupsData>('/api/backups').then(setData, (e: Error) => setErr(e.message));
    api<{ warnings: { code: string; message: string }[] }>('/api/backups/warnings').then((w) => setWarns(w.warnings), (e: Error) => setErr(e.message));
    api<{ transfers: TransferItem[] }>('/api/transfers').then((r) => setTransfers(r.transfers), (e: Error) => setErr(e.message));
  }, []);
  useEffect(() => void load(), [load]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setErr(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
    } catch (e) {
      setErr((e as Error).message);
    }
    load();
  };
  const start = (url: string, body: object) => act(async () => setProc((await api<{ procedure_id: number }>(url, 'POST', body)).procedure_id));
  const remove = (c: BackupCopy, force: boolean) => act(async () => {
    if (!window.confirm(force ? t.forceConfirm : t.removeConfirm(c.file))) return;
    try {
      await api(`/api/backups/${c.id}${force ? '?force=1' : ''}`, 'DELETE');
    } catch (e) {
      // файла нет на сервере: предлагаем убрать только запись
      if (e instanceof ApiError && e.body.error === 'file_missing' && window.confirm(`${e.message}\n\n${t.forceConfirm}`)) await api(`/api/backups/${c.id}?force=1`, 'DELETE');
      else throw e;
    }
  });
  const download = (id: number) => act(async () => {
    const r = await api<{ url: string }>(`/api/transfers/${id}/link`, 'POST');
    window.location.assign(r.url);
  });

  if (!data) return <><h2>{text.nav.backups}</h2>{err ? <p role="alert">{err}</p> : <p>{text.loading}</p>}</>;
  const serverIds = data.servers.map((s) => s.server);
  const row = (c: BackupCopy, orphan: boolean, running: boolean) => (
    <tr key={c.id}>
      <td>{c.id}</td><td>{c.level}</td><td>{t.scope[c.scope]}</td><td>{c.created_at}</td><td>{fmtBytes(c.bytes)}</td><td>{tgLabel(c.telegram_status)}</td>
      <td style={c.verify === 'ok' ? undefined : { color: '#8a6d00' }}>{t.verify[c.verify]}{c.verify === 'ok' && missingTables(c.verify_detail).length > 0 && <small> ({t.missingTables}: {missingTables(c.verify_detail).join(', ')})</small>}</td>
      <td>
        {!orphan && c.scope === 'service' && <button disabled={running} onClick={() => setRestore({ kind: 'backups', id: c.id, file: c.file, server: c.server })}>{t.restore}</button>}{' '}
        {!orphan && <button disabled={running} onClick={() => void act(async () => { await api(`/api/backups/${c.id}/fetch`, 'POST'); }, t.fetched)}>{t.fetch}</button>}{' '}
        <button disabled={running && !orphan} onClick={() => void remove(c, orphan)}>{orphan ? t.removeRecord : t.remove}</button>
      </td>
    </tr>
  );
  const head = <thead><tr>{Object.values(t.cols).map((c) => <th key={c}>{c}</th>)}</tr></thead>;
  return (
    <>
      <h2>{text.nav.backups}</h2>
      {err && <p role="alert">{err}</p>}
      {notice && <p role="status">{notice}</p>}
      <h3>{t.policy}</h3>
      <ul>
        <li>{t.schedule}: <code>{data.schedule}</code>; {t.nextRun}: {data.next_run ? new Date(data.next_run).toLocaleString('ru-RU') : t.unknownNext}</li>
        <li>{t.dir}: <code>{data.local_dir}</code></li>
        <li>Telegram: {data.telegram ? t.telegramOn : t.telegramOff}</li>
        <li>{t.key}: {data.key_set ? t.keySet : t.keyNone} <Link href="/settings">{t.toSettings}</Link></li>
      </ul>
      <p><small>{t.policyHint}</small></p>
      <PolicyEditor defaults={data.defaults} />
      {warns.length > 0 && <><h3>{t.warnings}</h3><ul role="status">{warns.map((w, i) => <li key={i} style={{ color: '#8a6d00' }}>{w.message}{w.code === 'no_key' && <> <Link href="/settings">{t.toSettings}</Link></>}</li>)}</ul></>}
      {proc !== null && <Procedure id={proc} onDone={load} />}
      {restore && <Restore key={`${restore.kind}${restore.id}`} {...restore} servers={serverIds} initial={restore.server} onClose={() => { setRestore(null); load(); }} />}
      {data.servers.length === 0 && <p>{t.noServers} <Link href="/modules">{t.toModules}</Link></p>}
      {data.servers.map((s) => (
        <section key={s.server}>
          <h3>{s.server}{s.running && <small> ({t.running})</small>}</h3>
          <p>
            <button disabled={s.running} onClick={() => void start('/api/backups/run', { server: s.server, scope: 'svc' })}>{t.runSvc}</button>{' '}
            {s.controller && <button disabled={s.running} onClick={() => void start('/api/backups/run', { server: s.server, scope: 'ctl' })}>{t.runCtl}</button>}{' '}
            <button disabled={s.running || s.backups.length === 0} onClick={() => void start('/api/backups/verify', { server: s.server })}>{t.verifyNow}</button>
          </p>
          {s.backups.length === 0 ? <p>{t.noCopies}</p> : <table>{head}<tbody>{s.backups.map((c) => row(c, false, s.running))}</tbody></table>}
        </section>
      ))}
      {data.orphans.length > 0 && <section><h3>{t.orphans}</h3><p><small>{t.orphansHint}</small></p><table>{head}<tbody>{data.orphans.map((c) => row(c, true, false))}</tbody></table></section>}
      <h3>{t.transfers}</h3>
      <p><small>{t.transfersHint}</small></p>
      <Upload onDone={load} />
      {transfers.length === 0 ? <p>{t.noTransfers}</p> : (
        <table>
          <thead><tr>{Object.values(t.tcols).map((c) => <th key={c}>{c}</th>)}<th>{t.cols.actions}</th></tr></thead>
          <tbody>
            {transfers.map((x) => (
              <tr key={x.id}>
                <td>{x.id}</td><td>{x.file}</td><td>{x.source === 'upload' ? t.upload : x.source}</td><td>{x.created_at}</td><td>{fmtBytes(x.bytes)}</td>
                <td>
                  {!x.file.includes('-ctl-') && <button onClick={() => setRestore({ kind: 'transfers', id: x.id, file: x.file, server: serverIds.includes(x.source) ? x.source : '' })}>{t.restore}</button>}{' '}
                  <button onClick={() => void download(x.id)}>{t.download}</button>{' '}
                  <button onClick={() => { if (window.confirm(t.removeTransferConfirm(x.file))) void act(async () => { await api(`/api/transfers/${x.id}`, 'DELETE'); }); }}>{t.remove}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
