import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, NumberInput, Select, Table, TextInput } from '@mantine/core';
import { api } from './api.ts';
import { fmtDuration, incidentDuration, normalizeWindow, roleTitles, when, type Incident, type MaintenanceWindow, type ModuleInfo, type RoleTitle, type WindowForm } from './lib.ts';
import { incidentText, isLoad, objectName, openState, signalName, unreadLoad } from './overview.ts';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Hint, Ic, Loading, LoadError, Notice, Page, Section, Status } from './ui/ui.tsx';
import c from './Incidents.module.css';

const t = text.incidents;
const emptyForm: WindowForm = { title: '', starts_at: '', duration: '60', repeat: 'none', scope: '' };

interface Detail { incident: Incident; signals: { check_id: string; point: string; role: string; at: string; title: string | null }[]; absorbed: Incident[] }

function State({ i, all, title }: { i: Incident; all: Incident[]; title: RoleTitle }) {
  const parent = all.find((x) => x.id === i.parent_id)?.object;
  return (
    <>
      {i.state === 'open' ? <Status kind={openState(i).kind}>{openState(i).label}</Status> : i.state === 'absorbed' ? <Status kind="skipped">{t.isAbsorbed}</Status> : <Status kind="disabled">{t.isClosed}</Status>}
      {i.state === 'absorbed' && <div><Hint>{t.absorbedBy(parent ? objectName(parent, title) : `#${i.parent_id}`)}</Hint></div>}
      {i.reopen_count > 0 && <div><Hint>{t.reopened(i.reopen_count)}</Hint></div>}
    </>
  );
}

function List({ list, all, none, title }: { list: Incident[]; all: Incident[]; none: string; title: RoleTitle }) {
  const [open, setOpen] = useState<number | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const wanted = useRef<number | null>(null); // запоздавший ответ прежнего инцидента не показывается под новым
  const loadDetail = (id: number) => {
    setDetail(null);
    setErr(null);
    api<Detail>(`/api/incidents/${id}`).then((d) => { if (wanted.current === id) setDetail(d); }, (e: Error) => { if (wanted.current === id) setErr(e.message); });
  };
  const toggle = (id: number) => {
    wanted.current = open === id ? null : id;
    if (open === id) return setOpen(null);
    setOpen(id);
    loadDetail(id);
  };
  // ссылка из Telegram: /incidents/<id>
  useEffect(() => {
    const id = Number(location.pathname.split('/')[2]);
    if (list.some((i) => i.id === id)) toggle(id);
  }, []);
  if (!list.length) return <Empty>{none}</Empty>;
  const now = Date.now();
  return (
    <Table>
      <Table.Thead><Table.Tr><Table.Th w="19%">{t.cols.object}</Table.Th><Table.Th>{t.cols.cause}</Table.Th><Table.Th w={106}>{t.cols.started}</Table.Th><Table.Th w={106}>{t.cols.ended}</Table.Th><Table.Th w={116}>{t.cols.duration}</Table.Th><Table.Th w={160}>{t.cols.state}</Table.Th><Table.Th w={140} aria-label={t.details} /></Table.Tr></Table.Thead>
      <Table.Tbody>
        {list.flatMap((i) => [
          <Table.Tr key={i.id} className={open === i.id ? c.opened : undefined}>
            <Table.Td><strong>{objectName(i.object, title)}</strong><div><Hint>{i.object}</Hint></div></Table.Td><Table.Td>{incidentText(i)}{i.message && !isLoad(i.object) && <div><Hint>{i.message}</Hint></div>}</Table.Td><Table.Td>{when(i.started_at)}</Table.Td>
            <Table.Td>{i.closed_at ? when(i.closed_at) : '—'}</Table.Td><Table.Td>{fmtDuration(incidentDuration(i, now))}</Table.Td>
            <Table.Td><State i={i} all={all} title={title} /></Table.Td>
            <Table.Td><Button aria-expanded={open === i.id} onClick={() => toggle(i.id)}>{open === i.id ? t.hide : t.details}</Button></Table.Td>
          </Table.Tr>,
          open === i.id && (
            <Table.Tr key={`${i.id}d`}><Table.Td colSpan={7} className={c.detail}>
              {err ? <LoadError onRetry={() => loadDetail(i.id)}>{err}</LoadError> : !detail ? <Loading /> : (
                <>
                  {unreadLoad(i) && <p>{i.message}</p>}
                  <h3>{t.signals}</h3>
                  {detail.signals.length === 0 ? <Hint>{t.noSignals}</Hint> : <ul>{detail.signals.map((s, n) => <li key={n}>{signalName(s, i.object, title)}{s.point && ` (${t.point(s.point)})`}: {t.role[s.role as keyof typeof t.role] ?? s.role}, {when(s.at)}</li>)}</ul>}
                  {detail.absorbed.length > 0 && <><h3>{t.absorbed}</h3><ul>{detail.absorbed.map((a) => <li key={a.id}>{isLoad(a.object) ? incidentText(a) : `${objectName(a.object, title)}: ${a.title}`}</li>)}</ul></>}
                </>
              )}
            </Table.Td></Table.Tr>
          ),
        ])}
      </Table.Tbody>
    </Table>
  );
}

function Windows({ title }: { title: RoleTitle }) {
  const [list, setList] = useState<MaintenanceWindow[] | null>(null);
  const [form, setForm] = useState<WindowForm>(emptyForm);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<MaintenanceWindow[]>('/api/maintenance/windows').then((w) => { setList(w); setLoadErr(null); }, (e: Error) => setLoadErr(e.message)), []);
  useEffect(() => void load(), [load]);
  const create = async () => {
    const body = normalizeWindow(form);
    if (!body) return setErr(t.badForm);
    setBusy(true);
    try {
      await api('/api/maintenance/windows', 'POST', body);
      setForm(emptyForm);
      setErr(null);
      await load();
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const remove = async (w: MaintenanceWindow) => {
    if (!(await ask({ ...t.removeAsk(w.title || `#${w.id}`), danger: true }))) return;
    try { await api(`/api/maintenance/windows/${w.id}`, 'DELETE'); setErr(null); await load(); } catch (e) { setErr((e as Error).message); }
  };
  const set = (p: Partial<WindowForm>) => setForm({ ...form, ...p });
  return (
    <Section title={t.windows} hint={t.windowsHint}>
      {loadErr && <LoadError onRetry={() => void load()}>{loadErr}</LoadError>}
      {!list ? !loadErr && <Loading /> : list.length === 0 ? <Empty>{t.noWindows}</Empty> : (
        <Table>
          <Table.Thead><Table.Tr><Table.Th w="26%">{t.wTitle}</Table.Th><Table.Th w={170}>{t.wStart}</Table.Th><Table.Th w={120}>{t.cols.duration}</Table.Th><Table.Th w={130}>{t.wRepeat}</Table.Th><Table.Th>{t.wObjects}</Table.Th><Table.Th w={140} aria-label={t.remove} /></Table.Tr></Table.Thead>
          <Table.Tbody>
            {list.map((w) => (
              <Table.Tr key={w.id}>
                <Table.Td><strong>{w.title || `#${w.id}`}</strong></Table.Td><Table.Td>{when(w.starts_at)}</Table.Td><Table.Td>{fmtDuration(w.duration_minutes * 60_000)}</Table.Td><Table.Td>{t.repeat[w.repeat]}</Table.Td>
                <Table.Td>{w.scope.length ? w.scope.map((o) => objectName(o, title)).join(', ') : t.wAll}</Table.Td>
                <Table.Td><Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} onClick={() => void remove(w)}>{t.remove}</Button></Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <form className={c.form} onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <h3>{t.newWindow}</h3>
        <div className={c.grid}>
          <TextInput label={t.wTitle} value={form.title} onChange={(e) => set({ title: e.target.value })} />
          <TextInput label={t.wStart} type="datetime-local" value={form.starts_at} onChange={(e) => set({ starts_at: e.target.value })} />
          <NumberInput label={t.wMinutes} min={1} max={10080} value={form.duration} onChange={(v) => set({ duration: String(v) })} />
          <Select label={t.wRepeat} allowDeselect={false} value={form.repeat} onChange={(v) => set({ repeat: v ?? 'none' })} data={(['none', 'daily', 'weekly'] as const).map((r) => ({ value: r, label: t.repeat[r] }))} />
          <TextInput className={c.wide} label={t.wObjects} description={t.wScopeHint} value={form.scope} onChange={(e) => set({ scope: e.target.value })} />
        </div>
        {err && <Notice kind="fail">{err}</Notice>}
        <Button type="submit" variant="filled" leftSection={<Ic name="add" />} loading={busy}>{t.create}</Button>
      </form>
    </Section>
  );
}

export function Incidents() {
  const [openList, setOpenList] = useState<Incident[] | null>(null);
  const [closedList, setClosedList] = useState<Incident[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const title = roleTitles(modules);
  const load = useCallback(() => {
    setErr(null);
    api<ModuleInfo[]>('/api/modules').then(setModules, () => undefined); // без названий остаются имена ролей
    // открытые (с поглощёнными) без ограничения, закрытые последние 200: старый открытый инцидент не вытесняется
    api<Incident[]>('/api/incidents?state=open').then(setOpenList, (e: Error) => setErr(e.message));
    api<Incident[]>('/api/incidents?state=closed&limit=200').then(setClosedList, (e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  const list = openList && closedList ? [...openList, ...closedList] : null;
  return (
    <Page title={text.nav.incidents} intro={t.intro}>
      {err && <LoadError onRetry={load}>{t.loadFailed}: {err}</LoadError>}
      {!list && !err && <Loading />}
      {list && (
        <>
          <Section title={t.open}><List list={openList!} all={list} none={t.noneOpen} title={title} /></Section>
          <Section title={t.closed}><List list={closedList!} all={list} none={t.noneClosed} title={title} /></Section>
        </>
      )}
      <Windows title={title} />
    </Page>
  );
}
