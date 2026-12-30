// Страница сервера: шапка с адресом, сервисы, сайты и служебное. Правки идут в общий черновик, сохраняет и применяет их полоса изменений.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Modal, Select, TextInput, Title } from '@mantine/core';
import { api, readAddress, type AddressReply } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { changeDraft, FieldIssues } from '../Issues.tsx';
import { domainKeysOf, EXTERNAL_INGRESS, ownerOf, roleTitles, when, type BackupsData, type ModuleInfo, type Topology, type TServer } from '../lib.ts';
import { Link, LinkButton } from '../nav.tsx';
import type { MapServer } from '../overview.ts';
import { addServices, autoRoles, ownsModuleConfig, setAddress, setIngress } from '../services.ts';
import { text } from '../text.ts';
import { LongTask } from '../ui/LongTask.tsx';
import { Hint, Ic, Row, Status } from '../ui/ui.tsx';
import { AddService } from './AddService.tsx';
import { ServiceCard } from './ServiceCard.tsx';
import { addressNote, lateAddress, serviceState, splitCards, type ListedServer, type ServerRow } from './state.ts';
import c from './server.module.css';

const t = text.server;

/** Блок боковой колонки; id: якорь для ссылки из плана. */
const Panel = ({ id, title, children }: { id?: string; title: string; children: ReactNode }) => <section id={id} className={c.panel}><Title order={2} size="h3">{title}</Title>{children}</section>;

export function ServerPage({ row, info, map }: { row: ListedServer; info?: ServerRow; map?: MapServer }) {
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

  const plan = (roles: string[]) => {
    const next = addServices(topology, d.modules, id, roles);
    return read?.public && read.address && !next.servers.find((x) => x.id === id)?.address ? setAddress(next, id, read.address) : next;
  };
  const add = (roles: string[]) => {
    if (!read && !s?.address) wanted.current = [...wanted.current, ...roles];
    changeDraft(d, plan(roles));
  };
  const [adding, setAdding] = useState(false);

  const services = s?.roles.filter((r) => r !== 'ingress') ?? [];
  // сам Orbit и один сервис: хватает одного столбца
  const left = services.filter((r) => r !== 'controller').length > 1 ? splitCards(services.map((r) => cardWeight(topology, d.modules, id, r))) : services.length;
  const note = read ? addressNote(s?.address ?? '', read) : null;
  const issue = (path: string, deep?: boolean) => <FieldIssues issues={d.issues} path={`servers[${at}]${path}`} deep={deep} />;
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
          <LinkButton href="/adopt" leftSection={<Ic name="fetch" />}>{text.adopt.open}</LinkButton>
        </div>
      </header>
      {s && <>{issue('')}{issue('.id')}{issue('.roles')}{issue('.adopted', true)}{issue('.adopted_static', true)}</>}

      {services.length === 0 ? (
        <section className={c.panel}>
          <Title order={2}>{t.add.first}</Title>
          <Hint>{t.add.firstHint}</Hint>
          {since !== null && !s && <LongTask title={t.address.reading(id)} startedAt={since} stays="screen" />}
          <AddService server={id} plan={plan} onAdd={add} />
        </section>
      ) : (
        <div className={c.columns}>
          {/* широкий экран: два столбца, узкий: те же карточки друг под другом в том же порядке */}
          <div className={c.services}>
            {[services.slice(0, left), services.slice(left)].map((list, n) => list.length > 0 && <div key={n} className={c.cards}>{list.map((r) => <ServiceCard key={r} server={s!} at={at} role={r} map={map} />)}</div>)}
          </div>
          {/* файрвол, расхождения и удаление сервера встанут сюда же (задача 10) */}
          <aside className={c.side}>
            <Sites s={s!} at={at} map={map} />
            <Auto id={id} map={map} />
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
  const state = serviceState('ingress', map);
  return (
    <Panel id="sites" title={x.title}>
      {sites.length === 0 && <Hint>{x.empty}</Hint>}
      <ul className={c.list}>
        {sites.map((i) => <li key={i.k}><span>{i.title}</span>{i.domain ? <span className={c.value}>{i.domain}</span> : <Hint>{x.noDomain}</Hint>}</li>)}
      </ul>
      <Select label={x.kind} allowDeselect={false} data={options} value={s.ingress ?? ''} onChange={(v) => changeDraft(d, setIngress(d.topology!, d.modules, s.id, v || undefined))} />
      <FieldIssues issues={d.issues} path={`servers[${at}].ingress`} />
      {own >= 0 && <><FieldIssues issues={d.issues} path={`servers[${at}].roles[${own}]`} /><Row><Status kind={state.kind}>{state.label}</Status><Link href="/modules">{x.params}</Link></Row></>}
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

