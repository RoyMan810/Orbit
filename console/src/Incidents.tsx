import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { fmtDuration, incidentDuration, normalizeWindow, type Incident, type MaintenanceWindow, type WindowForm } from './lib.ts';
import { text } from './text.ts';

const t = text.incidents;
const at = (iso: string) => new Date(iso).toLocaleString('ru-RU');
const emptyForm: WindowForm = { title: '', starts_at: '', duration: '60', repeat: 'none', scope: '' };

interface Detail { incident: Incident; signals: { check_id: string; point: string; role: string; at: string; title: string | null }[]; absorbed: Incident[] }

function Table({ list, all }: { list: Incident[]; all: Incident[] }) {
  const [open, setOpen] = useState<number | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const wanted = useRef<number | null>(null); // запоздавший ответ прежнего инцидента не показывается под новым
  const toggle = (id: number) => {
    wanted.current = open === id ? null : id;
    if (open === id) return setOpen(null);
    setOpen(id);
    setDetail(null);
    setErr(null);
    api<Detail>(`/api/incidents/${id}`).then((d) => { if (wanted.current === id) setDetail(d); }, (e: Error) => { if (wanted.current === id) setErr(e.message); });
  };
  // ссылка из Telegram: /incidents/<id>
  useEffect(() => {
    const id = Number(location.pathname.split('/')[2]);
    if (list.some((i) => i.id === id)) toggle(id);
  }, []);
  if (!list.length) return <p>{t.none}</p>;
  const now = Date.now();
  return (
    <table>
      <thead><tr><th>{t.cols.object}</th><th>{t.cols.cause}</th><th>{t.cols.started}</th><th>{t.cols.duration}</th><th>{t.cols.ended}</th><th>{t.cols.state}</th><th /></tr></thead>
      <tbody>
        {list.flatMap((i) => [
          <tr key={i.id}>
            <td>{i.object}</td><td>{i.title}{i.message && <> — {i.message}</>}</td><td>{at(i.started_at)}</td>
            <td>{fmtDuration(incidentDuration(i, now))}</td><td>{i.closed_at ? at(i.closed_at) : '—'}</td>
            <td>
              {i.state === 'absorbed' ? t.absorbedBy(all.find((x) => x.id === i.parent_id)?.object ?? `#${i.parent_id}`) : i.state === 'open' ? t.stillOpen : text.incidents.closed.toLowerCase()}
              {i.reopen_count > 0 && <> ({t.reopened(i.reopen_count)})</>}
            </td>
            <td><button onClick={() => toggle(i.id)}>{open === i.id ? t.hide : t.details}</button></td>
          </tr>,
          open === i.id && (
            <tr key={`${i.id}d`}><td colSpan={7}>
              {err && <span role="alert">{err}</span>}
              {detail && (
                <>
                  <strong>{t.signals}</strong>
                  <ul>{detail.signals.map((s, n) => <li key={n}>{s.title ?? s.check_id}{s.point && ` (${s.point})`}: {t.role[s.role as keyof typeof t.role] ?? s.role}, {at(s.at)}</li>)}</ul>
                  {detail.absorbed.length > 0 && <><strong>{t.absorbed}</strong><ul>{detail.absorbed.map((a) => <li key={a.id}>{a.object}: {a.title}</li>)}</ul></>}
                </>
              )}
            </td></tr>
          ),
        ])}
      </tbody>
    </table>
  );
}

function Windows() {
  const [list, setList] = useState<MaintenanceWindow[] | null>(null);
  const [form, setForm] = useState<WindowForm>(emptyForm);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => api<MaintenanceWindow[]>('/api/maintenance/windows').then(setList, (e: Error) => setErr(e.message)), []);
  useEffect(() => void load(), [load]);
  const create = async () => {
    const body = normalizeWindow(form);
    if (!body) return setErr(t.badForm);
    try {
      await api('/api/maintenance/windows', 'POST', body);
      setForm(emptyForm);
      setErr(null);
      await load();
    } catch (e) { setErr((e as Error).message); }
  };
  const remove = async (id: number) => {
    try { await api(`/api/maintenance/windows/${id}`, 'DELETE'); setErr(null); await load(); } catch (e) { setErr((e as Error).message); }
  };
  const set = (p: Partial<WindowForm>) => setForm({ ...form, ...p });
  return (
    <>
      <h3>{t.windows}</h3>
      <p>{t.windowsHint}</p>
      {err && <p role="alert">{err}</p>}
      {!list ? !err && <p>{text.loading}</p> : list.length === 0 ? <p>{t.noWindows}</p> : (
        <ul>
          {list.map((w) => (
            <li key={w.id}>
              <strong>{w.title || `#${w.id}`}</strong>: {at(w.starts_at)}, {fmtDuration(w.duration_minutes * 60_000)}, {t.repeat[w.repeat]}, {w.scope.length ? w.scope.join(', ') : t.wAll}{' '}
              <button onClick={() => void remove(w.id)}>{t.remove}</button>
            </li>
          ))}
        </ul>
      )}
      <fieldset>
        <label>{t.wTitle} <input value={form.title} onChange={(e) => set({ title: e.target.value })} /></label>{' '}
        <label>{t.wStart} <input type="datetime-local" value={form.starts_at} onChange={(e) => set({ starts_at: e.target.value })} /></label>{' '}
        <label>{t.wMinutes} <input type="number" min={1} max={10080} value={form.duration} onChange={(e) => set({ duration: e.target.value })} style={{ width: 80 }} /></label>{' '}
        <label>{t.wRepeat}{' '}
          <select value={form.repeat} onChange={(e) => set({ repeat: e.target.value })}>
            {(['none', 'daily', 'weekly'] as const).map((r) => <option key={r} value={r}>{t.repeat[r]}</option>)}
          </select>
        </label>
        <div><label>{t.wScope} <input value={form.scope} onChange={(e) => set({ scope: e.target.value })} size={40} placeholder={t.wAll} /></label></div>
        <button onClick={() => void create()}>{t.create}</button>
      </fieldset>
    </>
  );
}

export function Incidents() {
  const [openList, setOpenList] = useState<Incident[] | null>(null);
  const [closedList, setClosedList] = useState<Incident[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    // открытые (с поглощёнными) без ограничения, закрытые последние 200: старый открытый инцидент не вытесняется
    api<Incident[]>('/api/incidents?state=open').then(setOpenList, (e: Error) => setErr(e.message));
    api<Incident[]>('/api/incidents?state=closed&limit=200').then(setClosedList, (e: Error) => setErr(e.message));
  }, []);
  const list = openList && closedList ? [...openList, ...closedList] : null;
  return (
    <>
      <h2>{text.nav.incidents}</h2>
      {err && <p role="alert">{t.loadFailed}: {err}</p>}
      {!list && !err && <p>{text.loading}</p>}
      {list && (
        <>
          <h3>{t.open}</h3>
          <Table list={openList!} all={list} />
          <h3>{t.closed}</h3>
          <Table list={closedList!} all={list} />
        </>
      )}
      <Windows />
    </>
  );
}
