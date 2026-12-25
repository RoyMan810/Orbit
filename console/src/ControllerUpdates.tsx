import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, useAction } from './api.ts';
import { canPlanController, fmtBytes, isImageFile, needsUnsignedOk, orbitReleaseView, pct, updateOutcome, watchStep, when, type OrbitState, type UpdateWatch } from './lib.ts';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';

const t = text.updates.ctl;
const RED = { color: '#b00020' };

interface CtlImage { id: string; tag: string; image_id: string; version: string; bytes: number; loaded_at: string; sha256?: string; signed?: boolean; signature_note?: string | null }
interface CtlStep { step: string; ok: boolean; error?: string; rolled_back?: boolean; note?: string }
interface CtlState {
  komodo: { current: string | null; current_error: string | null; available: string | null; verified: boolean; compatible: boolean; checked_at: string | null; error: string | null; status: 'current' | 'update_available' | 'unknown' };
  orbit: OrbitState;
  images: CtlImage[]; running: boolean; procedure_id: number | null;
  last: { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: CtlStep[]; komodo: string | null; orbit: string | null; procedure_id: number } | null;
  servers: { name: string; state: string | null; version: string | null; behind: boolean | null }[];
  servers_error: string | null;
}
interface CtlPlan { komodo: { from: string; to: { tag: string }; verified: boolean } | null; orbit: { to: { tag: string; version: string }; signed: boolean; compose_diff: string[] } | null; window_minutes: number; steps: { id: string; summary: string; dangerous: boolean }[]; hash: string }

function Upload({ onDone }: { onDone: () => void }) {
  const [progress, setProgress] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const [sent, setSent] = useState(false);
  const send = (f: File) => {
    if (!isImageFile(f.name)) { setMsg(t.badExtension); return; }
    setMsg(null);
    setProgress(0);
    setSent(false);
    let transferred = false;
    const x = new XMLHttpRequest();
    xhr.current = x;
    x.open('POST', '/api/updates/controller/orbit-image');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => setProgress(pct(e.loaded, e.total));
    x.upload.onload = () => { transferred = true; setSent(true); };
    // связь пропала или ожидание прервано после передачи: образ мог загрузиться
    const lost = (msg: string) => { setProgress(null); setMsg(transferred ? t.uploadUnknown : msg); if (transferred) onDone(); };
    x.onload = () => {
      setProgress(null);
      if (x.status === 201) { setMsg(t.uploaded); onDone(); return; }
      let m = `HTTP ${x.status}`;
      try { m = (JSON.parse(x.responseText) as { message?: string }).message ?? m; } catch { /* тело не JSON */ }
      setMsg(m);
    };
    x.onerror = () => lost(text.error);
    x.onabort = () => lost(text.backups.uploadCancelled);
    x.send(f);
  };
  return (
    <p>
      <label>{t.upload} <input type="file" accept=".tar,.tar.gz,.tgz,.gz" disabled={progress !== null} onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = ''; }} /></label>{' '}
      {progress !== null && <><progress max={100} value={sent ? undefined : progress} /> <span role={sent ? 'status' : undefined}>{sent ? t.processing : t.uploading(progress)}</span> <button onClick={() => xhr.current?.abort()}>{sent ? t.stopWaiting : text.updates.cancel}</button></>}
      {msg && <span role="status"> {msg}</span>}
    </p>
  );
}

/** Подпись файла образа у контроллера без интернета: SHA256SUMS и SHA256SUMS.sig из релиза. */
function Signature({ image, disabled, onDone }: { image: CtlImage; disabled: boolean; onDone: () => void }) {
  const [sums, setSums] = useState<File | null>(null);
  const [sig, setSig] = useState<File | null>(null);
  const { busy, message, run } = useAction();
  const send = () => run(async () => {
    const signature = btoa(String.fromCharCode(...new Uint8Array(await sig!.arrayBuffer())));
    await api(`/api/updates/controller/orbit-image/${image.id}/signature`, 'POST', { sha256sums: await sums!.text(), signature });
    onDone();
    return t.signatureOk;
  });
  return (
    <fieldset disabled={disabled || busy}>
      <legend>{t.signatureFor(image.tag)}</legend>
      <label>{t.sums} <input type="file" onChange={(e) => setSums(e.target.files?.[0] ?? null)} /></label>{' '}
      <label>{t.sig} <input type="file" accept=".sig" onChange={(e) => setSig(e.target.files?.[0] ?? null)} /></label>{' '}
      <button disabled={!sums || !sig} onClick={() => void send()}>{t.checkSignature}</button>
      {message && <span role={message.error ? 'alert' : 'status'}> {message.text}</span>}
    </fieldset>
  );
}

/** Раздел «Контроллер»: версии, образы Orbit, план, ход (на время перезапуска Orbit связь теряется), серверы. */
export function ControllerUpdates({ revision }: { revision: number }) {
  const [s, setS] = useState<CtlState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [komodo, setKomodo] = useState(false);
  const [orbit, setOrbit] = useState('');
  const [unverifiedOk, setUnverifiedOk] = useState(false);
  const [unsignedOk, setUnsignedOk] = useState(false);
  // план вместе с запросом, по которому он построен: подтверждается ровно то, что показано
  const [planned, setPlanned] = useState<{ plan: CtlPlan; req: object } | null>(null);
  const [waiting, setWaiting] = useState<'release' | 'plan' | 'run' | null>(null);
  const planBox = useRef<HTMLDivElement>(null);
  const [watching, setWatching] = useState<UpdateWatch | null>(null);
  const [relogin, setRelogin] = useState(false);
  const [lost, setLost] = useState(false);
  const [serversProc, setServersProc] = useState<number | null>(null);
  const load = useCallback(() => api<CtlState>('/api/updates/controller').then((r) => {
    setS(r); setLost(false);
    // идущее обновление (после перезагрузки страницы или потерянного ответа) тоже опрашивается
    if (r.running) setWatching((w) => w ?? { procedureId: r.procedure_id, after: r.last?.procedure_id ?? 0 });
  }, (e: Error) => setErr(e.message)), []);
  useEffect(() => void load(), [load, revision]);
  // кнопка, открывшая план, исчезает: фокус переходит на план
  useEffect(() => planBox.current?.focus(), [planned]);

  // ход обновления: опрос состояния; обрыв связи = Orbit перезапускается, опрос продолжается; 401 = перезапустился, нужен вход
  useEffect(() => {
    if (watching === null) return;
    let stop = false;
    let watch = watching;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const res = await api<CtlState>('/api/updates/controller').then((state) => ({ state }), (e: Error) => ({ status: e instanceof ApiError ? e.status : undefined }));
      if (stop) return;
      if ('state' in res) setS(res.state);
      const step = watchStep(watch, res);
      if (step.next === 'done') { setWatching(null); setLost(false); return; }
      if (step.next === 'relogin') { setRelogin(true); return; }
      watch = step.watch;
      setLost(step.lost);
      timer = setTimeout(() => void tick(), 3000);
    };
    timer = setTimeout(() => void tick(), 3000);
    return () => { stop = true; clearTimeout(timer); };
  }, [watching]);

  /** true, если план получен. */
  const show = async (req: object): Promise<boolean> => {
    setErr(null);
    setWaiting('orbit_release' in req ? 'release' : 'plan');
    let ok = false;
    try {
      setPlanned({ plan: (await api<{ plan: CtlPlan }>('/api/updates/controller', 'POST', req)).plan, req });
      ok = true;
    } catch (e) {
      setPlanned(null);
      const refused = updateOutcome(e instanceof ApiError ? e.status : undefined, e instanceof ApiError ? e.body.error : undefined) === 'refused';
      setErr(refused ? (e as Error).message : t.planLost);
    }
    setWaiting(null);
    return ok;
  };
  const run = async () => {
    if (!planned) return;
    const { plan, req } = planned;
    setErr(null);
    setWaiting('run');
    try {
      const r = await api<{ procedure_id: number }>('/api/updates/controller', 'POST', { ...req, confirm: true, hash: plan.hash, confirm_dangerous: true });
      setPlanned(null);
      setWatching({ procedureId: r.procedure_id, after: 0 });
    } catch (e) {
      const body = e instanceof ApiError ? e.body : null;
      if (body?.error === 'plan_stale') { if (await show(req)) setErr(t.stale); }
      else if (updateOutcome(e instanceof ApiError ? e.status : undefined, body?.error) === 'refused') setErr((e as Error).message);
      else { setPlanned(null); await load(); setErr(t.outcomeUnknown); }
    }
    setWaiting(null);
  };
  const del = async (id: string) => {
    if (!window.confirm(t.delConfirm)) return;
    try { await api(`/api/updates/controller/orbit-image/${id}`, 'DELETE'); } catch (e) { setErr((e as Error).message); }
    void load();
  };
  const updateServers = async () => {
    setErr(null);
    try { setServersProc((await api<{ procedure_id: number }>('/api/updates/controller/servers', 'POST')).procedure_id); } catch (e) { setErr((e as Error).message); }
  };

  if (!s) return <section><h3>{t.title}</h3>{err ? <p role="alert">{err}</p> : <p>{text.loading}</p>}</section>;
  const busy = s.running || watching !== null;
  const plan = planned?.plan;
  const o = s.orbit;
  const release = orbitReleaseView(o);
  const image = s.images.find((i) => i.id === orbit);
  const k = s.komodo;
  const dangerous = plan?.steps.filter((x) => x.dangerous) ?? [];
  const needUnverified = komodo && !k.verified;
  return (
    <section>
      <h3>{t.title}</h3>
      <p>{t.intro}</p>
      {err && <p role="alert">{err}</p>}
      <table>
        <thead><tr><th>{t.komodo}</th><th>{t.current}</th><th>{t.available}</th><th>{text.updates.cols.verified}</th><th>{text.updates.cols.status}</th></tr></thead>
        <tbody><tr>
          <td>Komodo</td><td>{k.current ?? t.unknown}</td><td>{k.available ?? '—'}</td>
          <td>{!k.checked_at ? '—' : k.verified ? text.updates.verifiedYes : <strong style={{ color: '#b00020' }}>{text.updates.verifiedNo}</strong>}</td>
          <td>{text.updates.status[k.status]}{(k.error ?? k.current_error) && <div role="alert" style={{ color: '#b00020' }}>{t.checkError((k.error ?? k.current_error)!)}</div>}</td>
        </tr></tbody>
      </table>
      <h4>{t.release.title}</h4>
      <p>{t.release.version(o.version)}</p>
      <p role={release.kind === 'failed' || release.kind === 'unsigned' ? 'alert' : undefined} style={release.kind === 'failed' || release.kind === 'unsigned' ? RED : undefined}>
        {release.kind === 'available' ? <strong>{release.text}</strong> : release.text}
        {o.available && <>
          {o.available.prerelease && <> ({t.release.prerelease})</>}{' '}
          <a href={o.available.url} target="_blank" rel="noreferrer">{t.release.notes}</a>
          {o.available.commit && <> {t.release.commit}: <code>{o.available.commit.slice(0, 12)}</code></>}
        </>}
      </p>
      {o.checked_at && <p><small>{t.release.checkedAt(when(o.checked_at), !o.error)}</small></p>}
      {release.offer && !busy && !planned && <p><button disabled={waiting !== null} onClick={() => void show({ orbit_release: release.offer })}>{t.release.update(release.offer)}</button></p>}
      <h4>{t.orbit}</h4>
      <p><small>{t.orbitHint}</small></p>
      <p>{t.orbitCurrent}: <code>{s.orbit.image ?? t.unknown}</code></p>
      {s.images.length === 0 ? <p>{t.noImages}</p> : (
        <ul>{s.images.map((i) => (
          <li key={i.id}>
            {i.tag} ({i.version}, {fmtBytes(i.bytes)}), {i.signed ? t.signed : <strong style={RED}>{t.notSigned(i.signature_note ?? t.noSignature)}</strong>}{' '}
            <button disabled={busy} aria-label={`${t.del}: ${i.tag}`} onClick={() => void del(i.id)}>{t.del}</button>
            {!i.signed && i.sha256 && <Signature image={i} disabled={busy} onDone={() => void load()} />}
          </li>
        ))}</ul>
      )}
      <Upload onDone={() => void load()} />
      {waiting && <p role="status">{waiting === 'release' ? t.preparingRelease : waiting === 'plan' ? t.preparing : t.starting}</p>}
      {!busy && !planned && (
        <p>
          {k.status === 'update_available' && k.available && !k.compatible && <strong role="alert" style={{ color: '#b00020' }}>{t.incompatible(k.available)}</strong>}
          {k.status === 'update_available' && k.available && k.compatible && <label><input type="checkbox" checked={komodo} onChange={(e) => { setKomodo(e.target.checked); setUnverifiedOk(false); }} /> {t.selectKomodo(k.available)}</label>}{' '}
          {s.images.length > 0 && (
            <label>{t.selectOrbit}{' '}
              <select value={orbit} onChange={(e) => { setOrbit(e.target.value); setUnsignedOk(false); }}><option value="">{t.none}</option>{s.images.map((i) => <option key={i.id} value={i.id}>{i.tag}</option>)}</select>
            </label>
          )}
          {needUnverified && <label role="alert"> <input type="checkbox" checked={unverifiedOk} onChange={(e) => setUnverifiedOk(e.target.checked)} /> {t.unverified}. {t.confirmUnverified}</label>}{' '}
          {needsUnsignedOk(image) && <label style={RED}> <input type="checkbox" checked={unsignedOk} onChange={(e) => setUnsignedOk(e.target.checked)} /> {t.unsignedOk}</label>}{' '}
          <button disabled={waiting !== null || !canPlanController({ komodo, needUnverified, unverifiedOk, image, unsignedOk })} onClick={() => void show({
            ...(komodo && k.available ? { komodo_tag: k.available } : {}), ...(image ? { orbit_image: image.id } : {}),
            ...(needUnverified && unverifiedOk ? { confirm_unverified: true } : {}), ...(needsUnsignedOk(image) && unsignedOk ? { confirm_unsigned: true } : {}),
          })}>{t.plan}</button>
        </p>
      )}
      {plan && !busy && (
        <div ref={planBox} tabIndex={-1} style={{ border: '1px solid #888', padding: 12, margin: '8px 0' }}>
          <strong>{t.planTitle}</strong>
          <p>{t.window(plan.window_minutes)}</p>
          {plan.steps.map((x) => (
            <div key={x.id} style={x.dangerous ? { borderLeft: '4px solid #b00020', paddingLeft: 8 } : { paddingLeft: 12 }}>
              {x.dangerous && <strong style={{ color: '#b00020' }}>{text.plan.dangerous} </strong>}{x.summary}
            </div>
          ))}
          {plan.orbit && <>
            <p><strong>{t.restart}</strong></p>
            {plan.orbit.compose_diff.length ? <>
              <p>{t.composeDiff}:</p>
              <ul>{plan.orbit.compose_diff.map((x) => <li key={x}><code>{x}</code></li>)}</ul>
            </> : <p>{t.noComposeDiff}</p>}
          </>}
          <div role="alertdialog" aria-label={t.danger} style={{ border: '2px solid #b00020', padding: 12, marginTop: 8 }}>
            {plan.orbit && !plan.orbit.signed && <p><strong style={RED}>{t.unsignedDanger}</strong></p>}
            <strong>{t.danger}</strong>{dangerous.length > 0 && <ul>{dangerous.map((x) => <li key={x.id}>{x.summary}</li>)}</ul>}
            <button disabled={waiting !== null} onClick={() => void run()}>{t.confirm}</button> <button disabled={waiting !== null} onClick={() => setPlanned(null)}>{text.updates.cancel}</button>
          </div>
        </div>
      )}
      {busy && relogin && <p role="alert">{t.relogin} <button onClick={() => window.location.reload()}>{t.reload}</button></p>}
      {busy && !relogin && <p role="status">{lost ? t.restarting : t.running}{s.procedure_id !== null && <> (#{s.procedure_id})</>}</p>}
      {s.last && (
        <div>
          <h4>{t.last}</h4>
          <p>{new Date(s.last.at).toLocaleString()}: {t.res[s.last.state]}{s.last.error ? ` (${s.last.error})` : ''}</p>
          <ul>{s.last.steps.map((x) => <li key={x.step}>{x.step}: {x.ok ? 'ок' : `сбой${x.rolled_back ? `, ${t.rolledBack}` : ''}`}{x.note ? ` (${x.note})` : ''}</li>)}</ul>
        </div>
      )}
      <h4>{t.servers}</h4>
      <p><small>{t.serversHint}</small></p>
      {s.servers_error && <p role="alert">{t.serversUnknown(s.servers_error)}</p>}
      {s.servers.length > 0 && <ul>{s.servers.map((x) => <li key={x.name}>{x.name}: {x.version ?? '—'} ({x.state ?? '—'}) {x.behind === null ? t.unknown : x.behind ? <strong style={{ color: '#8a6d00' }}>{t.behind}</strong> : t.actual}</li>)}</ul>}
      <p><button disabled={busy || serversProc !== null || !!s.servers_error || !s.servers.some((x) => x.behind)} onClick={() => void updateServers()}>{t.updateServers}</button></p>
      {serversProc !== null && <Procedure id={serversProc} onDone={() => { setServersProc(null); void load(); }} />}
    </section>
  );
}

