// Мастер нового сервера: подключить, выбрать сервисы; третий шаг это общее окно плана. До «Дальше» черновик не меняется.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Modal, Switch, TextInput, Title } from '@mantine/core';
import { api, readAddress, type AddressReply } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { FieldIssues } from '../Issues.tsx';
import { domainKeysOf, fwPerServer, omit, ownerOf, roleTitles } from '../lib.ts';
import { mayLeave, setDirty, useDirty } from '../nav.tsx';
import { SchemaForm } from '../SchemaForm.tsx';
import { addServices, autoChanges, ownsModuleConfig } from '../services.ts';
import { text } from '../text.ts';
import { isAsking, useFocusBack } from '../ui/dialog.tsx';
import { LongTask } from '../ui/LongTask.tsx';
import { CopyBlock, Hint, Ic, LoadError, Notice, Row } from '../ui/ui.tsx';
import { ServicePicker } from './AddService.tsx';
import { discoverServer, type Found } from './AdoptedCard.tsx';
import { Ssh } from './FirewallCard.tsx';
import { DomainField } from './ServiceCard.tsx';
import { addressNote, sshIssue, type ServerRow } from './state.ts';
import { firewallOn, missingFields, noChoice, primarySchema, withChoice, type Choice } from './wizard.ts';
import c from './wizard.module.css';

const t = text.wizard;
const FORM = 'wizard';

/** Чем кончился мастер: plan открыть план, found показать принятие найденного. */
export interface WizardEnd { id: string; plan?: boolean; found?: Found }

/** id: сервер уже подключился. rows и listError: список серверов, его опрашивает экран «Серверы». */
export function AddServerWizard({ id, rows, listError, onConnected, onEnd, onClose }: { id?: string; rows: ServerRow[] | null | undefined; listError: string | null; onConnected: (id: string) => void; onEnd: (end: WizardEnd) => void; onClose: () => void }) {
  useFocusBack();
  // шаг сменился: кнопки прежнего пропали, клавиатура и диктор продолжают с нового
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => { if (id) body.current?.focus(); }, [id]);
  const end = (e: WizardEnd) => { setDirty(false, FORM); onEnd(e); };
  const close = async () => {
    if (isAsking() || !(await mayLeave())) return;
    if (id) end({ id }); else onClose();
  };
  const at = id ? 1 : 0;
  return (
    <Modal opened onClose={() => void close()} title={id ? t.title(id) : text.servers.add} size={760} closeButtonProps={{ 'aria-label': text.ui.dialog.close }} transitionProps={{ duration: 0 }} returnFocus={false}>
      <ol className={c.steps} aria-label={t.stepsLabel}>
        {t.steps.map((s, i) => <li key={s} data-state={i < at ? 'done' : i === at ? 'now' : undefined} aria-current={i === at ? 'step' : undefined}>{s}</li>)}
      </ol>
      <div ref={body} className={c.body} tabIndex={-1} role="group" aria-label={t.steps[at]}>
        {id ? <Choose id={id} onEnd={end} onLater={() => void close()} /> : <Connect rows={rows} listError={listError} onConnected={onConnected} />}
      </div>
    </Modal>
  );
}

function Connect({ rows, listError, onConnected }: { rows: ServerRow[] | null | undefined; listError: string | null; onConnected: (id: string) => void }) {
  const x = text.servers;
  const [name, setName] = useState('');
  const [added, setAdded] = useState<{ command: string; expiresAt: number; since: number } | null>(null);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const online = rows?.some((r) => r.name === name && r.status === 'online') ?? false;
  const connected = useRef(onConnected);
  useEffect(() => { connected.current = onConnected; });
  useEffect(() => { if (added && online) connected.current(name); }, [added, online, name]);
  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setExpired(true), added.expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [added]);
  const add = async () => {
    if (online) return setError(t.taken(name));
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ command: string; expiresAt: number }>('/api/servers', 'POST', { name });
      setExpired(false);
      setAdded({ ...r, since: Date.now() });
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <>
      <form className={c.name} onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <TextInput data-autofocus label={x.name} description={x.nameHint} value={name} onChange={(e) => { setName(e.target.value); setError(null); }} pattern="[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?" title={x.nameHint} autoComplete="off" spellCheck={false} required readOnly={added !== null || busy} />
        {!added && <Button type="submit" variant="filled" leftSection={<Ic name="add" />} loading={busy}>{x.getCommand}</Button>}
      </form>
      {!added && <Hint>{x.addHint}</Hint>}
      {error && <Notice kind="fail" title={x.addFailed}>{error}</Notice>}
      {added && !expired && (
        <Notice kind="info" title={x.commandTitle(new Date(added.expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }))}>
          <strong>{x.commandSecret}</strong>
          <CopyBlock value={added.command} copyLabel={x.copyCommand} />
          {x.commandOther} <code>/etc/komodo/*.orbit-old</code>.
        </Notice>
      )}
      {added && expired && <Notice kind="warn" title={t.expired} action={<Button variant="filled" leftSection={<Ic name="refresh" />} loading={busy} onClick={() => void add()}>{t.renew}</Button>}>{t.expiredHint}</Notice>}
      {added && listError && <LoadError>{text.server.listFailed} {listError}</LoadError>}
      {added && !expired && <div className={c.wait}><LongTask key={added.since} title={t.waiting(name)} startedAt={added.since} stays="server" /><Hint>{t.waitingHint}</Hint></div>}
    </>
  );
}

function Choose({ id, onEnd, onLater }: { id: string; onEnd: (end: WizardEnd) => void; onLater: () => void }) {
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
  const ssh = choice.firewall ? sshIssue(next, id) : null;
  const missing = [...missingFields(next, modules, id, picked), ...(ssh?.severity === 'error' ? [t.ssh] : [])];
  const setFirewall = (firewall: Choice['firewall']) => edit({ firewall });
  // кнопка «Исправить» у замечания о SSH правит выбор мастера, а не общий черновик
  const local = { ...d, topology: next, issues: [], setTopology: (x: typeof next) => setFirewall(fwPerServer(x, id)) };

  const task = since !== null && <LongTask key={since} title={t.reading(id)} startedAt={since} stays="screen" />;
  const later = <Button onClick={onLater}>{t.later}</Button>;
  if (!read || (!found && unread === null)) return <>{task}<Row>{later}</Row></>;

  const fresh = [...(found?.projects ?? []).filter((p) => p.state === 'new' && p.entry && !p.refusal).map((p) => p.project ?? p.containers.join(', ')), ...(found?.static_installs ?? []).filter((x) => x.state === 'new' && !x.refusal).map((x) => title(x.role))];
  const note = addressNote(address, read);
  const again = (label: string) => <Button leftSection={<Ic name="refresh" />} disabled={since !== null} onClick={() => void readServer()}>{label}</Button>;
  const go = () => {
    d.setTopology(next);
    d.run.seen(); // итог прошлого применения не должен выглядеть итогом этого; неизвестный исход остаётся
    onEnd({ id, plan: true });
  };
  return (
    <>
      {fresh.length > 0
        ? <Notice kind="info" title={`${t.found}: ${fresh.join(', ')}`} action={<Button variant="filled" leftSection={<Ic name="fetch" />} onClick={() => onEnd({ id, found })}>{t.toAdopt}</Button>}>{t.foundHint}</Notice>
        : <p role="status"><Hint>{t.connected} {unread === null && t.nothingFound}</Hint></p>}
      {unread !== null && <Notice kind="unknown" title={t.notRead} action={again(text.ui.retry)}>{unread}</Notice>}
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
      <div className={c.firewall}>
        <Switch label={t.firewall} description={choice.firewall ? t.firewallHint : t.firewallOff} checked={!!choice.firewall} onChange={(e) => setFirewall(e.target.checked ? firewallOn(topology, id) : undefined)} />
        {choice.firewall && <Ssh id={id} top={next} edit={local.setTopology} />}
        {ssh && <FieldIssues issues={[ssh]} path={ssh.path} d={local} />}
      </div>
      <footer className={c.foot}>
        {later}
        <span role="status"><Hint>{!picked.length ? t.pick : missing.length > 0 && t.missing(missing)}</Hint></span>
        <Button variant="filled" disabled={!picked.length || missing.length > 0 || d.busy} onClick={go}>{t.next}</Button>
      </footer>
    </>
  );
}
