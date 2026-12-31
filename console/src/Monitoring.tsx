import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button, Checkbox, Input, MultiSelect, NumberInput, Select, TextInput, VisuallyHidden } from '@mantine/core';
import { api, ApiError, usePollVisible } from './api.ts';
import { useSharedDraft, type SharedDraft } from './draft.tsx';
import { moduleHome, MONITORING_PARAMS } from './fieldHome.ts';
import { FieldIssues } from './Issues.tsx';
import { cascadeHref, effectivePoints, fmtDuration, incidentDuration, normalizeWindow, numOrUndef, patchMonitoring, roleTitles, serverHref, setDeadman, when, type Incident, type LinkSummary, type MaintenanceWindow, type RoleTitle, type Topology, type WindowForm } from './lib.ts';
import { LoadHistory, Loads } from './Load.tsx';
import { capital, dayStrip, dropLimits, limitsView, loadRows, METRICS, objectOptions, setLimit, toWatch, type LoadServer, type ObservedSpan } from './monitoring.ts';
import { Link, LinkButton } from './nav.tsx';
import { failReasons, incidentText, isLoad, mapLinks, mapServers, objectName, openState, signalName, unreadLoad, verdict, type Check, type KServer } from './overview.ts';
import { Panel } from './server/Panel.tsx';
import { ModuleParams } from './Settings.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Hint, Ic, Loading, LoadError, Notice, Status } from './ui/ui.tsx';
import c from './Monitoring.module.css';

const t = text.monitoring;
const REFRESH_MS = 60_000;
/** Чаще Komodo серверы не опрашивает. */
const LOAD_MS = 15_000;
/** Столько закрытых сбоев сервер отдаёт за раз. */
const CLOSED_MAX = 500;
const PAST_SHOWN = 20;

interface Data {
  open: Incident[]; closed: Incident[]; state: { checks: Check[]; links: LinkSummary[]; observed: ObservedSpan[] };
  servers: KServer[]; load: { servers: LoadServer[] }; windows: MaintenanceWindow[]; objects: string[];
}
const SOURCES: { [K in keyof Data]: string } = {
  open: '/api/incidents?state=open', closed: `/api/incidents?state=closed&limit=${CLOSED_MAX}`, state: '/api/monitoring/state',
  servers: '/api/servers', load: '/api/monitoring/load', windows: '/api/maintenance/windows', objects: '/api/maintenance/objects',
};
const KEYS = (Object.keys(SOURCES) as (keyof Data)[]).filter((k) => k !== 'load');

/** Источники экрана. Сбой источника убирает его данные: старые не выдаются за свежие. */
function useMonitoring(applied: Topology | null) {
  const [data, setData] = useState<Partial<Data>>({});
  const [failed, setFailed] = useState<Partial<Record<keyof Data, string>>>({});
  const load = useCallback((keys: (keyof Data)[]) => Promise.all(keys.map((k) => api<never>(SOURCES[k]).then(
    (v) => { setData((d) => ({ ...d, [k]: v })); setFailed((f) => ({ ...f, [k]: undefined })); },
    (e: Error) => { setData((d) => ({ ...d, [k]: undefined })); setFailed((f) => ({ ...f, [k]: e.message })); },
  ))), []);
  usePollVisible(useCallback(() => load(KEYS), [load]), REFRESH_MS, applied);
  usePollVisible(useCallback(() => load(['load']), [load]), LOAD_MS, applied);
  /** Ошибки источников одним сообщением с повтором; null: всё пришло. */
  const errorOf = (...keys: (keyof Data)[]) => {
    const bad = keys.filter((k) => failed[k]);
    return bad.length > 0 && <LoadError onRetry={() => void load(bad)}>{[...new Set(bad.map((k) => failed[k]))].join(' ')}</LoadError>;
  };
  /** Все источники ответили хотя бы раз: данными или ошибкой. */
  const settled = (Object.keys(SOURCES) as (keyof Data)[]).every((k) => data[k] !== undefined || failed[k]);
  return { data, load, errorOf, settled };
}
type Source = ReturnType<typeof useMonitoring>;

/** В applied есть хотя бы один сервер. */
function ServerLoad({ s, applied }: { s: Source; applied: Topology }) {
  const [picked, setPicked] = useState<string | null>(null);
  const error = s.errorOf('load');
  const rows = s.data.load ? loadRows(applied, s.data.load.servers) : null;
  // сервер выбирается один раз: при новых замерах графики сами не переключаются
  if (picked === null && (rows || error)) setPicked((rows && toWatch(rows)) ?? applied.servers[0]!.id);
  const name = applied.servers.some((x) => x.id === picked) ? picked! : applied.servers[0]!.id;
  return (
    <>
      <Loads rows={rows} instead={error || <Loading />} picked={name} onPick={setPicked} />
      {picked !== null && <LoadHistory name={name} now={rows?.find((x) => x.name === name) ?? null} />}
    </>
  );
}

function Services({ s, applied, title }: { s: Source; applied: Topology | null; title: RoleTitle }) {
  const { state, servers, open } = s.data;
  const error = s.errorOf('state', 'servers');
  const checks = state?.checks ?? null;
  const why = (objects: (object: string) => boolean) => (checks ?? []).filter((x) => objects(x.object) && (x.state === 'fail' || x.observation_warning)).map((x) => [x.title, failReasons(state?.links, x.id)].filter(Boolean).join(': '));
  const row = (key: string, name: ReactNode, kind: Parameters<typeof Status>[0]['kind'], label: string, reasons: string[]) => (
    <li key={key} data-why={reasons.length > 0 || undefined}><div>{name}{reasons.map((r) => <Hint key={r}>{r}</Hint>)}</div><Status kind={kind}>{label}</Status></li>
  );
  return (
    <Panel title={t.services}>
      {error}
      {!applied ? <Empty action={<LinkButton href="/servers">{text.nav.servers}</LinkButton>}>{text.overview.nothingTitle}</Empty> : !error && (!state || !servers) ? <Loading /> : (
        <ul className={`${c.rows} ${c.grow}`}>
          {mapServers(applied, servers ?? null, checks, open ?? [], title).flatMap((x) => [
            row(x.id, <strong><Link href={serverHref(x.id)}>{x.id}</Link></strong>, x.status, x.label, why((o) => o === `server:${x.id}`)),
            ...x.services.map((r) => row(`${x.id} ${r.role}`, <span className={c.sub}>{r.title}</span>, r.status, r.label, why((o) => o.startsWith(`service:${x.id}:`) && o.endsWith(`.${r.role}`)))),
          ])}
          {mapLinks(applied, state?.links ?? null, checks, open ?? []).map((l) => row(`link ${l.id}`, <><strong><Link href={cascadeHref(l.id)}>{capital(objectName(`link:${l.id}`))}</Link></strong><Hint>{t.link(l.from, l.to)}</Hint></>, l.status, l.label, why((o) => o === `link:${l.id}`)))}
        </ul>
      )}
    </Panel>
  );
}

interface Detail { signals: { check_id: string; point: string; role: string; at: string; title: string | null }[]; absorbed: Incident[] }

function Details({ i, title }: { i: Incident; title: RoleTitle }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    let wanted = true; // запоздавший ответ не показывается под изменившимся сбоем
    setErr(null);
    api<Detail>(`/api/incidents/${i.id}`).then((d) => wanted && setDetail(d), (e: Error) => wanted && setErr(e.message));
    return () => { wanted = false; };
  }, [i.id]);
  // у открытого сбоя меняются сигналы, когда меняется он сам
  useEffect(load, [load, i.state, i.message]);
  if (err) return <LoadError onRetry={load}>{err}</LoadError>;
  if (!detail) return <Loading />;
  return (
    <div className={c.detail}>
      {unreadLoad(i) && <p>{i.message}</p>}
      <h3>{t.signals}</h3>
      {detail.signals.length === 0 ? <Hint>{t.noSignals}</Hint> : <ul>{detail.signals.map((s, n) => <li key={n}>{signalName(s, i.object, title)}{s.point && ` (${t.point(s.point)})`}: {t.role[s.role as keyof typeof t.role] ?? s.role}, {when(s.at)}</li>)}</ul>}
      {detail.absorbed.length > 0 && <><h3>{t.absorbed}</h3><ul>{detail.absorbed.map((a) => <li key={a.id}>{isLoad(a.object) ? incidentText(a) : `${objectName(a.object, title)}: ${a.title}`}</li>)}</ul></>}
    </div>
  );
}

/** Открытых сбоев нет. Зелёное, только когда проверки известны, иначе вывод «Обзора». */
function Quiet({ s, applied, title }: { s: Source; applied: Topology | null; title: RoleTitle }) {
  const { state, servers } = s.data;
  const failed = !!s.errorOf('state', 'servers');
  if (!failed && (!state || !servers)) return <Loading />;
  const checks = state?.checks ?? null;
  const v = verdict({ applied, checks, incidents: [], failed, title, servers: applied ? mapServers(applied, servers ?? null, checks, [], title) : [], links: applied ? mapLinks(applied, state?.links ?? null, checks, []) : [] });
  if (v.kind === 'none') return <Hint>{t.noneOpen}</Hint>;
  return v.kind === 'ok' ? <Status kind="ok">{t.noneOpen}</Status> : <div className={c.quiet}><Status kind={v.kind}>{v.title}</Status><Hint>{v.detail}</Hint></div>;
}

/** linked: сбой, на который ведёт ссылка из Telegram, «Обзора» или событий сервера. */
function Incidents({ s, applied, title, linked, between }: { s: Source; applied: Topology | null; title: RoleTitle; linked?: number; /** Между открытыми и прошлыми. */ between: ReactNode }) {
  const { open, closed, state } = s.data;
  const [shown, setShown] = useState<number | null>(linked ?? null);
  const [more, setMore] = useState(false);
  // старый сбой в список последних не входит: читается отдельно
  const [old, setOld] = useState<Incident | null>(null);
  const [lost, setLost] = useState<string | null>(null);
  const ready = open !== undefined && closed !== undefined;
  const listed = ready && [...open, ...closed].some((i) => i.id === linked);
  useEffect(() => {
    if (linked === undefined || !ready || listed) return;
    api<{ incident: Incident }>(`/api/incidents/${linked}`).then((d) => { setOld(d.incident); setLost(null); }, (e: Error) => setLost(e instanceof ApiError && e.status === 404 ? t.notFound(linked) : e.message));
  }, [linked, ready, listed]);
  const found = listed || old !== null;
  useEffect(() => { if (found) document.getElementById(`incident-${linked}`)?.scrollIntoView({ block: 'center' }); }, [found, linked]);

  const past = [...(closed ?? []), ...(old && !listed ? [old] : [])];
  const all = [...(open ?? []), ...past];
  const now = Date.now();
  const item = (i: Incident) => {
    const parent = all.find((x) => x.id === i.parent_id)?.object;
    const st = i.state === 'open' ? openState(i) : i.state === 'absorbed' ? { kind: 'skipped' as const, label: t.isAbsorbed } : { kind: 'disabled' as const, label: t.isClosed };
    const lasted = fmtDuration(incidentDuration(i, now));
    return (
      <li key={i.id} id={`incident-${i.id}`} data-open={shown === i.id || undefined}>
        <div>
          {isLoad(i.object) ? <strong>{incidentText(i)}</strong> : <><strong>{capital(objectName(i.object, title))}</strong>: {i.title}{i.message && <Hint>{i.message}</Hint>}</>}
          <Hint>{when(i.started_at)}, {i.closed_at ? t.lasted(lasted) : t.lasts(lasted)}{i.reopen_count > 0 && `. ${t.reopened(i.reopen_count)}`}{i.state === 'absorbed' && `. ${t.absorbedBy(parent ? objectName(parent, title) : `#${i.parent_id}`)}`}</Hint>
        </div>
        <Status kind={st.kind}>{st.label}</Status>
        <Button size="xs" aria-expanded={shown === i.id} onClick={() => setShown(shown === i.id ? null : i.id)}>{shown === i.id ? t.hide : t.details}</Button>
        {shown === i.id && <Details i={i} title={title} />}
      </li>
    );
  };
  // каскад везде зовётся по имени: между одними серверами их бывает несколько
  const strips = applied && [...applied.servers.map((x) => ({ id: `server:${x.id}`, name: x.id })), ...applied.links.map((l) => ({ id: `link:${l.id}`, name: capital(objectName(`link:${l.id}`)) }))];
  // список обрезан: о более ранних днях он молчит
  const from = closed?.length === CLOSED_MAX ? Date.parse(closed.at(-1)!.started_at) : 0;
  const last = Math.max(more ? past.length : PAST_SHOWN, past.findIndex((i) => i.id === linked) + 1);
  return (
    <>
      <Panel title={t.open}>
        {lost && <Notice kind="unknown">{lost}</Notice>}
        {s.errorOf('open')}
        {open ? open.length ? <ul className={c.incidents}>{open.map(item)}</ul> : <Quiet s={s} applied={applied} title={title} /> : !s.errorOf('open') && <Loading />}
      </Panel>
      {between}
      <Panel title={t.past}>
        {s.errorOf('closed', 'state')}
        {strips && open && closed && state && (
          <>
            <Hint>{t.lastDays}</Hint>
            <ul className={`${c.days} ${c.grow}`}>
              {strips.map((x) => {
                const days = dayStrip(x.id, all, state.observed, now, from, applied?.monitoring?.interval_seconds);
                const count = (k: 'fail' | 'warn' | 'none') => days.filter((d) => d.state === k).length;
                return (
                  <li key={x.id}>
                    <span title={x.name}>{x.name}</span>
                    <span role="img" className={c.strip} aria-label={t.stripSays(count('fail'), count('warn'), count('none'))}>{days.map((d) => <i key={d.at.getTime()} data-state={d.state} title={`${d.at.toLocaleDateString('ru-RU')}: ${t.day[d.state]}${d.seen > 0 && d.seen < 100 ? `, ${t.seen(d.seen)}` : ''}`} />)}</span>
                  </li>
                );
              })}
            </ul>
            <p className={c.legend} aria-hidden>{(['ok', 'warn', 'fail', 'none'] as const).map((k) => <span key={k}><i data-state={k} />{t.day[k]}</span>)}</p>
          </>
        )}
        {closed ? past.length ? <ul className={c.incidents}>{past.slice(0, last).map(item)}</ul> : <Hint>{t.noneClosed}</Hint> : !s.errorOf('closed') && <Loading />}
        {past.length > last && <div><Button size="xs" onClick={() => setMore(true)}>{t.more(past.length - last)}</Button></div>}
      </Panel>
    </>
  );
}

const LEVELS = ['warning', 'critical'] as const;

/** Часть панели, на которую ведёт ссылка от замечания. */
const Part = ({ id, title, hint, children }: { id: string; title: string; hint?: string; children: ReactNode }) => (
  <div id={id} tabIndex={-1} className={c.part}><h3>{title}</h3>{hint && <Hint>{hint}</Hint>}{children}</div>
);

function LimitFields({ s, d, top }: { s: Source; d: SharedDraft; top: Topology }) {
  const v = limitsView(top, s.data.load?.servers ?? null);
  // причину и повтор показывает «Нагрузка серверов»; пока ничего не применено, её на экране нет
  const error = !v.own && !d.applied?.servers.length && s.errorOf('load');
  const { limits } = v;
  return (
    <Part id="limits" title={t.limits}>
      {error}
      {!limits && !error && (s.data.load || s.errorOf('load') ? <Notice kind="unknown">{t.limitsNone}</Notice> : <Loading />)}
      {v.differ && <Notice kind="warn" quiet>{t.limitsDiffer(v.from!)}</Notice>}
      {limits && v.unknown.length > 0 && <Notice kind="unknown" quiet>{t.limitsUnknown(v.unknown.join(', '))}</Notice>}
      {limits && (
        <div className={c.limits}>
          <span /><span aria-hidden>{t.level.warning}</span><span aria-hidden>{t.level.critical}</span>
          {METRICS.map((k) => [
            <span key={k} aria-hidden>{t.resource[k]}, %</span>,
            ...LEVELS.map((l) => <NumberInput key={k + l} aria-label={`${t.resource[k]}, %: ${t.level[l]}`} allowNegative={false} allowDecimal={false} value={limits[k][l] ?? ''} onChange={(x) => { const n = numOrUndef(String(x)); if (n !== limits[k][l]) d.setTopology(setLimit(top, limits, k, l, n)); }} />),
          ])}
        </div>
      )}
      <FieldIssues issues={d.issues} path="monitoring.resources" deep />
      {v.own && <><Hint>{t.limitsHint}</Hint><div><Button size="xs" onClick={() => d.setTopology(dropLimits(top))}>{t.limitsDrop}</Button></div></>}
    </Part>
  );
}

function CheckFields({ d, top }: { d: SharedDraft; top: Topology }) {
  const m = top.monitoring ?? {};
  const own = m.points ?? [];
  // кандидаты: серверы с ролью monitoring плюс уже выбранные (чтобы любую точку можно было убрать)
  const candidates = [...new Set([...top.servers.filter((s) => s.roles.includes('monitoring')).map((s) => s.id), ...own])];
  // пустой список = все серверы с ролью monitoring: флажки показывают то, что сохранится
  const chosen = effectivePoints(top, candidates);
  const edit = d.setTopology;
  const num = (v: string | number) => numOrUndef(String(v));
  return (
    <Part id="checks" title={t.checks}>
      <div className={c.fields}>
        <NumberInput allowNegative={false} allowDecimal={false} label={t.interval} placeholder="60" value={m.interval_seconds ?? ''} onChange={(v) => edit(patchMonitoring(top, { interval_seconds: num(v) }))} />
        <NumberInput allowNegative={false} allowDecimal={false} label={t.failure} placeholder="3" value={m.thresholds?.failure ?? ''} onChange={(v) => edit(patchMonitoring(top, { thresholds: { ...m.thresholds, failure: num(v) } }))} />
        <NumberInput allowNegative={false} allowDecimal={false} label={t.success} placeholder="2" value={m.thresholds?.success ?? ''} onChange={(v) => edit(patchMonitoring(top, { thresholds: { ...m.thresholds, success: num(v) } }))} />
      </div>
      <FieldIssues issues={d.issues} path="monitoring.interval_seconds" />
      <FieldIssues issues={d.issues} path="monitoring.thresholds" deep />
      {candidates.length === 0 ? <Input.Wrapper label={t.points} labelElement="div"><Empty action={<LinkButton href="/servers">{text.nav.servers}</LinkButton>}>{t.pointsEmpty}</Empty></Input.Wrapper> : (
        <Checkbox.Group label={t.points} description={own.length === 0 && t.pointsDefault} value={chosen} onChange={(points) => edit(patchMonitoring(top, { points }))}>
          <div className={c.points}>{candidates.map((id) => <Checkbox key={id} value={id} label={id} disabled={chosen.length === 1 && chosen[0] === id} />)}</div>
        </Checkbox.Group>
      )}
      <FieldIssues issues={d.issues} path="monitoring.points" deep d={d} />
    </Part>
  );
}

function Rules({ s, d, top }: { s: Source; d: SharedDraft; top: Topology }) {
  const probes = d.modules.filter((x) => x.config_schema && top.modules[x.id] && moduleHome(x) === MONITORING_PARAMS);
  return (
    <Panel title={t.rules}>
      <LimitFields s={s} d={d} top={top} />
      <CheckFields d={d} top={top} />
      <Part id="deadman" title={t.deadmanTitle}>
        <TextInput label={t.deadman} description={t.deadmanHint} placeholder="https://" value={top.notifications?.deadman_url ?? ''} onChange={(e) => d.setTopology(setDeadman(top, e.target.value))} />
        <FieldIssues issues={d.issues} path="notifications" deep />
      </Part>
      {probes.length > 0 && <Part id="ports" title={t.ports}>{probes.map((x) => <ModuleParams key={x.id} d={d} top={top} m={x} folded />)}</Part>}
    </Panel>
  );
}

const emptyForm: WindowForm = { title: '', starts_at: '', duration: '60', repeat: 'none', scope: [] };

function Windows({ s, title }: { s: Source; title: RoleTitle }) {
  const { windows, objects } = s.data;
  const [form, setForm] = useState<WindowForm>(emptyForm);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try { await work(); setErr(null); await s.load(['windows']); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const create = () => {
    const body = normalizeWindow(form);
    if (!body) return setErr(t.badForm);
    void run(async () => { await api(SOURCES.windows, 'POST', body); setForm(emptyForm); });
  };
  const remove = async (w: MaintenanceWindow) => {
    if (await ask({ ...t.removeAsk(w.title || `#${w.id}`), danger: true })) await run(() => api(`${SOURCES.windows}/${w.id}`, 'DELETE'));
  };
  const set = (p: Partial<WindowForm>) => setForm({ ...form, ...p });
  // объект мог исчезнуть из применённого уже после создания окна
  const name = (o: string) => (objects && !objects.includes(o) ? t.gone(objectName(o, title)) : objectName(o, title));
  const error = s.errorOf('windows', 'objects');
  return (
    <Panel title={t.windows}>
      <Hint>{t.windowsHint}</Hint>
      {error}
      {windows ? windows.length > 0 && (
        <ul className={c.rows}>
          {windows.map((w) => (
            <li key={w.id}>
              <div><strong>{w.title || `#${w.id}`}</strong><Hint>{w.scope.length ? w.scope.map(name).join(', ') : t.wAll}</Hint><Hint>{when(w.starts_at)}, {fmtDuration(w.duration_minutes * 60_000)}{w.repeat !== 'none' && `, ${t.repeat[w.repeat]}`}</Hint></div>
              <Button size="xs" variant="subtle" color="fail" disabled={busy} leftSection={<Ic name="remove" />} onClick={() => void remove(w)}>{t.remove}</Button>
            </li>
          ))}
        </ul>
      ) : !error && <Loading />}
      <form onSubmit={(e) => { e.preventDefault(); create(); }}>
        <div className={c.pair}>
          <MultiSelect className={c.wide} label={t.wObjects} placeholder={form.scope.length ? undefined : t.wAll} disabled={!objects} searchable clearable nothingFoundMessage={t.wNothing} data={objectOptions(objects ?? [], title)} value={form.scope} onChange={(scope) => set({ scope })} />
          <TextInput label={t.wStart} type="datetime-local" value={form.starts_at} onChange={(e) => set({ starts_at: e.target.value })} />
          <NumberInput label={t.wMinutes} min={1} max={10080} value={form.duration} onChange={(v) => set({ duration: String(v) })} />
          <Select label={t.wRepeat} allowDeselect={false} value={form.repeat} onChange={(v) => set({ repeat: v ?? 'none' })} data={(['none', 'daily', 'weekly'] as const).map((r) => ({ value: r, label: t.repeat[r] }))} />
          <TextInput label={t.wTitle} value={form.title} onChange={(e) => set({ title: e.target.value })} />
        </div>
        {err && <Notice kind="fail">{err}</Notice>}
        <Button type="submit" variant="filled" leftSection={<Ic name="add" />} loading={busy} disabled={!objects}>{t.create}</Button>
      </form>
    </Panel>
  );
}

/** incident: номер сбоя из адреса /incidents/<номер>. */
export function Monitoring({ incident }: { incident?: number }) {
  const d = useSharedDraft();
  // без серверов показывать нечего, как и до первого применения
  const applied = d.applied?.servers.length ? d.applied : null;
  const s = useMonitoring(applied);
  const title = roleTitles(d.modules);
  const top = d.topology;
  // раздел из адреса (/monitoring#deadman): к нему прокручивают, когда панели над ним уже не сдвинутся
  const ready = !!top && s.settled;
  useEffect(() => { if (ready) document.getElementById(location.hash.slice(1))?.scrollIntoView(); }, [ready]);
  const windows = <Windows s={s} title={title} />;
  // один сервер: сбоев и сервисов мало, под ними осталась бы пустота
  const few = (applied?.servers.length ?? 0) <= 1;
  const waiting = d.error ? <LoadError onRetry={() => void d.reload()}>{d.error}</LoadError> : <Loading />;
  return (
    <div className={c.page}>
      <VisuallyHidden component="h1">{text.nav.monitoring}</VisuallyHidden>
      {(!top || applied) && <div className={c.column}>{applied ? <ServerLoad s={s} applied={applied} /> : <Panel title={t.load}>{waiting}</Panel>}</div>}
      <div className={c.column}>
        <Incidents s={s} applied={applied} title={title} linked={incident} between={<>{top ? <Services s={s} applied={applied} title={title} /> : <Panel title={t.services}>{waiting}</Panel>}{few && windows}</>} />
      </div>
      <div className={c.column}>
        {!few && windows}
        {top ? <Rules s={s} d={d} top={top} /> : <Panel title={t.rules}>{waiting}</Panel>}
      </div>
    </div>
  );
}
