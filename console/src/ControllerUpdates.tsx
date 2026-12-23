import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { fmtBytes, pct } from './lib.ts';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';

const t = text.updates.ctl;

interface CtlImage { id: string; tag: string; image_id: string; version: string; bytes: number; loaded_at: string }
interface CtlStep { step: string; ok: boolean; error?: string; rolled_back?: boolean; note?: string }
interface CtlState {
  komodo: { current: string | null; current_error: string | null; available: string | null; verified: boolean; compatible: boolean; checked_at: string | null; error: string | null; status: 'current' | 'update_available' | 'unknown' };
  orbit: { image: string | null };
  images: CtlImage[]; running: boolean; procedure_id: number | null;
  last: { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: CtlStep[]; komodo: string | null; orbit: string | null; procedure_id: number } | null;
  servers: { name: string; state: string | null; version: string | null; behind: boolean | null }[];
  servers_error: string | null;
}
interface CtlPlan { komodo: { from: string; to: { tag: string }; verified: boolean } | null; orbit: { to: { tag: string; version: string } } | null; window_minutes: number; steps: { id: string; summary: string; dangerous: boolean }[]; hash: string }

function Upload({ onDone }: { onDone: () => void }) {
  const [progress, setProgress] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const send = (f: File) => {
    setMsg(null);
    setProgress(0);
    const x = new XMLHttpRequest();
    xhr.current = x;
    x.open('POST', '/api/updates/controller/orbit-image');
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => setProgress(pct(e.loaded, e.total));
    x.onload = () => {
      setProgress(null);
      if (x.status === 201) { setMsg(t.uploaded); onDone(); return; }
      let m = `HTTP ${x.status}`;
      try { m = (JSON.parse(x.responseText) as { message?: string }).message ?? m; } catch { /* тело не JSON */ }
      setMsg(m);
    };
    x.onerror = () => { setProgress(null); setMsg(text.error); };
    x.onabort = () => { setProgress(null); setMsg(text.backups.uploadCancelled); };
    x.send(f);
  };
  return (
    <p>
      <label>{t.upload} <input type="file" accept=".tar" disabled={progress !== null} onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = ''; }} /></label>{' '}
      {progress !== null && <><progress max={100} value={progress} /> {t.uploading(progress)} <button onClick={() => xhr.current?.abort()}>{text.updates.cancel}</button></>}
      {msg && <span role="status"> {msg}</span>}
    </p>
  );
}

/** Раздел «Контроллер»: версии, образы Orbit, план, ход (на время перезапуска Orbit связь теряется), серверы. */
export function ControllerUpdates() {
  const [s, setS] = useState<CtlState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [komodo, setKomodo] = useState(false);
  const [orbit, setOrbit] = useState('');
  const [unverifiedOk, setUnverifiedOk] = useState(false);
  const [plan, setPlan] = useState<CtlPlan | null>(null);
  const [watching, setWatching] = useState<number | null>(null);
  const [lost, setLost] = useState(false);
  const [serversProc, setServersProc] = useState<number | null>(null);
  const load = useCallback(() => api<CtlState>('/api/updates/controller').then((r) => { setS(r); setLost(false); return r; }, (e: Error) => { setErr(e.message); return null; }), []);
  useEffect(() => void load(), [load]);

  // ход обновления: опрос состояния; обрыв связи = Orbit перезапускается, опрос продолжается
  useEffect(() => {
    if (watching === null) return;
    let stop = false;
    const tick = async () => {
      try {
        const r = await api<CtlState>('/api/updates/controller');
        if (stop) return;
        setS(r); setLost(false);
        // >=: итог мог записать уже следующую процедуру; меньший номер значит, что наша ещё не записана
        if (!r.running && r.last && r.last.procedure_id >= watching) { setWatching(null); return; }
      } catch {
        if (!stop) setLost(true);
      }
      setTimeout(() => void tick(), 3000);
    };
    const first = setTimeout(() => void tick(), 3000);
    return () => { stop = true; clearTimeout(first); };
  }, [watching]);

  const body = (confirm?: { hash: string }) => ({
    ...(komodo && s?.komodo.available ? { komodo_tag: s.komodo.available } : {}), ...(orbit ? { orbit_image: orbit } : {}),
    ...(unverifiedOk ? { confirm_unverified: true } : {}), ...(confirm ? { confirm: true, hash: confirm.hash, confirm_dangerous: true } : {}),
  });
  const show = async () => {
    setErr(null);
    try {
      setPlan((await api<{ plan: CtlPlan }>('/api/updates/controller', 'POST', body())).plan);
    } catch (e) {
      setPlan(null);
      setErr((e as Error).message);
    }
  };
  const run = async () => {
    if (!plan) return;
    setErr(null);
    try {
      const r = await api<{ procedure_id: number }>('/api/updates/controller', 'POST', body({ hash: plan.hash }));
      setPlan(null);
      setWatching(r.procedure_id);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'plan_stale') { setErr(t.stale); await show(); } else setErr((e as Error).message);
    }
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
      <h4>{t.orbit}</h4>
      <p><small>{t.orbitHint}</small></p>
      <p>{t.orbitCurrent}: <code>{s.orbit.image ?? t.unknown}</code></p>
      {s.images.length === 0 ? <p>{t.noImages}</p> : (
        <ul>{s.images.map((i) => <li key={i.id}>{i.tag} ({i.version}, {fmtBytes(i.bytes)}) <button disabled={busy} onClick={() => void del(i.id)}>{t.del}</button></li>)}</ul>
      )}
      <Upload onDone={() => void load()} />
      {!busy && !plan && (
        <p>
          {k.status === 'update_available' && k.available && !k.compatible && <strong role="alert" style={{ color: '#b00020' }}>{t.incompatible(k.available)}</strong>}
          {k.status === 'update_available' && k.available && k.compatible && <label><input type="checkbox" checked={komodo} onChange={(e) => { setKomodo(e.target.checked); setUnverifiedOk(false); }} /> {t.selectKomodo(k.available)}</label>}{' '}
          {s.images.length > 0 && (
            <label>{t.selectOrbit}{' '}
              <select value={orbit} onChange={(e) => setOrbit(e.target.value)}><option value="">{t.none}</option>{s.images.map((i) => <option key={i.id} value={i.id}>{i.tag}</option>)}</select>
            </label>
          )}
          {needUnverified && <label role="alert"> <input type="checkbox" checked={unverifiedOk} onChange={(e) => setUnverifiedOk(e.target.checked)} /> {t.unverified}. {t.confirmUnverified}</label>}{' '}
          <button disabled={(!komodo && !orbit) || (needUnverified && !unverifiedOk)} onClick={() => void show()}>{t.plan}</button>
        </p>
      )}
      {plan && !busy && (
        <div style={{ border: '1px solid #888', padding: 12, margin: '8px 0' }}>
          <strong>{t.planTitle}</strong>
          <p>{t.window(plan.window_minutes)}</p>
          {plan.steps.map((x) => (
            <div key={x.id} style={x.dangerous ? { borderLeft: '4px solid #b00020', paddingLeft: 8 } : { paddingLeft: 12 }}>
              {x.dangerous && <strong style={{ color: '#b00020' }}>{text.plan.dangerous} </strong>}{x.summary}
            </div>
          ))}
          <div role="alertdialog" style={{ border: '2px solid #b00020', padding: 12, marginTop: 8 }}>
            <strong>{t.danger}</strong>{dangerous.length > 0 && <ul>{dangerous.map((x) => <li key={x.id}>{x.summary}</li>)}</ul>}
            <button onClick={() => void run()}>{t.confirm}</button> <button onClick={() => setPlan(null)}>{text.updates.cancel}</button>
          </div>
        </div>
      )}
      {busy && <p role="status">{lost ? t.restarting : t.running}{s.procedure_id !== null && <> (#{s.procedure_id})</>}</p>}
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

