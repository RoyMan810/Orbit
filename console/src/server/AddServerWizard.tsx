// Мастер нового сервера: подключить, выбрать сервисы; третий шаг это общее окно плана. До «Дальше» черновик не меняется.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button, Modal, Switch, TextInput, Title } from '@mantine/core';
import { api, readAddress, type AddressReply } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { FieldIssues } from '../Issues.tsx';
import { domainKeysOf, fwPerServer, omit, ownerOf, roleTitles, serverHref, type Topology } from '../lib.ts';
import { setDirty, useDirty } from '../nav.tsx';
import { SchemaForm } from '../SchemaForm.tsx';
import { addServices, autoChanges, ownsModuleConfig } from '../services.ts';
import { text } from '../text.ts';
import { ask, isAsking, useFocusBack } from '../ui/dialog.tsx';
import { LongTask } from '../ui/LongTask.tsx';
import { CopyBlock, ErrorText, Hint, Ic, LoadError, Notice, Row } from '../ui/ui.tsx';
import { ServicePicker } from './AddService.tsx';
import { discoverServer, type Found } from './AdoptedCard.tsx';
import { Ssh } from './FirewallCard.tsx';
import { DomainField } from './ServiceCard.tsx';
import { addressNote, sshIssue, type ServerRow } from './state.ts';
import { firewallOn, missingFields, nameUse, noChoice, primarySchema, withChoice, type Choice } from './wizard.ts';
import c from './wizard.module.css';

const t = text.wizard;
const FORM = 'wizard';

/** Чем кончился мастер. draft: черновик с выбранным, над страницей сервера откроется план; found: показать принятие найденного. */
export interface WizardEnd { id: string; draft?: Topology; found?: Found }
type OnEnd = (end: WizardEnd) => Promise<boolean>;
interface ConnectProps { rows: ServerRow[] | null | undefined; listError: string | null; /** Перечитать список; null: не прочитан */ onRead: () => Promise<ServerRow[] | null>; onWaiting: () => void; onConnected: (id: string) => void; onEnd: OnEnd }

/** id: сервер уже подключился. rows и listError: список серверов, его опрашивает экран «Серверы». onEnd: false, если человек решил остаться. */
export function AddServerWizard({ id, onClose, ...connect }: ConnectProps & { id?: string; onClose: () => void }) {
  const { onEnd } = connect;
  useFocusBack();
  // шаг сменился: кнопки прежнего пропали, клавиатура и диктор продолжают с нового
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => { if (id) body.current?.focus(); }, [id]);
  const close = () => {
    if (isAsking()) return;
    // на первом шаге экран под окном не меняется: спрашивать не о чем
    if (id) void onEnd({ id }); else onClose();
  };
  const at = id ? 1 : 0;
  return (
    <Modal opened onClose={close} title={id ? t.title(id) : text.servers.add} size={760} closeButtonProps={{ 'aria-label': text.ui.dialog.close }} transitionProps={{ duration: 0 }} returnFocus={false}>
      <ol className={c.steps} aria-label={t.stepsLabel}>
        {t.steps.map((s, i) => <li key={s} data-state={i < at ? 'done' : i === at ? 'now' : undefined} aria-current={i === at ? 'step' : undefined}>{s}</li>)}
      </ol>
      <div ref={body} className={c.body} tabIndex={-1} role="group" aria-label={t.steps[at]}>
        {id ? <Choose id={id} onEnd={onEnd} onLater={close} /> : <Connect {...connect} />}
      </div>
    </Modal>
  );
}

function Connect({ rows, listError, onRead, onWaiting, onConnected, onEnd }: ConnectProps) {
  const x = text.servers;
  const d = useSharedDraft();
  const form = useId();
  const [name, setName] = useState('');
  // known: такой сервер уже был, его подключают заново
  const [added, setAdded] = useState<{ name: string; known: boolean; command: string; expiresAt: number; since: number } | null>(null);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<{ title: string; text?: string; action?: 'open' | 'retry' } | null>(null);
  const [busy, setBusy] = useState(false);
  const waiting = added !== null && !expired;
  // мастер закрыли, пока шёл запрос: дальше ни вопросов, ни команды
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; }; }, []);
  const online = !!added && (rows?.some((r) => r.name === added.name && r.status === 'online') ?? false);
  const connected = useRef<() => void>(undefined);
  useEffect(() => { connected.current = () => { if (added?.known) void onEnd({ id: added.name }); else if (added) onConnected(added.name); }; });
  useEffect(() => { if (online) connected.current?.(); }, [online]);
  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setExpired(true), added.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [added]);
  // нажатая кнопка пропала вместе с прежним видом; истечение срока само фокус не отбирает
  const act = useRef<HTMLDivElement>(null);
  useEffect(() => { if (added && (!expired || document.activeElement === document.body)) act.current?.querySelector('button')?.focus(); }, [added, expired]);

  /** Был ли такой сервер; null: подключать нельзя или человек передумал. */
  const check = async (): Promise<boolean | null> => {
    // новая команда взамен истёкшей: об этом имени уже спрашивали
    if (added?.name === name) return added.known;
    const list = await onRead();
    if (gone.current) return null;
    if (!list) { setError({ title: t.nameUnread, action: 'retry' }); return null; }
    const use = nameUse(name, list, d.topology, d.applied);
    if (use === 'online') { setError({ title: t.taken(name), action: 'open' }); return null; }
    if (use === 'free') return false;
    return (await ask({ ...t.again, title: t.again.title(name) })) || null;
  };
  const add = async () => {
    if (busy || waiting) return; // Enter в поле имени: команда уже есть
    setError(null);
    setBusy(true);
    try {
      const known = await check();
      if (known !== null && !gone.current) {
        const r = await api<{ command: string; expiresAt: number }>('/api/servers', 'POST', { name });
        if (gone.current) return;
        setExpired(false);
        setAdded({ ...r, name, known, since: Date.now() });
        onWaiting();
      }
    } catch (e) {
      setError({ title: x.addFailed, text: (e as Error).message });
    }
    setBusy(false);
  };
  const actions = {
    open: <Button component="a" href={serverHref(name)} onClick={(e) => { e.preventDefault(); void onEnd({ id: name }); }}>{t.openServer}</Button>,
    retry: <Button type="submit" form={form} leftSection={<Ic name="refresh" />} loading={busy}>{text.ui.retry}</Button>,
  };
  return (
    <>
      <form id={form} className={c.name} onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <TextInput data-autofocus label={x.name} description={x.nameHint} value={name} onChange={(e) => { setName(e.target.value); setError(null); }} pattern="[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?" title={x.nameHint} autoComplete="off" spellCheck={false} required readOnly={waiting || busy} />
        {!added && <Button type="submit" variant="filled" leftSection={<Ic name="add" />} loading={busy}>{x.getCommand}</Button>}
      </form>
      {!added && <Hint>{x.addHint}</Hint>}
      {error && <Notice kind="fail" title={error.title} action={error.action && actions[error.action]}>{error.text}</Notice>}
      {waiting && (
        <Notice kind="info" title={x.commandTitle(new Date(added.expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }))}>
          <strong>{x.commandSecret}</strong>
          <div ref={act}><CopyBlock key={added.since} value={added.command} copyLabel={x.copyCommand} /></div>
          {x.commandOther} <code>/etc/komodo/*.orbit-old</code>.
        </Notice>
      )}
      {expired && <Notice kind="warn" title={t.expired} action={<div ref={act}><Button type="submit" form={form} variant="filled" leftSection={<Ic name="refresh" />} loading={busy}>{t.renew}</Button></div>}>{t.expiredHint}</Notice>}
      {added && listError && !error && <LoadError>{text.server.listFailed} {listError}</LoadError>}
      {waiting && <div className={c.wait}><LongTask key={added.since} title={t.waiting(added.name)} startedAt={added.since} stays="server" /><Hint>{t.waitingHint}</Hint></div>}
    </>
  );
}

function Choose({ id, onEnd, onLater }: { id: string; onEnd: OnEnd; onLater: () => void }) {
  const d = useSharedDraft();
  const { modules } = d;
  const topology = d.topology!;
  const [choice, setChoice] = useState<Choice>(noChoice);
  const [typed, setTyped] = useState(false);
  useDirty(FORM, typed);

  const [read, setRead] = useState<AddressReply>();
  const [found, setFound] = useState<Found>();
  const [unread, setUnread] = useState<string | null>(null);
  const [since, setSince] = useState<number | null>(Date.now);
  // адрес и поиск установок по очереди: параллельные чтения одного сервера обрывают друг друга
  const readServer = useCallback(async () => {
    setSince(Date.now());
    setRead(await readAddress(id).catch((e: Error): AddressReply => ({ address: null, public: false, reason: e.message })));
    try {
      setFound(await discoverServer(id));
      setUnread(null);
    } catch (e) {
      setUnread((e as Error).message);
    }
    setSince(null);
  }, [id]);
  const started = useRef(false);
  useEffect(() => { if (!started.current) { started.current = true; void readServer(); } }, [readServer]);

  const edit = (p: Partial<Choice>) => { setTyped(true); setChoice((x) => ({ ...x, ...p })); };
  // введённое человеком, даже пустое, прочитанный адрес не заменяет
  const [ownAddress, setOwnAddress] = useState<string>();
  const address = ownAddress ?? topology.servers.find((s) => s.id === id)?.address ?? (read?.public ? read.address ?? '' : '');
  const next = withChoice(topology, modules, id, { ...choice, address });
  const title = roleTitles(modules);
  const picked = next.servers.find((s) => s.id === id)?.roles.filter((r) => choice.picked.includes(r)) ?? [];
  const auto = picked.length ? autoChanges(topology, addServices(topology, modules, id, picked), modules, picked) : [];
  // управление могло стоять в черновике ещё до мастера
  const firewall = fwPerServer(next, id).manage ?? false;
  const ssh = sshIssue(next, id);
  const missing = [...missingFields(next, modules, id, picked), ...(ssh?.severity === 'error' ? [t.ssh] : [])];
  const setFirewall = (firewall: Choice['firewall']) => edit({ firewall });
  // кнопка «Исправить» у замечания о SSH правит выбор мастера, а не общий черновик
  const local = { ...d, topology: next, issues: [], setTopology: (x: typeof next) => setFirewall(fwPerServer(x, id)) };

  const toggle = (on: boolean) => setFirewall(on ? firewallOn(topology, id) : fwPerServer(topology, id).manage ? { ...fwPerServer(topology, id), manage: false } : undefined);
  // источник SSH и замечание о нём появляются под закреплённым низом окна: человек должен их увидеть
  const access = useRef<HTMLDivElement>(null);
  const shown = typed && firewall ? ssh?.message ?? '' : null;
  useEffect(() => { if (shown !== null) access.current?.scrollIntoView({ block: 'nearest' }); }, [shown]);

  const task = since !== null && <LongTask key={since} title={t.reading(id)} startedAt={since} stays="screen" />;
  const later = <Button onClick={onLater}>{t.later}</Button>;
  if (!read || (!found && unread === null)) return <>{task}<Row>{later}</Row></>;

  const fresh = [...(found?.projects ?? []).filter((p) => p.state === 'new' && p.entry && !p.refusal).map((p) => p.project ?? p.containers.join(', ')), ...(found?.static_installs ?? []).filter((x) => x.state === 'new' && !x.refusal).map((x) => title(x.role))];
  const note = addressNote(address, read);
  const again = (label: string) => <Button leftSection={<Ic name="refresh" />} disabled={since !== null} onClick={() => void readServer()}>{label}</Button>;
  const go = async () => {
    setDirty(false, FORM); // введённое в мастере уходит в черновик, а не пропадает
    if (!(await onEnd({ id, draft: next }))) setDirty(typed, FORM);
  };
  return (
    <>
      {fresh.length > 0
        ? <Notice kind="info" title={`${t.found}: ${fresh.join(', ')}`} action={<Button variant="filled" leftSection={<Ic name="fetch" />} onClick={() => void onEnd({ id, found })}>{t.toAdopt}</Button>}>{t.foundHint}</Notice>
        : <p role="status"><Hint>{t.connected} {unread === null && t.nothingFound}</Hint></p>}
      {unread !== null && <Notice kind="unknown" title={t.notRead} action={again(text.ui.retry)}><ErrorText>{unread}</ErrorText></Notice>}
      {task}
      <ServicePicker server={id} value={choice.picked} onChange={(roles) => setChoice((x) => ({ ...x, picked: roles }))} presets />
      <div className={c.services}>{picked.map((role) => {
        const m = ownerOf(modules, role)!;
        const own = primarySchema(m.roles.find((r) => r.name === role)!.config_schema);
        const common = ownsModuleConfig(next, m, id, role) ? primarySchema(m.config_schema) : null;
        const keys = domainKeysOf(m, role);
        const form = (schema: Record<string, unknown> | null, value: Record<string, unknown> | undefined, of: string | undefined, onChange: (v: Record<string, unknown>) => void) => {
          if (!schema) return null;
          const fields = Object.keys(schema.properties as object);
          const rest = omit(value ?? {}, ...fields);
          return <SchemaForm primary={fields} schema={schema} module={m.id} role={of} server={of && id} value={omit(value ?? {}, ...Object.keys(rest))} onChange={(v) => onChange({ ...rest, ...v })} />;
        };
        return (keys.length > 0 || own || common) && (
          <div key={role} role="group" aria-label={title(role)} className={c.service}>
            <Title order={3} size="h4">{title(role)}</Title>
            {keys.map((k) => <DomainField key={k} value={next.domains[k] ?? ''} address={address} onChange={(v) => edit({ domains: { ...choice.domains, [k]: v } })} />)}
            {form(own, next.servers.find((s) => s.id === id)?.role_config?.[role], role, (v) => edit({ roles: { ...choice.roles, [role]: v } }))}
            {form(common, next.modules[m.id]?.config, undefined, (v) => edit({ common: { ...choice.common, [m.id]: v } }))}
          </div>
        );
      })}</div>
      <div className={c.address}>
        <TextInput label={text.server.address.label} value={address} autoComplete="off" spellCheck={false} onChange={(e) => { setTyped(true); setOwnAddress(e.target.value); }} />
        <div className={c.note}><Hint>{note.text}</Hint>{note.fill && <Button onClick={() => setOwnAddress(note.fill)}>{text.server.address.fill}</Button>}{!read.address && again(text.server.address.again)}</div>
      </div>
      {auto.length > 0 && <div role="status" className={c.auto}><strong>{text.server.add.auto}</strong><ul>{auto.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      <div ref={access} className={c.firewall}>
        <Switch label={t.firewall} description={firewall ? t.firewallHint : t.firewallOff} checked={firewall} onChange={(e) => toggle(e.target.checked)} />
        {firewall && <Ssh id={id} top={next} edit={local.setTopology} />}
        {ssh && <FieldIssues issues={[ssh]} path={ssh.path} d={local} />}
      </div>
      <footer className={c.foot}>
        {later}
        <span role="status"><Hint>{!picked.length ? t.pick : missing.length > 0 && t.missing(missing)}</Hint></span>
        <Button variant="filled" disabled={!picked.length || missing.length > 0 || d.busy} onClick={() => void go()}>{t.next}</Button>
      </footer>
    </>
  );
}
