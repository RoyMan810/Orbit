import { useEffect, useState } from 'react';
import { api, ApiError } from './api.ts';
import { Diff } from './Plan.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';

const t = text.env;
interface Param { name: string; title: string; values?: string[]; secret?: boolean; note?: string; value: string | null; set: boolean; stale: boolean }
interface EnvPlan { window_minutes: number; notes: string[]; steps: { id: string; summary: string; diff: string }[]; hash: string }

/** Параметры .env принятой установки: форма из манифеста модуля (restore: вернуть значения, заданные Orbit, без формы), план, подтверждение, ход процедуры. */
export function AdoptedEnv({ stack, restore, onClose }: { stack: string; restore?: string[]; onClose: () => void }) {
  const [data, setData] = useState<{ refusal: string | null; params: Param[] } | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [plan, setPlan] = useState<EnvPlan | null>(null);
  const [proc, setProc] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const url = `/api/adoption/env/${encodeURIComponent(stack)}`;
  const load = () => {
    setData(null);
    setForm({});
    setPlan(null);
    api<{ refusal: string | null; params: Param[] }>(url).then(setData, (e: Error) => setErr(e.message));
  };
  const post = async (confirm: boolean) => {
    setErr(null);
    setBusy(true);
    try {
      const r = await api<{ plan?: EnvPlan; procedure_id?: number }>(url, 'POST', { ...(restore ? { restore } : { set: form }), ...(confirm ? { confirm: true, confirm_dangerous: true, hash: plan!.hash } : {}) });
      if (r.plan) setPlan(r.plan);
      if (r.procedure_id) setProc(r.procedure_id);
    } catch (e) {
      setPlan(null);
      if (e instanceof ApiError && e.body.error === 'plan_stale') {
        await post(false);
        return setErr((m) => m ?? t.stale);
      }
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => { if (restore) void post(false); else load(); }, [url]);
  // поле вернули к прежнему значению: в запрос оно не входит
  const edit = (p: Param, v: string) => {
    setPlan(null);
    const same = !p.stale && v === (p.secret ? '' : (p.value ?? ''));
    setForm((f) => Object.fromEntries([...Object.entries(f).filter(([k]) => k !== p.name), ...(same ? [] : [[p.name, v]])]));
  };
  return (
    <section style={{ border: '1px solid #888', padding: 12, margin: '8px 0' }}>
      <strong>{restore ? t.restoreTitle(restore) : t.title}: {stack}</strong>
      {err && <p role="alert">{err}</p>}
      {!data && !plan && !err && <p>{t.loading}</p>}
      {data?.refusal && <p role="alert">{t.refused}: {data.refusal}</p>}
      {data && !data.refusal && proc === null && (
        <form onSubmit={(e) => { e.preventDefault(); void post(false); }}>
          <p><small>{t.hint}</small></p>
          {data.params.map((p) => (
            <p key={p.name}>
              <label>{p.title} (<code>{p.name}</code>):{' '}
                {p.values
                  ? <select value={form[p.name] ?? p.value ?? ''} onChange={(e) => edit(p, e.target.value)}>{!p.values.includes(p.value ?? '') && <option value={p.value ?? ''}>{p.value || t.unset}</option>}{p.values.map((v) => <option key={v}>{v}</option>)}</select>
                  : <input type={p.secret ? 'password' : 'text'} autoComplete="off" value={form[p.name] ?? (p.secret ? '' : (p.value ?? ''))} onChange={(e) => edit(p, e.target.value)} />}
              </label>
              {p.secret ? <small> {p.set ? `${t.secretSet}; ${t.secretKeep}` : t.unset}</small> : !p.set && <small> {t.unset}</small>}
              {p.stale && <><br /><small>{t.notApplied}</small>{!p.secret && form[p.name] === undefined && <> <button type="button" onClick={() => edit(p, p.value ?? '')}>{t.applyFile}</button></>}</>}
              {p.note && <><br /><small>{p.note}</small></>}
            </p>
          ))}
          <button disabled={busy || Object.keys(form).length === 0}>{t.plan}</button>
        </form>
      )}
      {plan && proc === null && (
        <div role="alertdialog" style={{ border: '2px solid #b00020', padding: 12, marginTop: 8 }}>
          {plan.notes.length > 0 && <ul>{plan.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
          {plan.steps.map((s) => <div key={s.id}><strong style={{ color: '#b00020' }}>{text.plan.dangerous} </strong>{s.summary}<Diff diff={s.diff} /></div>)}
          <p>{text.updates.window(plan.window_minutes)}</p>
          <button disabled={busy} onClick={() => void post(true)}>{t.apply}</button>
        </div>
      )}
      {proc !== null && <Procedure id={proc} />}
      <p><button onClick={onClose}>{t.cancel}</button></p>
    </section>
  );
}
