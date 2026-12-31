import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { Button } from '@mantine/core';
import { api } from './api.ts';
import { cascadeHref, countUpdates, exportProblem, fieldHref, fmtDuration, incidentDuration, needsDecision, orbitReleaseView, r8Issues, roleTitles, when, type ExportView, type ImportView, type Incident, type Issue, type LinkSummary, type ModuleInfo, type OrbitState, type ServerDrift, type Topology, type UpdateModule } from './lib.ts';
import { useSharedDraft } from './draft.tsx';
import { Link } from './nav.tsx';
import { failReasons, failures, incidentText, isLoad, loadsOf, mapLinks, mapServers, objectName, verdict, type Check, type KServer } from './overview.ts';
import { EventsCard } from './server/EventsCard.tsx';
import { Panel } from './server/Panel.tsx';
import { SystemMap } from './SystemMap.tsx';
import { text } from './text.ts';
import { icons, iconProps, type IconName } from './ui/icons.ts';
import { ErrorText, Ic, Loading, Notice, Status } from './ui/ui.tsx';
import c from './Overview.module.css';

const t = text.overview;
const w = text.overviewWarn;
const REFRESH_MS = 60_000;

interface Warning { code: string; message: string }
interface Data {
  incidents: Incident[]; monitoring: { checks: Check[]; links?: LinkSummary[] }; servers: KServer[]; draft: { topology: Topology; issues: Issue[]; applied: Topology | null; updated_at: string | null }; mods: ModuleInfo[];
  warns: { warnings: Warning[] }; updates: { modules: UpdateModule[] }; drift: { servers: ServerDrift[] }; orbit: { orbit: OrbitState }; exp: ExportView; imp: ImportView;
}
const SOURCES: { [K in keyof Data]: string } = {
  incidents: '/api/incidents?state=open', monitoring: '/api/monitoring/state', servers: '/api/servers', draft: '/api/draft', mods: '/api/modules', warns: '/api/backups/warnings',
  updates: '/api/updates', drift: '/api/adoption/drift', orbit: '/api/updates/controller', exp: '/api/export', imp: '/api/import',
};
const KEYS = Object.keys(SOURCES) as (keyof Data)[];

/** Все источники Обзора. Сбой источника убирает его данные: старые не выдаются за свежие. */
function useOverview() {
  // план применён в окне поверх Обзора: сводка перечитывается сразу
  const { applied, topology, error } = useSharedDraft();
  // до первого ответа черновика применённое неизвестно: чтение сразу пришлось бы повторить
  const ready = topology !== null || error !== null;
  const [data, setData] = useState<Partial<Data>>({});
  const [failed, setFailed] = useState<Partial<Record<keyof Data, string>>>({});
  const [at, setAt] = useState<Date | null>(null);
  const [busy, setBusy] = useState(true);
  const load = useCallback(async () => {
    setBusy(true);
    const got = await Promise.allSettled(KEYS.map((k) => api<unknown>(SOURCES[k])));
    setData(Object.fromEntries(got.flatMap((r, i) => (r.status === 'fulfilled' ? [[KEYS[i], r.value]] : []))));
    setFailed(Object.fromEntries(got.flatMap((r, i) => (r.status === 'rejected' ? [[KEYS[i], (r.reason as Error).message]] : []))));
    setAt(new Date());
    setBusy(false);
  }, []);
  useEffect(() => {
    if (!ready) return;
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, applied, ready]);
  return { data, failed, at, busy, load };
}

const GAP = 14;
const EVENTS_MIN = 200;
/** Невысокая схема занимает своё, и «События» встают под ней; высокой нужна вся высота, и они справа. Сравнивается высота содержимого, а не нынешняя, поэтому перестановка сама себя не вызывает. */
function useLowMap() {
  const [page, setPage] = useState<HTMLElement | null>(null);
  const [room, setRoom] = useState(0);
  const [need, setNeed] = useState(Infinity);
  const [low, setLow] = useState(false);
  useLayoutEffect(() => {
    if (!page) return;
    const ro = new ResizeObserver(() => setRoom(page.clientHeight));
    setRoom(page.clientHeight);
    ro.observe(page);
    return () => ro.disconnect();
  }, [page]);
  // запас у порога: строка состояния или пиксель окна не гоняют «События» туда и обратно
  useLayoutEffect(() => setLow((was) => need + GAP + EVENTS_MIN + (was ? 0 : 24) <= room), [need, room]);
  return { low, setPage, setNeed };
}

type Level = 'fail' | 'warn' | 'info';
interface Todo { key: string; level: Level; icon?: IconName; text: ReactNode; sub?: ReactNode; age?: string; link?: ReactNode }

/** Главная: схема серверов и сервисов, рядом всё ли в порядке и что сделать; события там, где осталось место. */
export function Overview() {
  const { data, failed, at, busy, load } = useOverview();
  const shared = useSharedDraft();
  const { low, setPage, setNeed } = useLowMap();
  if (!at) return <Loading />;

  const incidents = data.incidents?.filter((i) => i.state === 'open') ?? null;
  const applied = data.draft?.applied ?? null;
  const title = roleTitles(data.mods ?? []);
  const checks = data.monitoring?.checks ?? null;
  const servers = applied ? mapServers(applied, data.servers ?? null, checks, incidents ?? [], title) : [];
  const links = applied ? mapLinks(applied, data.monitoring?.links ?? null, checks, incidents ?? []) : [];
  const v = verdict({ applied, servers, links, checks, incidents, title, failed: !!(failed.incidents || failed.monitoring || failed.servers || failed.draft) });

  const importing = data.imp?.active ?? false;
  const exportLine = data.exp ? exportProblem(data.exp, importing) : null;
  const mods = data.updates?.modules ?? [];
  const avail = countUpdates(mods);
  const release = data.orbit && orbitReleaseView(data.orbit.orbit);
  const drift = data.drift?.servers ?? [];
  const open = incidents ?? [];
  const todo: Todo[] = [
    ...open.filter((i) => !isLoad(i.object)).map((i): Todo => {
      const skipped = i.object.startsWith('server:') ? links.filter((l) => l.status === 'skipped' && [l.from, l.to].includes(i.object.slice(7))).map((l) => l.id) : [];
      return { key: `i${i.id}`, level: 'fail', text: `${i.title} (${objectName(i.object, title)})`, sub: [i.message, skipped.length ? t.skippedLinks(skipped) : ''].filter(Boolean).join('. '), age: fmtDuration(incidentDuration(i, Date.now())), link: <Link href={`/incidents/${i.id}`}>{t.toIncident}</Link> };
    }),
    // отказ виден, а инцидента ещё нет: порог проверок не набран
    ...failures(servers, links, open, title).filter((x) => x.orphan).map((x): Todo => ({ key: x.object, level: 'fail', text: t.orphanFail(x.name), link: x.object.startsWith('link:') ? <Link href={cascadeHref(x.object.slice('link:'.length))}>{w.toCascades}</Link> : <Link href="/servers">{text.drift.toServers}</Link> })),
    ...mods.filter(needsDecision).flatMap((m) => m.pending.map((u): Todo => ({ key: `u${m.module}${u.id}`, level: 'fail', icon: 'updates', text: `${m.module} (#${u.id}): ${w.needsDecision}`, link: <Link href="/updates">{w.toUpdates}</Link> }))),
    ...loadsOf(open).map((i): Todo => ({ key: `i${i.id}`, level: 'warn', text: i.level === 'critical' ? t.urgent(incidentText(i)) : incidentText(i), age: fmtDuration(incidentDuration(i, Date.now())), link: <Link href={`/incidents/${i.id}`}>{t.toIncident}</Link> })),
    ...(importing ? [{ key: 'import', level: 'warn', text: text.import.overview, link: <Link href="/import">{text.export.toImport}</Link> } satisfies Todo] : []),
    ...(exportLine ? [{ key: 'export', level: 'warn', text: `${text.export.title}: ${exportLine}`, link: <Link href="/settings">{w.toSettings}</Link> } satisfies Todo] : []),
    ...(checks ?? []).filter((x) => x.observation_warning).map((x): Todo => ({ key: `c${x.id}`, level: 'warn', text: t.splitItem(x.title, x.signals.filter((s) => s.state === 'fail').map((s) => s.point)), sub: failReasons(data.monitoring?.links, x.id), link: x.object.startsWith('link:') && <Link href={cascadeHref(x.object.slice('link:'.length))}>{w.toCascades}</Link> })),
    ...drift.filter((d) => d.error || d.items.length > 0).map((d): Todo => ({ key: `d${d.server}`, level: 'warn', text: d.error ? <ErrorText>{`${d.server}: ${text.drift.failed(when(d.error.at), d.error.message)}`}</ErrorText> : `${d.server}: ${text.drift.count(d.items.length)}`, link: <Link href="/servers">{text.drift.toServers}</Link> })),
    ...(data.warns?.warnings ?? []).map((x, n): Todo => ({ key: `b${n}`, level: 'warn', icon: 'backups', text: x.message, link: x.code === 'no_key' || x.code === 'no_telegram' ? <Link href="/settings">{w.toSettings}</Link> : <Link href="/backups">{w.toBackups}</Link> })),
    ...(data.draft ? r8Issues(data.draft.issues) : []).map((i, n): Todo => ({ key: `r${n}`, level: 'warn', text: i.server ? `${i.server}: ${i.message}` : i.message, sub: i.hint, link: <Link href={fieldHref(i.path, data.draft!.topology, data.mods ?? [])}>{text.toField}</Link> })),
    ...(avail ? [{ key: 'upd', level: 'info', icon: 'updates', text: w.updatesAvail(avail), link: <Link href="/updates">{w.toUpdates}</Link> } satisfies Todo] : []),
    ...(release && release.kind !== 'current' ? [{ key: 'orbit', level: release.kind === 'available' ? 'info' : 'warn', icon: 'updates', text: release.text, link: <Link href="/updates">{w.toUpdates}</Link> } satisfies Todo] : []),
  ];
  const lost = KEYS.filter((k) => failed[k]);
  // черновик сменили в другой вкладке: без своих правок показывается свежий, со своими они
  const got = data.draft;
  const draft = got && (!shared.topology || (!shared.dirty && (got.updated_at ?? '') > (shared.updatedAt ?? '')) ? got.topology : shared.topology);
  const urgent = todo.some((x) => x.level !== 'info');

  return (
    <div ref={setPage} className={c.page} data-low={low || undefined}>
      <div className={c.map}>
        {draft ? <SystemMap onHeight={setNeed} applied={applied} draft={draft} rows={data.servers ?? null} servers={servers} links={links} modules={data.mods ?? shared.modules} />
          : <Panel title={t.mapTitle}><Notice kind="unknown">{t.notLoaded}</Notice></Panel>}
      </div>
      <div className={c.side}>
        <div className={c.verdict} data-kind={v.kind} role={v.kind === 'fail' ? 'alert' : 'status'}>
          <VerdictIcon kind={v.kind} />
          <div><h1>{v.title}</h1><p>{v.detail}</p></div>
        </div>
        <div className={c.when}><span>{t.asOf(at.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }))}</span><Button size="xs" loading={busy} leftSection={<Ic name="refresh" />} onClick={() => void load()}>{t.refresh}</Button></div>
        {lost.length > 0 && <Notice kind="unknown" title={t.notLoaded}><ul>{lost.map((k) => <li key={k}>{t.sources[k]}: {failed[k]}</li>)}</ul></Notice>}

        <Panel title={!urgent && todo.length > 0 && !lost.length ? t.todoCalm : t.todo}>
          {todo.length > 0 ? (
            <ul className={c.todo}>
              {todo.map((x) => (
                <li key={x.key} data-level={x.level}>
                  <span className={c.mark}><Ic name={x.icon ?? x.level} /></span>
                  <div>{x.text}{x.sub && <small>{x.sub}</small>}<span className={c.more}>{x.link}{x.age && <span className={c.age}>{x.age}</span>}</span></div>
                </li>
              ))}
            </ul>
          ) : <p>{lost.length ? t.todoIncomplete : t.todoNone}</p>}
        </Panel>

        {drift.length > 0 && (
          <Panel title={t.adopted} actions={<Link href="/servers">{text.drift.toServers}</Link>}>
            <ul className={c.drift}>
              {drift.map((d) => (
                <li key={d.server}>
                  <strong>{d.server}</strong>
                  <Status kind={d.error ? 'stale' : !d.at ? 'unknown' : d.items.length ? 'warn' : 'ok'}>{!d.at ? text.drift.never : d.items.length ? text.drift.count(d.items.length) : d.error ? t.driftStale : text.drift.none}</Status>
                  {d.at && <span className={c.age}>{text.drift.asOf(when(d.at))}</span>}
                  {d.risks.length > 0 && <ul>{d.risks.map((r) => <li key={r}>{r}</li>)}</ul>}
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </div>
      {/* открытые инциденты уже стоят в «Что сделать», поглощённых там нет */}
      <div className={c.events}><EventsCard open={data.incidents?.filter((i) => i.state === 'absorbed') ?? []} at={at} /></div>
    </div>
  );
}

function VerdictIcon({ kind }: { kind: 'fail' | 'warn' | 'unknown' | 'ok' | 'none' }) {
  const I = icons[kind === 'none' ? 'info' : kind];
  return <I {...iconProps} size={40} />;
}
