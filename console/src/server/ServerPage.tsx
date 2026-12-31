// Страница сервера: шапка с адресом, сервисы, сайты и служебное. Правки идут в общий черновик, сохраняет и применяет их полоса изменений.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Select, TextInput, Title } from '@mantine/core';
import { api, readAddress, type AddressReply } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { changeDraft, FieldIssues } from '../Issues.tsx';
import { domainKeysOf, EXTERNAL_INGRESS, fwPerServer, ownerOf, roleTitles, setDomain, when, type BackupsData, type Incident, type ModuleInfo, type Topology, type TServer } from '../lib.ts';
import { CERTIFICATES } from '../fieldHome.ts';
import { Link } from '../nav.tsx';
import type { MapServer } from '../overview.ts';
import { addServices, autoRoles, ownsModuleConfig, setAddress, setIngress, unusedDomains } from '../services.ts';
import { text } from '../text.ts';
import { LongTask } from '../ui/LongTask.tsx';
import { Hint, Ic, Row, Status } from '../ui/ui.tsx';
import { AddService } from './AddService.tsx';
import { AdoptedCard, AdoptPanel, type Found } from './AdoptedCard.tsx';
import { EventsCard } from './EventsCard.tsx';
import { FirewallCard } from './FirewallCard.tsx';
import { Panel } from './Panel.tsx';
import { useRemoveServer, type RemoveProps } from './RemoveServer.tsx';
import { ServiceCard } from './ServiceCard.tsx';
import { addressNote, lateAddress, serviceState, splitCards } from './state.ts';
import c from './server.module.css';

const t = text.server;

export function ServerPage({ map, incidents, found, ...removal }: RemoveProps & { map?: MapServer; /** Мастер нашёл готовые установки: страница открывается с принятием */ found?: Found; /** Открытые инциденты всех серверов */ incidents?: Incident[] }) {
  const { row, info } = removal;
  const d = useSharedDraft();
  const id = row.name;
  const topology = d.topology!;
  const at = topology.servers.findIndex((s) => s.id === id);
  const s: TServer | undefined = topology.servers[at];
  const online = row.link === 'online';

  // адрес читается один раз на открытие страницы, снова только после неудачи: параллельные чтения одного сервера обрывают друг друга
  const asked = useRef(false);
  const [read, setRead] = useState<AddressReply>();
  const [since, setSince] = useState<number | null>(null);
  const readNow = useCallback(() => {
    asked.current = true;
    setSince(Date.now());
    readAddress(id).catch((e: Error): AddressReply => ({ address: null, public: false, reason: e.message })).then((r) => { asked.current = r.address !== null; setRead(r); setSince(null); });
  }, [id]);
  useEffect(() => { if (online && !asked.current) readNow(); }, [online, readNow]);

  // сервис добавили раньше, чем адрес прочитался: подставится, когда придёт, если человек не начал вводить свой
  const wanted = useRef<string[]>([]);
  const { busy, setTopology, applied } = d;
  useEffect(() => {
    if (!wanted.current.length || busy || !read) return;
    const address = lateAddress(topology, applied, id, wanted.current, read);
    wanted.current = [];
    if (address) setTopology(setAddress(topology, id, address));
  }, [read, busy, applied, topology, id, setTopology]);

  const fill = (next: Topology) => (read?.public && read.address && !next.servers.find((x) => x.id === id)?.address ? setAddress(next, id, read.address) : next);
  const plan = (roles: string[]) => fill(addServices(topology, d.modules, id, roles, applied));
  /** Файрвол и принятие возможны и до первого сервиса: тогда сервер встаёт в черновик вместе с ними. */
  const withServer = (t: Topology) => (t.servers.some((x) => x.id === id) ? t : fill({ ...t, servers: [...t.servers, { id, roles: [] }] }));
  const add = (roles: string[]) => {
    if (!read && !s?.address) wanted.current = [...wanted.current, ...roles];
    changeDraft(d, plan(roles));
  };
  const [adding, setAdding] = useState(false);
  const [first] = useState(found);
  const [adopting, setAdopting] = useState(!!found);
  const [reads, setReads] = useState(0);
  const remove = useRemoveServer(removal);

  const services = s?.roles.filter((r) => r !== 'ingress') ?? [];
  // сам Orbit и один сервис: хватает одного столбца
  const few = services.filter((r) => r !== 'controller').length <= 1;
  const left = !few ? splitCards(services.map((r) => cardWeight(topology, d.modules, id, r))) : services.length;
  const note = read ? addressNote(s?.address ?? '', read) : null;
  const issue = (path: string, deep?: boolean) => <FieldIssues issues={d.issues} path={`servers[${at}]${path}`} deep={deep} />;
  // файрвол под управлением высокий: служебное и события встают в другой столбец. По применённому, чтобы они не прыгали от галочки
  const eventsLeft = few && !!applied && !!fwPerServer(applied, id).manage;
  const events = <EventsCard id={id} open={incidents} />;
  // веб-сервер мог остаться один, например после импорта: выключают его здесь же
  const own = services.length > 0 || !!s?.ingress;
  const sites = own && <Sites s={s!} at={at} map={map} />;
  const auto = own && <Auto id={id} map={map} />;
  return (
    // после правки поля прежние замечания перепроверяются при уходе с него
    <div className={c.body} onBlur={() => { if (d.issues.length && d.stale) void d.validate(topology); }}>
      <header className={c.head}>
        <div className={c.name}>
          <Title order={1}>{id}</Title>
          <Row><Status kind={row.link === 'online' ? 'ok' : row.link === 'offline' ? 'fail' : row.link}>{text.overview.server[row.link]}</Status>{info?.version && <Hint>{t.agent(info.version)}</Hint>}</Row>
          {info?.err && <Hint>{t.linkError}: {info.err}</Hint>}
        </div>
        {s && (
          <div id="address" className={c.address}>
            <TextInput label={t.address.label} value={s.address ?? ''} autoComplete="off" spellCheck={false} onChange={(e) => { wanted.current = []; d.setTopology(setAddress(topology, id, e.target.value)); }} />
            <div className={c.note}>
              {since !== null ? <LongTask title={t.address.reading(id)} startedAt={since} stays="screen" /> : <Hint>{note?.text ?? (online ? null : t.address.offline)}</Hint>}
              {note?.fill && since === null && <Button onClick={() => { d.setTopology(setAddress(topology, id, note.fill!)); }}>{t.address.fill}</Button>}
              {read && !read.address && online && since === null && <Button leftSection={<Ic name="refresh" />} onClick={readNow}>{t.address.again}</Button>}
            </div>
            {issue('.address')}
          </div>
        )}
        <div className={c.actions}>
          {services.length > 0 && <Button variant="filled" leftSection={<Ic name="add" />} onClick={() => setAdding(true)}>{t.add.open}</Button>}
          {!row.leaving && <Button className={c.adopt} leftSection={<Ic name="fetch" />} aria-expanded={adopting} onClick={() => setAdopting(!adopting)}>{text.adopt.open}</Button>}
          {remove.button}
        </div>
      </header>
      {s && <>{issue('')}{issue('.id')}{issue('.roles')}{issue('.adopted', true)}{issue('.adopted_static', true)}</>}

      {remove.status}
      {adopting && !row.leaving && <AdoptPanel id={id} found={first} withServer={withServer} onRead={() => setReads((n) => n + 1)} onClose={() => setAdopting(false)} />}

      {row.leaving ? <Panel title={t.leavingTitle}><p>{t.leavingHint}</p></Panel> : (
        // мало сервисов: сайты встают под ними, а рядом файрвол, служебное и события
        <div className={few ? `${c.columns} ${c.even}` : c.columns}>
          <div className={c.cards}>
            {services.length === 0 ? (
              <Panel title={t.add.first}>
                <Hint>{t.add.firstHint}</Hint>
                {since !== null && !s && <LongTask title={t.address.reading(id)} startedAt={since} stays="screen" />}
                <AddService server={id} plan={plan} onAdd={add} />
              </Panel>
            ) : (
              // широкий экран: два столбца, узкий: те же карточки друг под другом в том же порядке
              <div className={c.services}>
                {[services.slice(0, left), services.slice(left)].map((list, n) => list.length > 0 && <div key={n} className={c.cards}>{list.map((r) => <ServiceCard key={r} server={s!} at={at} role={r} map={map} />)}</div>)}
              </div>
            )}
            <AdoptedCard id={id} reads={reads} />
            {few && sites}
            {eventsLeft && <>{auto}{events}</>}
          </div>
          <aside className={c.cards}>
            <FirewallCard id={id} online={online} withServer={withServer} />
            {!few && sites}
            {!eventsLeft && <>{auto}{events}</>}
          </aside>
        </div>
      )}
      <Modal opened={adding} onClose={() => setAdding(false)} title={t.add.title(id)} size={640} closeButtonProps={{ 'aria-label': text.ui.dialog.close }} transitionProps={{ duration: 0 }}>
        <AddService server={id} plan={plan} onAdd={(roles) => { add(roles); setAdding(false); }} />
      </Modal>
    </div>
  );
}

/** Примерная высота карточки в пикселях: заголовок, домен, вход и ряды полей по два. */
function cardWeight(t: Topology, modules: ModuleInfo[], id: string, role: string): number {
  const m = ownerOf(modules, role);
  const info = m?.roles.find((r) => r.name === role);
  const fields = (schema: Record<string, unknown> | null | undefined) => Math.ceil(Object.keys(schema?.properties ?? {}).length / 2);
  return 70 + domainKeysOf(m, role).length * 75 + (role === 'controller' ? 50 : 0) + (info?.has_login ? 60 : 0) + 120 * (fields(info?.config_schema) + (m && ownsModuleConfig(t, m, id, role) ? fields(m.config_schema) : 0));
}

/** Сайты сервера и чем они открываются. */
function Sites({ s, at, map }: { s: TServer; at: number; map?: MapServer }) {
  const d = useSharedDraft();
  const x = t.sites;
  const title = roleTitles(d.modules);
  const sites = s.roles.flatMap((r) => (r === 'controller' ? ['controller', 'komodo'].filter((k) => k === 'controller' || d.topology!.domains[k]) : domainKeysOf(ownerOf(d.modules, r), r))
    .map((k) => ({ k, title: k === 'komodo' ? 'Komodo' : title(r), domain: d.topology!.domains[k] })));
  const types = d.modules.filter((m) => m.id.startsWith('ingress-')).map((m) => ({ value: m.id.slice('ingress-'.length), label: title('ingress', m.id) }));
  const options = [
    ...(sites.length ? [] : [{ value: '', label: x.none }]), ...types,
    ...(s.adopted?.length || s.adopted_static?.length || s.ingress === EXTERNAL_INGRESS ? [{ value: EXTERNAL_INGRESS, label: x.external }] : []),
  ];
  const own = s.roles.indexOf('ingress');
  const unused = s.roles.includes('controller') ? unusedDomains(d.topology!, d.modules) : [];
  const state = serviceState('ingress', map);
  return (
    <Panel id="sites" title={x.title}>
      {sites.length === 0 && <Hint>{x.empty}</Hint>}
      <ul className={c.list}>
        {sites.map((i) => <li key={i.k}><span>{i.title}</span>{i.domain ? <span className={c.value}>{i.domain}</span> : <Hint>{x.noDomain}</Hint>}</li>)}
        {unused.map((k) => {
          const domain = d.topology!.domains[k];
          return (
            <li key={k}>
              <div>{x.unused(domain)}<FieldIssues issues={d.issues} path={`domains.${k}`} /></div>
              <Button className={c.drop} variant="subtle" color="fail" leftSection={<Ic name="remove" />} aria-label={x.dropUnused(domain)} onClick={() => changeDraft(d, setDomain(d.topology!, k, ''))}>{text.form.remove}</Button>
            </li>
          );
        })}
      </ul>
      {unused.length > 0 && <Hint>{x.unusedHint}</Hint>}
      <Select label={x.kind} allowDeselect={false} data={options} value={s.ingress ?? ''} onChange={(v) => changeDraft(d, setIngress(d.topology!, d.modules, s.id, v || undefined))} />
      <FieldIssues issues={d.issues} path={`servers[${at}].ingress`} />
      {own >= 0 && <><FieldIssues issues={d.issues} path={`servers[${at}].roles[${own}]`} /><Row><Status kind={state.kind}>{state.label}</Status><Link href={CERTIFICATES}>{x.params}</Link></Row></>}
    </Panel>
  );
}

/** То, что Orbit ставит сам: только состояние. */
function Auto({ id, map }: { id: string; map?: MapServer }) {
  const d = useSharedDraft();
  const roles = autoRoles(d.topology!, d.modules, id);
  const title = roleTitles(d.modules);
  const backup = (r: string) => ownerOf(d.modules, r)?.roles.find((x) => x.name === r)?.placement === 'has-backup';
  const applied = roles.some((r) => backup(r) && map?.services.some((x) => x.role === r));
  const [copy, setCopy] = useState<string>();
  useEffect(() => {
    if (applied) api<BackupsData>('/api/backups').then((b) => {
      const last = b.servers.find((x) => x.server === id)?.backups[0];
      setCopy(last ? t.auto.lastCopy(when(last.created_at)) : t.auto.noCopy);
    }, () => setCopy(t.auto.copyUnknown));
  }, [applied, id]);
  if (!roles.length) return null;
  return (
    <Panel title={t.auto.title}>
      <Hint>{t.auto.hint}</Hint>
      <ul className={c.list}>
        {roles.map((r) => {
          const state = serviceState(r, map);
          return <li key={r}><span>{title(r)}{backup(r) && <><br /><Hint>{copy && <>{copy}. </>}<Link href="/backups">{t.auto.backups}</Link></Hint></>}</span><Status kind={state.kind}>{state.label}</Status></li>;
        })}
      </ul>
    </Panel>
  );
}

