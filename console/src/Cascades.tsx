// Каскады: их создают в панели, Orbit находит их сам и следит. Находки попадают в черновик только по нажатию.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Autocomplete, Button, Modal, NumberInput, Select, TextInput, VisuallyHidden } from '@mantine/core';
import { api, apiOnce, usePollVisible } from './api.ts';
import { appliedAs, bridgeApplied, byImportance, checkKey, checkName, compareFound, fillFrom, linkId, toLink, twinOf, type FoundLink, type PanelField } from './cascades.ts';
import { useSharedDraft, type SharedDraft } from './draft.tsx';
import { changeDraft, FieldIssues } from './Issues.tsx';
import { cascadeHref, fmtDuration, incidentDuration, issuesAt, numOrUndef, patchLink, removeLink, sameJson, when, type Incident, type LinkSummary, type TLink, type Topology } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { mapLinks, mapServers, openState, type Check, type KServer, type MapLink } from './overview.ts';
import { Panel } from './server/Panel.tsx';
import { isIp } from './server/state.ts';
import { text } from './text.ts';
import { ask, useFocusBack } from './ui/dialog.tsx';
import { LongTask } from './ui/LongTask.tsx';
import { Facts, Hint, Ic, Loading, LoadError, Notice, Page, Row, Status, type StatusKind } from './ui/ui.tsx';
import s from './server/server.module.css';
import c from './Cascades.module.css';

const t = text.cascades;
const DOCS = 'https://docs.rw/docs/learn-en/server-routing';
const REFRESH_MS = 60_000;
const INCIDENTS_SHOWN = 2;

const addressOf = (top: Topology, id: string) => top.servers.find((x) => x.id === id)?.address ?? '';
/** Выходной IP по адресу сервера. Домен вместо адреса его не говорит. */
const exitIpOf = (top: Topology, id: string) => { const a = addressOf(top, id); return isIp(a) ? a : ''; };

interface Scan { since: number | null; error: string | null; reply: { links: FoundLink[]; message?: string; at: number } | null }
/** Поиск в панели: один на окно и на экран. */
function useScan() {
  const [scan, setScan] = useState<Scan>({ since: null, error: null, reply: null });
  const run = useCallback(() => {
    setScan({ since: Date.now(), error: null, reply: null });
    apiOnce<{ links: FoundLink[]; message?: string }>('/api/links/found').then(
      (r) => setScan({ since: null, error: null, reply: { ...r, at: Date.now() } }),
      (e: Error) => setScan({ since: null, error: e.message, reply: null }),
    );
  }, []);
  return { ...scan, run };
}
type Scanner = ReturnType<typeof useScan>;

interface Live { checks: Check[]; links: LinkSummary[]; servers: KServer[]; open: Incident[]; closed: Incident[] }
/** Состояние применённых каскадов. Не загрузилось: прежнее не выдаётся за свежее. */
function useLive(applied: Topology | null) {
  const [live, setLive] = useState<Live | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => Promise.all([
    api<Pick<Live, 'checks' | 'links'>>('/api/monitoring/state'), api<KServer[]>('/api/servers'), api<Incident[]>('/api/incidents?state=open'), api<Incident[]>('/api/incidents?state=closed&limit=500'),
  ]).then(([state, servers, open, closed]) => { setLive({ checks: state.checks, links: state.links ?? [], servers, open, closed }); setError(null); }, (e: Error) => { setLive(null); setError(e.message); }), []);
  usePollVisible(load, REFRESH_MS, applied);
  return { live, error, load };
}

/** Сбой виден и у изменённого каскада: он идёт сейчас. */
function linkState(l: TLink, applied: Topology | null, map: MapLink | undefined): { kind: StatusKind; label: string } {
  const was = applied?.links.find((x) => x.id === l.id);
  if (!was) return { kind: 'draft', label: text.server.notApplied };
  if (!sameJson(was, l) && map?.status !== 'fail') return { kind: 'draft', label: t.edited };
  return { kind: map?.status ?? 'unknown', label: map?.label ?? text.overview.service.unknown };
}

const Hop = ({ top, name, hint, end, children }: { top: string; name: string; hint: string; end?: boolean; children?: ReactNode }) => (
  <li className={c.hop} data-end={end || undefined}><Hint>{top}</Hint><strong title={name}>{name}</strong><Hint>{hint}</Hint>{children}</li>
);
const Arrow = ({ children }: { children?: ReactNode }) => <li className={c.arrow} aria-hidden={!children || undefined}>{children}</li>;

/** Звено, которое ещё не применено, не показывает итог прежнего. */
function Path({ l, top, applied, live, map }: { l: TLink; top: Topology; applied: Topology | null; live: Live | null; map: MapLink | undefined }) {
  const p = t.path;
  const current = bridgeApplied(l, applied);
  const servers = applied ? mapServers(applied, live?.servers ?? null, live?.checks ?? null, live?.open ?? []) : [];
  const later = <Status kind="draft">{p.later}</Status>;
  const server = (id: string) => { const x = servers.find((y) => y.id === id); return x ? <Status kind={x.status}>{x.label}</Status> : later; };
  const check = (kind: 'c1' | 'c2') => {
    if (!current) return later;
    const x = map?.checks.find((y) => y.kind === kind);
    return <Status kind={x?.status ?? 'unknown'}>{x?.label ?? text.overview.service.unknown}</Status>;
  };
  return (
    <ol className={c.path}>
      <Hop top={p.who} name={p.user} hint={p.userHint} end /><Arrow />
      <Hop top={p.entry} name={l.from || t.noServer} hint={addressOf(top, l.from) || p.noAddress}>{server(l.from)}</Hop>
      <Arrow><span>{t.via(t.protocol[l.outbound], l.bridge_port)}</span>{check('c1')}</Arrow>
      <Hop top={p.exit} name={l.to || t.noServer} hint={addressOf(top, l.to) || p.noAddress}>{server(l.to)}</Hop><Arrow />
      <Hop top={p.where} name={p.internet} hint={p.seen(l.expected_exit_ip)} end>{check('c2')}</Hop>
    </ol>
  );
}

const FIELD: Record<PanelField, string> = { outbound: t.data.protocol, bridge_port: t.data.port, service_user: t.data.user };
const shownField = (k: PanelField, x: Partial<Pick<TLink, PanelField>>) => (k === 'outbound' ? t.protocol[x.outbound!] : String(x[k] ?? t.data.noUser));

function FromPanel({ l, top, scan, onEdit, onTake }: { l: TLink; top: Topology; scan: Scanner; onEdit: () => void; onTake: (f: FoundLink) => void }) {
  const x = t.data;
  const { reply } = scan;
  const r = reply && compareFound(top.links, reply.links);
  const mine = (p: { link: TLink }) => p.link.id === l.id;
  const changed = r?.changed.find(mine);
  const unsure = r?.unsure.find(mine);
  return (
    <Panel title={x.title} actions={<div className={`${s.right} ${c.buttons}`}><Button leftSection={<Ic name="refresh" />} loading={scan.since !== null} onClick={scan.run}>{x.reread}</Button><Button onClick={onEdit}>{x.edit}</Button></div>}>
      <div className={c.facts}><Facts items={[[x.protocol, t.protocol[l.outbound]], [x.port, l.bridge_port], [x.exitIp, l.expected_exit_ip || x.noUser], [x.user, l.service_user || x.noUser]]} /></div>
      <div className={c.compare} aria-live="polite">
        {scan.since !== null && <LongTask key={scan.since} title={x.reading} startedAt={scan.since} stays="screen" />}
        {scan.error && <Notice kind="fail" title={x.failed}>{scan.error}</Notice>}
        {!reply && scan.since === null && !scan.error && <Hint>{x.hint}</Hint>}
        {r?.same.some(mine) && <Status kind="ok">{x.same}</Status>}
        {r?.noUser.some(mine) && <Status kind="unknown">{x.sameNoUser}</Status>}
        {changed && <Notice kind="draft" title={x.changed} action={<Button onClick={() => onTake(changed.found)}>{x.take}</Button>}><ul>{changed.fields.map((k) => <li key={k}>{x.differs(FIELD[k], shownField(k, l), shownField(k, changed.found))}</li>)}</ul></Notice>}
        {unsure && <Notice kind="unknown">{x.unsure(unsure.found.address)}</Notice>}
        {r?.missing.some((m) => m.id === l.id) && (reply!.message ? <Notice kind="unknown">{x.missingPart}</Notice> : <Notice kind="warn" title={x.missing}>{x.missingHint}</Notice>)}
        {reply?.message && <Notice kind="unknown" title={x.partial}>{reply.message}</Notice>}
        {reply && <Hint>{x.at(when(new Date(reply.at).toISOString()))}</Hint>}
      </div>
    </Panel>
  );
}

function Checks({ l, applied, live, error, map }: { l: TLink; applied: Topology | null; live: Live | null; error: string | null; map: MapLink | undefined }) {
  const current = bridgeApplied(l, applied);
  const own = (map && live ? live.links.find((x) => x.link === l.id)?.checks ?? [] : []).map((k, n) => ({ k, st: map!.checks[n] })).toSorted((a, b) => byImportance(a.k, b.k));
  // то, что Orbit проверит: до применения и пока мониторинг молчит
  const expected = (kind: 'draft' | 'unknown', label: string) => <ul className={`${s.list} ${c.grow}`}>{(['c1', 'c2', 'monitor', ...(l.service_user ? ['service-user', 'credentials'] as const : [])] as const).map((k) => <li key={k}>{t.checks[k].name}<Status kind={kind}>{label}</Status></li>)}</ul>;
  return (
    <Panel title={t.checksTitle}>
      {!current ? <><Hint>{t.checksLater}</Hint>{expected('draft', t.waits)}</>
        : error ? <Status kind="unknown">{t.checksFailed}</Status> : !live ? <Loading /> : own.length === 0 ? <><Hint>{t.noChecks}</Hint>{expected('unknown', text.overview.service.unknown)}</> : (
          <ul className={`${s.list} ${c.grow}`}>{own.map(({ k, st }) => {
            const key = checkKey(k);
            const udp = k.kind === 'c1' && l.outbound === 'hysteria2' && st.status === 'skipped';
            const said = st.status === 'ok' || udp ? [] : k.points.filter((x) => x.message && x.state !== 'ok');
            return (
              <li key={k.check_id} data-tall={udp || said.length > 0 || st.status === 'fail' || st.status === 'warn' || undefined}>
                <div>
                  {checkName(k)}
                  {udp && <div><Hint>{t.udp}</Hint></div>}
                  {key && (st.status === 'fail' || st.status === 'warn') && <div><Hint>{t.checks[key].fail}</Hint></div>}
                  {said.length > 0 && <details className={c.said}><summary>{text.ui.details}</summary>{said.map((x) => <div key={x.point}><Hint>{t.point(x.point, x.message)}</Hint></div>)}</details>}
                </div>
                <Status kind={st.status}>{st.label}</Status>
              </li>
            );
          })}</ul>
        )}
    </Panel>
  );
}

/** Сбои каскада и когда о них сообщать. */
function Incidents({ l, i, d, top, live, error }: { l: TLink; i: number; d: SharedDraft; top: Topology; live: Live | null; error: string | null }) {
  const list = live && [...live.open, ...live.closed].filter((x) => x.object === `link:${l.id}`).slice(0, INCIDENTS_SHOWN);
  const wrong = (v?: number) => v !== undefined && (v < 1 || v > 10);
  const limit = (k: 'failure' | 'success', usual: number) => (
    <NumberInput label={t[k]} min={1} max={10} error={wrong(l.thresholds?.[k]) && t.limitsRange} allowNegative={false} allowDecimal={false} placeholder={String(top.monitoring?.thresholds?.[k] ?? usual)} value={l.thresholds?.[k] ?? ''}
      onChange={(v) => { const n = numOrUndef(String(v)); if (n !== l.thresholds?.[k]) d.setTopology({ ...top, links: top.links.map((x, at) => (at === i ? patchLink(x, { thresholds: { ...x.thresholds, [k]: n } }) : x)) }); }} />
  );
  return (
    <Panel title={t.incidents}>
      {error ? <Status kind="unknown">{t.checksFailed}</Status> : !list ? <Loading /> : list.length === 0 ? <Hint>{t.noIncidents}</Hint> : (
        <ul className={`${s.list} ${c.grow}`}>{list.map((x) => {
          const lasted = fmtDuration(incidentDuration(x, Date.now()));
          const st = x.state === 'open' ? openState(x) : { kind: 'disabled' as const, label: x.state === 'absorbed' ? text.monitoring.isAbsorbed : text.monitoring.isClosed };
          return <li key={x.id}><div><Link href={`/incidents/${x.id}`}>{x.title.replace(/^C\d:? /, '')}</Link><div><Hint>{when(x.started_at)}, {x.closed_at ? t.took(lasted) : t.going(lasted)}</Hint></div></div><Status kind={st.kind}>{st.label}</Status></li>;
        })}</ul>
      )}
      <div>
        <h3 className={c.h}>{t.limits}</h3>
        <div className={c.limits}>{limit('failure', 3)}{limit('success', 2)}</div>
        <Hint>{t.limitsHint}</Hint>
      </div>
    </Panel>
  );
}

const Who = () => (
  <Panel title={t.who.title}>
    <div className={c.who}>
      <div><h3 className={c.h}>{t.who.you}</h3><ul className={s.lines}>{t.who.yours.map((x) => <li key={x}>{x}</li>)}</ul></div>
      <div><h3 className={c.h}>{t.who.orbit}</h3><ul className={s.lines}>{t.who.own.map((x) => <li key={x}>{x}</li>)}</ul></div>
    </div>
  </Panel>
);

const Limits = () => <div className={c.wideHint}><Hint>{t.find.limits} <a href={DOCS} target="_blank" rel="noreferrer">{t.find.docs}</a></Hint></div>;

/** Каскадов нет: что это такое и как его создать. */
function About({ add }: { add: ReactNode }) {
  const p = t.path;
  return (
    <>
      <Panel className={c.tall} title={p.what} actions={<div className={s.right}>{add}</div>}>
        <ol className={c.path}>
          <Hop top={p.who} name={p.user} hint={p.userHint} end /><Arrow />
          <Hop top={p.entry} name={p.entryAny} hint={p.entryHint} /><Arrow><span>{p.between}</span></Arrow>
          <Hop top={p.exit} name={p.exitAny} hint={p.exitHint} /><Arrow />
          <Hop top={p.where} name={p.internet} hint={p.seenAny} end />
        </ol>
      </Panel>
      <div className={c.guides}>{t.guide.map((g) => <Panel key={g.title} title={g.title}><ul className={c.steps}>{g.steps.map((x) => <li key={x}>{x}</li>)}</ul></Panel>)}</div>
      <Limits />
    </>
  );
}

/** Находка. to неизвестен или у выхода нет IP: недостающее указывает человек, без него «Следить» не нажать. */
function FoundRow({ f, top, note, onFollow }: { f: FoundLink; top: Topology; note?: string; onFollow: (l: TLink) => void }) {
  const x = t.find;
  const [picked, setPicked] = useState('');
  const [typed, setTyped] = useState('');
  const to = f.to ?? picked;
  const known = exitIpOf(top, to);
  const ip = known || typed.trim();
  const twin = twinOf(top.links, f, to);
  return (
    <li className={c.found}>
      <div className={c.foundBody}>
        <strong>{t.route(f.from, to || f.address)}</strong>
        <Hint>{t.via(t.protocol[f.outbound], f.bridge_port)}, {f.service_user ? x.user(f.service_user) : x.noUser}</Hint>
        {note && <Status kind="unknown">{note}</Status>}
        {f.to === null && <Select label={x.checkExit} description={x.checkExitHint(f.address)} placeholder={t.noServer} data={top.servers.map((v) => v.id).filter((id) => id !== f.from)} value={picked || null} onChange={(v) => setPicked(v ?? '')} />}
        {to && !known && <TextInput label={x.exitIp} description={x.exitIpHint} value={typed} onChange={(e) => setTyped(e.target.value)} />}
        {twin && (!f.service_user ? <Status kind="unknown">{x.followedNoUser}</Status> : twin.service_user === f.service_user ? <Status kind="ok">{x.followed}</Status> : <Hint>{x.twin(twin.id)}</Hint>)}
      </div>
      <Button variant="filled" disabled={!to || !isIp(ip) || !!twin} aria-label={`${x.follow}: ${t.route(f.from, to || f.address)}`} onClick={() => onFollow(toLink(top.links, f, to, ip))}>{x.follow}</Button>
    </li>
  );
}

interface FindProps { top: Topology; scan: Scanner; onFollow: (l: TLink, last: boolean) => void; onOpen: (id: string) => void; onManual: () => void; onHow: () => void }
function Find({ top, scan, onFollow, onOpen, onManual, onHow }: FindProps) {
  const x = t.find;
  const { reply } = scan;
  if (!reply) {
    return (
      <>
        <p>{x.intro}</p>
        {scan.error ? <LoadError onRetry={scan.run}>{scan.error}</LoadError> : scan.since !== null && <LongTask key={scan.since} title={t.data.reading} startedAt={scan.since} stays="screen" />}
        <Row><Button onClick={onManual}>{x.manual}</Button></Row>
      </>
    );
  }
  // прочитано всё, и каскадов нет: сразу показываем, как создать
  if (!reply.links.length && !reply.message) return <Guide intro={x.nothing} scan={scan} onManual={onManual} />;
  const r = compareFound(top.links, reply.links);
  const maybe = r.unsure.filter((p) => !r.fresh.includes(p.found));
  const free = r.fresh.filter((f) => !twinOf(top.links, f, f.to));
  const taken = r.fresh.filter((f) => !free.includes(f));
  // один список с ключом по самой находке: введённое не сбрасывается, когда соседняя ушла или сменила место
  // «похоже на каскад» окно не держит: за ним, скорее всего, уже следят
  const row = (f: FoundLink, note?: string) => <FoundRow key={JSON.stringify(f)} f={f} top={top} note={note} onFollow={(l) => onFollow(l, free.every((o) => o === f || twinOf([l], o, o.to)))} />;
  const followed = (l: TLink, status: ReactNode) => <li key={l.id} className={c.found}><div className={c.foundBody}><strong>{t.route(l.from, l.to)}</strong><Hint>{t.via(t.protocol[l.outbound], l.bridge_port)}, {l.id}</Hint>{status}</div><Button onClick={() => onOpen(l.id)}>{x.open}</Button></li>;
  return (
    <>
      {reply.message && <Notice kind="unknown" title={t.data.partial} action={<Button leftSection={<Ic name="refresh" />} onClick={scan.run}>{text.ui.retry}</Button>}>{reply.message}</Notice>}
      {free.length > 0 ? <p>{x.fresh}</p> : !reply.message && <p>{x.none}</p>}
      <ul className={c.foundList}>
        {[...free.map((f) => row(f)), ...maybe.map((p) => row(p.found, x.maybe(p.link.id)))]}
        {r.changed.map((p) => followed(p.link, <Status kind="draft">{x.differs}</Status>))}
        {r.same.map((p) => followed(p.link, <Status kind="ok">{x.followed}</Status>))}
        {r.noUser.map((p) => followed(p.link, <Status kind="unknown">{x.followedNoUser}</Status>))}
        {taken.map((f) => row(f))}
      </ul>
      <div className={c.foot}><strong>{x.need}</strong><Button onClick={onHow}>{x.how}</Button><Button onClick={onManual}>{x.manual}</Button></div>
    </>
  );
}

const Guide = ({ intro, scan, onManual, onScan }: { intro: string; scan: Scanner; onManual: () => void; onScan?: () => void }) => (
  <>
    <p>{intro}</p>
    <ol className={c.guide}>{t.guide.map((g) => <li key={g.title}><strong>{g.title}</strong> {g.steps.join(' ')}</li>)}</ol>
    <Limits />
    <div className={c.foot}><Button variant="filled" leftSection={<Ic name="refresh" />} onClick={() => { scan.run(); onScan?.(); }}>{t.find.again}</Button><Button onClick={onManual}>{t.find.manual}</Button></div>
  </>
);

/** Ввод вручную и правка. Пустое имя у нового каскада заполняет Orbit. */
function LinkForm({ was, top, onSave }: { was?: TLink; top: Topology; onSave: (l: TLink) => void }) {
  const x = t.form;
  const [l, setL] = useState<TLink>(was ?? { id: '', kind: 'cascade', from: '', to: '', outbound: 'vless', bridge_port: 0, expected_exit_ip: '' });
  const [tried, setTried] = useState(false);
  const [users, setUsers] = useState<{ const: string; title?: string }[]>([]);
  const [usersNote, setUsersNote] = useState<string | null>(null);
  useEffect(() => {
    apiOnce<{ service_user?: { const: string; title?: string }[]; message?: string }>('/api/links/service-user-options').then((r) => { setUsers(r.service_user ?? []); setUsersNote(r.message ?? null); }, () => setUsersNote(x.optionsFailed));
  }, [x]);
  const set = (p: Partial<TLink>) => setL((old) => patchLink(old, p));
  const id = l.id.trim() || (was || !l.from || !l.to ? '' : linkId(top.links, l.from, l.to));
  const taken = top.links.some((o) => o.id === id && o.id !== was?.id);
  const need = (ok: unknown) => (tried && !ok ? x.required : undefined);
  const save = () => {
    setTried(true);
    if (id && !taken && l.from && l.to && l.bridge_port && l.expected_exit_ip.trim()) onSave({ ...l, id, expected_exit_ip: l.expected_exit_ip.trim() });
  };
  const server = (k: 'from' | 'to') => (
    <Select label={x[k]} description={x[`${k}Hint`]} placeholder={t.noServer} allowDeselect={false} error={need(l[k])} value={l[k] || null} data={[...new Set([...top.servers.map((v) => v.id), l[k]].filter((v) => v && v !== l[k === 'from' ? 'to' : 'from']))]}
      // выходной IP идёт за сервером, пока человек не ввёл свой
      onChange={(v) => set({ [k]: v ?? '', ...(k === 'to' && (!l.expected_exit_ip || l.expected_exit_ip === exitIpOf(top, l.to)) ? { expected_exit_ip: exitIpOf(top, v ?? '') } : {}) })} />
  );
  return (
    <form onSubmit={(e) => { e.preventDefault(); save(); }}>
      <div className={c.form}>
        {server('from')}
        {server('to')}
        <Select label={t.data.protocol} description={x.portHint} allowDeselect={false} value={l.outbound} onChange={(v) => set({ outbound: v as TLink['outbound'] })} data={Object.entries(t.protocol).map(([value, label]) => ({ value, label }))} />
        <NumberInput label={t.data.port} description={x.portHint} allowNegative={false} allowDecimal={false} error={need(l.bridge_port)} value={l.bridge_port || ''} onChange={(v) => set({ bridge_port: Number(v) })} />
        <TextInput label={t.data.exitIp} description={x.exitIpHint} error={need(l.expected_exit_ip.trim())} value={l.expected_exit_ip} onChange={(e) => set({ expected_exit_ip: e.target.value })} />
        <Autocomplete label={t.data.user} description={usersNote ?? x.userHint} value={l.service_user ?? ''} onChange={(v) => set({ service_user: v })} data={users.map((o) => o.const)}
          renderOption={({ option }) => { const title = users.find((o) => o.const === option.value)?.title; return title && title !== option.value ? `${option.value} (${title})` : option.value; }}
          clearable clearButtonProps={{ 'aria-label': x.clear, 'aria-hidden': false, tabIndex: 0 }} />
        <TextInput label={x.name} description={x.nameHint} placeholder={was ? undefined : id} error={taken ? x.taken : was && need(id)} value={l.id} onChange={(e) => set({ id: e.target.value })} />
      </div>
      <div className={c.foot}><Button type="submit" variant="filled">{was ? x.save : x.add}</Button></div>
    </form>
  );
}

type Step = 'find' | 'how' | 'manual' | { edit: TLink };
function CascadeDialog({ first, top, scan, onClose, onFollow, onSave, onOpen }: { first: Step; top: Topology; scan: Scanner; onClose: () => void; onFollow: FindProps['onFollow']; onSave: (l: TLink, was?: TLink) => void; onOpen: (id: string) => void }) {
  const [step, setStep] = useState(first);
  useFocusBack();
  // вид сменился, и нажатой кнопки уже нет: клавиатура и диктор продолжают с нового
  const body = useRef<HTMLDivElement>(null);
  const view = `${typeof step === 'object' ? 'edit' : step} ${scan.since !== null} ${top.links.length}`;
  const seen = useRef(view);
  useEffect(() => { if (seen.current !== view) { seen.current = view; if (!body.current?.contains(document.activeElement)) body.current?.focus(); } }, [view]);
  const manual = () => setStep('manual');
  const title = typeof step === 'object' ? t.form.editTitle(step.edit.id) : { find: t.add, how: t.find.howTitle, manual: t.find.manual }[step];
  return (
    <Modal opened onClose={onClose} title={title} size={760} closeButtonProps={{ 'aria-label': text.ui.dialog.close }} transitionProps={{ duration: 0 }} returnFocus={false}>
      <div ref={body} className={c.body} tabIndex={-1} role="group" aria-label={title}>
        {step === 'find' ? <Find top={top} scan={scan} onFollow={onFollow} onOpen={onOpen} onManual={manual} onHow={() => setStep('how')} />
          : step === 'how' ? <Guide intro={t.find.howIntro} scan={scan} onManual={manual} onScan={() => setStep('find')} />
            : step === 'manual' ? <LinkForm top={top} onSave={onSave} /> : <LinkForm was={step.edit} top={top} onSave={(l) => onSave(l, step.edit)} />}
      </div>
    </Modal>
  );
}

/** name: каскад из адреса /cascades/<имя>. */
export function Cascades({ name }: { name?: string }) {
  const d = useSharedDraft();
  const scan = useScan();
  const { live, error, load } = useLive(d.applied);
  const [dialog, setDialog] = useState<Step | null>(null);
  // за чем начали следить, пока окно открыто: переход под окном увёл бы из него фокус
  const followed = useRef<string>(undefined);
  const top = d.topology;
  if (d.error) return <Page title={text.nav.cascades}><LoadError onRetry={() => void d.reload()}>{d.error}</LoadError></Page>;
  if (!top) return <Page title={text.nav.cascades}><Loading /></Page>;

  const maps = d.applied ? mapLinks(d.applied, live?.links ?? null, live?.checks ?? null, live?.open ?? []) : [];
  const mapOf = (id: string) => maps.find((m) => m.id === id);
  // каскада из адреса нет: данных другого под его именем не показываем
  const i = name ? top.links.findIndex((l) => l.id === name) : 0;
  const l: TLink | undefined = top.links[i];
  const setLinks = (links: TLink[]) => changeDraft(d, { ...top, links });
  const open = (id: string) => { followed.current = undefined; setDialog(null); navigate(cascadeHref(id)); };
  const close = () => { if (followed.current) open(followed.current); else setDialog(null); };
  const follow = (next: TLink, last: boolean) => {
    setLinks([...top.links, next]);
    followed.current = next.id;
    if (last) close();
  };
  const save = (next: TLink, was?: TLink) => {
    const t2 = { ...top, links: was ? top.links.map((x) => (x.id === was.id ? next : x)) : [...top.links, next] };
    d.setTopology(t2);
    void d.validate(t2); // введено руками: замечания нужны сразу
    open(next.id);
  };
  const remove = async () => {
    // правило на сервере стоит по применённому, а не по черновику
    const was = appliedAs(l, top.links, d.applied);
    if (!(await ask({ ...t.removeAsk(l.id, was && { exit: was.to, port: was.bridge_port }), danger: true }))) return;
    changeDraft(d, removeLink(top, i));
    navigate(cascadeHref());
  };
  const any = top.links.length > 0;
  const add = <Button className={any ? s.tileAdd : undefined} variant={any ? undefined : 'filled'} leftSection={<Ic name="add" />} onClick={() => { scan.run(); setDialog('find'); }}>{t.add}</Button>;
  return (
    // после правки порогов прежние замечания перепроверяются при уходе с поля
    <div className={s.screen} onBlur={() => { if (d.issues.length && d.stale) void d.validate(top); }}>
      <VisuallyHidden component="h1">{text.nav.cascades}</VisuallyHidden>
      {any && (
        <nav className={c.strip} aria-label={t.strip}>
          {top.links.map((x, n) => {
            const bad = issuesAt(d.issues, `links[${n}]`, true).some((v) => v.severity === 'error');
            const st = bad ? { kind: 'fail' as const, label: text.error } : linkState(x, d.applied, mapOf(x.id));
            return (
              <Link key={x.id} href={cascadeHref(x.id)} current={n === i} className={s.tile}>
                <strong title={x.id}>{x.id}</strong>
                <span className={s.tileHead}><Status kind={st.kind}>{st.label}</Status><span className={s.tileText} title={t.route(x.from, x.to)}>{t.route(x.from, x.to)}</span></span>
              </Link>
            );
          })}
          {add}
        </nav>
      )}
      {name && !l && <Notice kind="unknown" title={t.gone(name)}>{t.goneHint}</Notice>}
      {error && l && <LoadError onRetry={() => void load()}>{error}</LoadError>}
      <FieldIssues issues={d.issues} path="links" />
      {l ? (
        <>
          <Panel className={c.tall} title={t.path.title} actions={<Button className={s.right} variant="subtle" color="fail" leftSection={<Ic name="remove" />} onClick={() => void remove()}>{t.remove}</Button>}>
            <Path l={l} top={top} applied={d.applied} live={live} map={mapOf(l.id)} />
            <FieldIssues issues={d.issues} path={`links[${i}]`} deep />
          </Panel>
          <FromPanel l={l} top={top} scan={scan} onEdit={() => setDialog({ edit: l })} onTake={(f) => setLinks(top.links.map((x) => (x.id === l.id ? fillFrom(x, f) : x)))} />
          <div className={c.columns}>
            <Checks l={l} applied={d.applied} live={live} error={error} map={mapOf(l.id)} />
            <Incidents key={l.id} l={l} i={i} d={d} top={top} live={live} error={error} />
            <Who />
          </div>
        </>
      ) : <><About add={!any && add} /><Who /></>}
      {dialog && <CascadeDialog first={dialog} top={top} scan={scan} onClose={close} onFollow={follow} onSave={save} onOpen={open} />}
    </div>
  );
}
