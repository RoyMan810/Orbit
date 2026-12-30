import { useEffect, useState } from 'react';
import { Button, PasswordInput, Select, TextInput } from '@mantine/core';
import { api, ApiError, lostRun } from './api.ts';
import { Diff } from './Diff.tsx';
import { useDirty } from './nav.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';
import { Hint, Ic, Loading, LoadError, Notice, Status } from './ui/ui.tsx';
import c from './Adopt.module.css';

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
  const [unsure, setUnsure] = useState<string | null>(null);
  const url = `/api/adoption/env/${encodeURIComponent(stack)}`;
  useDirty(`env:${stack}`, Object.keys(form).length > 0 && proc === null);
  const load = () => {
    setErr(null);
    setData(null);
    setForm({});
    setPlan(null);
    api<{ refusal: string | null; params: Param[] }>(url).then(setData, (e: Error) => setErr(e.message));
  };
  const post = async (confirm: boolean) => {
    setErr(null);
    setUnsure(null);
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
      const lost = confirm ? await lostRun(e, 'adopted.env') : null;
      if (!lost) return setErr((e as Error).message);
      setUnsure(text.proc.lostStart(lost.id !== null));
      setProc(lost.id);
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
    <section className={c.panel}>
      <h3>{restore ? t.restoreTitle(restore) : t.title}: {stack}</h3>
      {err && (data || restore ? <Notice kind="fail" title={t.failed}>{err}</Notice> : <LoadError onRetry={load}>{err}</LoadError>)}
      {unsure && <Notice kind="unknown">{unsure}</Notice>}
      {!data && !plan && !err && !unsure && proc === null && <Loading>{t.loading}</Loading>}
      {data?.refusal && <Notice kind="warn" title={t.refused}>{data.refusal}</Notice>}
      {data && !data.refusal && proc === null && (data.params.length === 0 ? <p>{t.noParams}</p> : (
        <form onSubmit={(e) => { e.preventDefault(); void post(false); }}>
          <Hint>{t.hint}</Hint>
          <div className={c.stack}>
            {data.params.map((p) => {
              const value = form[p.name] ?? (p.secret ? '' : (p.value ?? ''));
              const state = p.secret ? (p.set ? `${t.secretSet}; ${t.secretKeep}` : t.unset) : p.set ? null : t.unset;
              const field = { maw: 560, label: p.title, description: <><code>{p.name}</code>{state && `, ${state}`}{p.note && <><br />{p.note}</>}</> };
              return (
                <div key={p.name}>
                  {p.values
                    ? <Select {...field} allowDeselect={false} value={value} onChange={(v) => edit(p, v ?? '')} data={[...(p.values.includes(p.value ?? '') ? [] : [{ value: p.value ?? '', label: p.value || t.unset }]), ...p.values.map((v) => ({ value: v, label: v }))]} />
                    : p.secret ? <PasswordInput {...field} autoComplete="off" value={value} onChange={(e) => edit(p, e.target.value)} />
                      : <TextInput {...field} autoComplete="off" value={value} onChange={(e) => edit(p, e.target.value)} />}
                  {p.stale && <Notice kind="warn" quiet action={!p.secret && form[p.name] === undefined && <Button onClick={() => edit(p, p.value ?? '')}>{t.applyFile}</Button>}>{t.notApplied}</Notice>}
                </div>
              );
            })}
          </div>
          <Button type="submit" variant={plan ? 'default' : 'filled'} leftSection={<Ic name="plan" />} disabled={busy || Object.keys(form).length === 0}>{t.plan}</Button>
        </form>
      ))}
      {plan && proc === null && (
        <div role="group" aria-label={t.planTitle} className={c.danger}>
          <h3>{t.planTitle}</h3>
          {plan.steps.map((s) => <div key={s.id}><Status kind="danger">{text.plan.dangerous}</Status><p>{s.summary}</p><Diff diff={s.diff} /></div>)}
          {plan.notes.length > 0 && <ul className={c.bullets}>{plan.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
          <p>{text.updates.window(plan.window_minutes)}</p>
          <div className={c.pick}><Button variant="filled" leftSection={<Ic name="apply" />} disabled={busy} onClick={() => void post(true)}>{t.apply}</Button></div>
        </div>
      )}
      {proc !== null && <Procedure id={proc} />}
      <div className={c.pick}><Button onClick={onClose}>{t.cancel}</Button></div>
    </section>
  );
}
