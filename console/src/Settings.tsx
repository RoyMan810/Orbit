import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Button, Checkbox, Input, NumberInput, PasswordInput, TextInput } from '@mantine/core';
import { api, ApiError, saveFile } from './api.ts';
import { useSharedDraft, type SharedDraft } from './draft.tsx';
import { ExportSettings } from './Export.tsx';
import { CERTIFICATES, moduleHome, MONITORING_PARAMS } from './fieldHome.ts';
import { FieldIssues } from './Issues.tsx';
import { effectivePoints, numOrUndef, patchMonitoring, setDeadman, telegramFormError, when, type ModuleInfo, type Topology, sourceRef } from './lib.ts';
import { LinkButton, setKeyShown, useDirty } from './nav.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import { Secrets } from './Secrets.tsx';
import { text } from './text.ts';
import { Lines } from './Topology.tsx';
import { ask } from './ui/dialog.tsx';
import { CopyBlock, Empty, Facts, Hint, Ic, Loading, LoadError, Notice, Page, Row, Section, Stack } from './ui/ui.tsx';
import c from './Settings.module.css';

const t = text.settings;
const k = text.backupKey;

/** Показ приватного ключа один раз: копирование, файл, обязательное подтверждение. Общий с шагом 4 мастера. */
export interface ShownKey { privateKey: string; publicKey: string; previous: boolean }

export function KeyReveal({ privateKey, previous, onDone }: ShownKey & { onDone: () => Promise<unknown> }) {
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const done = () => { setBusy(true); void onDone().finally(() => setBusy(false)); };
  useEffect(() => { setKeyShown(true); return () => setKeyShown(false); }, []);
  const download = () => saveFile('age-key.txt', `${privateKey}\n`);
  return (
    <div>
      <Notice kind="warn" title={k.shownOnce}>{k.warning}</Notice>
      {previous && <Notice kind="warn" title={k.keepBoth}>{k.replaceWarning}</Notice>}
      <CopyBlock value={privateKey} />
      <Stack>
        <Button leftSection={<Ic name="download" />} onClick={download}>{k.download}</Button>
        <Checkbox label={k.saved} description={k.activate} checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <Button variant="filled" disabled={!saved || busy} onClick={done}>{k.done}</Button>
      </Stack>
    </div>
  );
}

function BackupKey() {
  const [cfg, setCfg] = useState<{ age_public: string | null; age_created_at: string | null; notify_success: boolean } | null>(null);
  const [shown, setShown] = useState<ShownKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api<NonNullable<typeof cfg>>('/api/settings/backup').then(setCfg, (e: Error) => setMsg(e.message));
  useEffect(() => void load(), []);
  const create = async (replace: boolean) => {
    if (replace && !(await ask({ ...k.replaceAsk, what: <>{k.replaceAsk.what}<Notice kind="warn" quiet>{k.replaceWarning}</Notice></> }))) return;
    setMsg(null);
    setBusy(true);
    try {
      setShown(await api<ShownKey>('/api/settings/backup-key', 'POST', {}));
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy(false);
  };
  // при ошибке ключ остаётся на экране: подтверждение можно повторить
  const confirm = async (publicKey: string) => {
    setMsg(null);
    try {
      await api('/api/settings/backup-key/confirm', 'POST', { publicKey });
      setShown(null);
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'key_mismatch') setShown(null); // ключ создали заново в другой вкладке: этот уже не подтвердить
      setMsg((e as Error).message);
    }
  };
  const notify = (on: boolean) => api('/api/settings/backup-notify', 'PUT', { notify_success: on }).then(load, (e: Error) => setMsg(e.message));
  return (
    <Section title={k.title}>
      {!cfg && !shown && (msg ? <LoadError onRetry={() => { setMsg(null); void load(); }}>{msg}</LoadError> : <Loading />)}
      {(cfg || shown) && msg && <Notice kind="fail">{msg}</Notice>}
      {shown ? <KeyReveal {...shown} onDone={() => confirm(shown.publicKey)} /> : cfg && (
        cfg.age_public ? (
          <>
            <Facts items={[[k.publicKey, <code key="key">{cfg.age_public}</code>], [k.createdAt, cfg.age_created_at ? when(cfg.age_created_at) : text.secrets.never]]} />
            <Row><Button leftSection={<Ic name="refresh" />} disabled={busy} onClick={() => void create(true)}>{k.replace}</Button><Hint>{k.replaceWarning}</Hint></Row>
          </>
        ) : <Notice kind="warn" action={<Button variant="filled" disabled={busy} onClick={() => void create(false)}>{k.create}</Button>}>{k.none}</Notice>
      )}
      {cfg && <Checkbox mt="md" label={k.notify} description={k.notifyHint} checked={cfg.notify_success} onChange={(e) => void notify(e.target.checked)} />}
    </Section>
  );
}
// Токен в Orbit уже сохранён, а секрет Komodo не обновлён: предупреждение, не отказ
const SAVED_WITH_WARNING = ['komodo_failed', 'variable_not_secret'];

type TopicKey = keyof typeof t.topics;
const TOPIC_KEYS = Object.keys(t.topics) as TopicKey[];
const NO_TOPICS: Record<TopicKey, string> = { incidents: '', backups: '', updates: '' };

function Telegram() {
  const [cfg, setCfg] = useState<{ chat_id: string | null; topic_id: number | null; topics: Record<TopicKey, number | null>; failed_topics: number[]; token_set: boolean } | null>(null);
  const [token, setToken] = useState('');
  const [chat, setChat] = useState('');
  const [topic, setTopic] = useState('');
  const [topics, setTopics] = useState(NO_TOPICS);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'warn' | 'fail'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<NonNullable<typeof cfg>>('/api/settings/notifications').then((c) => {
    setCfg(c);
    setChat(c.chat_id ?? '');
    setTopic(c.topic_id ? String(c.topic_id) : '');
    setTopics({ incidents: String(c.topics.incidents ?? ''), backups: String(c.topics.backups ?? ''), updates: String(c.topics.updates ?? '') });
  }, (e: Error) => setMsg({ kind: 'fail', text: e.message }));
  useEffect(() => void load(), []);
  useDirty('telegram', cfg !== null && (token !== '' || chat !== (cfg.chat_id ?? '') || topic !== String(cfg.topic_id ?? '') || TOPIC_KEYS.some((x) => topics[x] !== String(cfg.topics[x] ?? ''))));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const bad = telegramFormError(token, chat.trim(), topic, ...Object.values(topics));
    if (bad) return setMsg({ kind: 'fail', text: bad });
    setBusy(true);
    setMsg(null);
    try {
      await api('/api/settings/telegram', 'PUT', { ...(token ? { token } : {}), chat_id: chat.trim(), topic_id: numOrUndef(topic) ?? null, topics: Object.fromEntries(TOPIC_KEYS.map((x) => [x, numOrUndef(topics[x]) ?? null])) });
      setMsg({ kind: 'ok', text: t.telegramOk });
      void load();
    } catch (e) {
      const code = e instanceof ApiError ? e.body.error : undefined;
      // ошибка схемы Fastify приходит английским текстом: показываем свой
      const schema = e instanceof ApiError && e.body.code === 'FST_ERR_VALIDATION';
      const saved = typeof code === 'string' && SAVED_WITH_WARNING.includes(code);
      if (saved) void load(); // при отказе введённые Chat ID и тема остаются в полях
      setMsg({ kind: saved ? 'warn' : 'fail', text: schema ? t.telegramRejected : (e as Error).message });
    } finally {
      setToken(''); // открытый токен не остаётся в состоянии
      setBusy(false);
    }
  };
  const failed = cfg ? [...(cfg.topic_id && cfg.failed_topics.includes(cfg.topic_id) ? [t.topicCommon] : []), ...TOPIC_KEYS.filter((x) => cfg.failed_topics.includes(cfg.topics[x] ?? 0)).map((x) => t.topics[x])] : [];
  return (
    <Section title={t.telegram} hint={t.telegramHint}>
      {/* без загруженных настроек пустые поля выдали бы себя за «не задано» */}
      {!cfg ? (msg ? <LoadError onRetry={() => { setMsg(null); void load(); }}>{msg.text}</LoadError> : <Loading />) : (
        <form onSubmit={(e) => void save(e)}>
          {failed.length > 0 && <Notice kind="warn">{t.topicFailed(failed)}</Notice>}
          <Stack>
            <PasswordInput label={t.token} description={cfg.token_set ? t.tokenSet : t.tokenNone} autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
            <TextInput label={t.chatId} value={chat} onChange={(e) => setChat(e.target.value)} />
            <NumberInput allowNegative={false} allowDecimal={false} label={t.topicId} min={1} value={topic} onChange={(v) => setTopic(String(v))} />
            <div>
              <Hint>{t.topicsHint}</Hint>
              <div className={c.topics}>{TOPIC_KEYS.map((x) => <NumberInput key={x} allowNegative={false} allowDecimal={false} label={t.topics[x]} min={1} value={topics[x]} onChange={(v) => setTopics({ ...topics, [x]: String(v) })} />)}</div>
            </div>
            <Button type="submit" variant="filled" disabled={busy || !chat.trim()}>{busy ? t.sending : t.saveTest}</Button>
          </Stack>
          {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
        </form>
      )}
    </Section>
  );
}

/** Адрес «мёртвого человека» в черновике; общий с шагом мастера. */
export function DeadmanField({ topology, onChange }: { topology: Topology; onChange: (t: Topology) => void }) {
  return (
    <Row end>
      <TextInput className={c.wide} label={t.deadman} value={topology.notifications?.deadman_url ?? ''} onChange={(e) => onChange(setDeadman(topology, e.target.value))} />
      <Button onClick={() => onChange(setDeadman(topology, ''))}>{t.deadmanClear}</Button>
    </Row>
  );
}

/** Разделы, которые правят черновик: последними на экране. Общие с последними шагами мастера. */
export function DraftZone({ d, children }: { d: SharedDraft; children: (top: Topology) => ReactNode }) {
  if (d.error) return <Section title={t.viaPlan}><LoadError onRetry={() => void d.reload()}>{d.error}</LoadError></Section>;
  if (!d.topology) return <Loading />;
  return <div className={c.zone}>{children(d.topology)}</div>;
}

/** Часть экрана, на которую ведёт ссылка оглавления. */
const Part = ({ id, children }: { id?: string; children: ReactNode }) => <div id={id} tabIndex={-1} className={c.part}>{children}</div>;

function Contents() {
  // undefined: ещё загружается; '': получить не удалось
  const [version, setVersion] = useState<string>();
  useEffect(() => void api<{ version: string }>('/api/health').then((r) => setVersion(r.version ?? ''), () => setVersion('')), []);
  const links = (items: [id: string, title: string][]) => <ul>{items.map(([id, title]) => <li key={id}><a href={`#${id}`}>{title}</a></li>)}</ul>;
  return (
    <nav className={c.toc} aria-label={t.toc}>
      <div><h2>{t.now}</h2>{links([['telegram', t.telegram], ['backup-key', k.title], ['secrets', text.secrets.title], ['export-git', text.export.title]])}</div>
      <div><h2>{t.viaPlan}</h2>{links([['certificates', t.certificates], ['access', t.access], ['monitoring', t.monitoring], ['deadman', text.setup.deadmanStep], ['ports', t.ports]])}</div>
      <div>
        <h2>{t.about}</h2>
        {version === undefined ? text.loading : (
          <ul>
            <li>{version ? `Orbit ${version}` : t.versionUnknown}</li>
            <li><a href={sourceRef(version).code} target="_blank" rel="noreferrer">{version ? t.sourceCode : t.repository}</a></li>
            <li><a href={sourceRef(version).license} target="_blank" rel="noreferrer">{t.license}</a></li>
          </ul>
        )}
      </div>
    </nav>
  );
}

/** Общие параметры модуля, у которого нет карточки на странице сервера. */
function ModuleParams({ d, top, m }: { d: SharedDraft; top: Topology; m: ModuleInfo }) {
  return (
    <>
      <h3 className={c.module}>{m.title}</h3>
      <SchemaForm schema={m.config_schema!} module={m.id} value={top.modules[m.id]?.config} onChange={(v) => d.setTopology({ ...top, modules: { ...top.modules, [m.id]: { ...top.modules[m.id], config: v } } })} />
      <FieldIssues issues={d.issues} path={`modules.${m.id}`} deep />
    </>
  );
}

function Certificates({ d, top }: { d: SharedDraft; top: Topology }) {
  // веб-сервер, выбранный хотя бы одним сервером, или с уже заданными параметрами
  const list = d.modules.filter((m) => m.config_schema && moduleHome(m) === CERTIFICATES && (top.modules[m.id]?.config || top.servers.some((s) => `ingress-${s.ingress}` === m.id)));
  return (
    <Section title={t.certificates} hint={t.certificatesHint}>
      {list.length === 0 ? <Empty action={<LinkButton href="/servers">{text.nav.servers}</LinkButton>}>{t.certificatesNone}</Empty> : list.map((m) => <ModuleParams key={m.id} d={d} top={top} m={m} />)}
    </Section>
  );
}

function Access({ d, top }: { d: SharedDraft; top: Topology }) {
  return (
    <Section title={t.access} hint={t.accessHint}>
      <Lines label={text.topology.admin} description={text.topology.adminHint} value={top.firewall.admin_allow_from} onChange={(v) => d.setTopology({ ...top, firewall: { ...top.firewall, admin_allow_from: v } })} />
      <FieldIssues issues={d.issues} path="firewall.admin_allow_from" deep />
    </Section>
  );
}

function Monitoring({ d, top }: { d: SharedDraft; top: Topology }) {
  const m = top.monitoring ?? {};
  const own = m.points ?? [];
  // кандидаты: серверы с ролью monitoring плюс уже выбранные (чтобы любую точку можно было убрать)
  const candidates = [...new Set([...top.servers.filter((s) => s.roles.includes('monitoring')).map((s) => s.id), ...own])];
  // пустой список = все серверы с ролью monitoring: флажки показывают то, что сохранится
  const chosen = effectivePoints(top, candidates);
  const edit = d.setTopology;
  const num = (v: string | number) => numOrUndef(String(v));
  return (
    <Section title={t.monitoring} hint={t.monitoringHint}>
      <div className={c.points}>
        {candidates.length === 0 ? <Input.Wrapper label={t.points} labelElement="div"><Empty action={<LinkButton href="/servers">{text.nav.servers}</LinkButton>}>{t.pointsEmpty}</Empty></Input.Wrapper> : (
          <Checkbox.Group label={t.points} description={own.length === 0 && t.pointsDefault} value={chosen} onChange={(points) => edit(patchMonitoring(top, { points }))}>
            <div className={c.note}><Row>{candidates.map((id) => <Checkbox key={id} value={id} label={id} disabled={chosen.length === 1 && chosen[0] === id} />)}</Row></div>
          </Checkbox.Group>
        )}
        <FieldIssues issues={d.issues} path="monitoring.points" deep d={d} />
      </div>
      <Row end>
        <NumberInput allowNegative={false} allowDecimal={false} label={t.interval} value={m.interval_seconds ?? ''} onChange={(v) => edit(patchMonitoring(top, { interval_seconds: num(v) }))} />
        <NumberInput allowNegative={false} allowDecimal={false} label={t.failure} value={m.thresholds?.failure ?? ''} onChange={(v) => edit(patchMonitoring(top, { thresholds: { ...m.thresholds, failure: num(v) } }))} />
        <NumberInput allowNegative={false} allowDecimal={false} label={t.success} value={m.thresholds?.success ?? ''} onChange={(v) => edit(patchMonitoring(top, { thresholds: { ...m.thresholds, success: num(v) } }))} />
      </Row>
      <FieldIssues issues={d.issues} path="monitoring.interval_seconds" />
      <FieldIssues issues={d.issues} path="monitoring.thresholds" deep />
    </Section>
  );
}

export function Settings() {
  const d = useSharedDraft();
  const [keyRevision, setKeyRevision] = useState(0);
  const top = d.topology;
  // параметры мониторинга отдельным блоком: одним он вытягивает свой столбец вдвое
  const probes = d.modules.filter((x) => x.config_schema && top?.modules[x.id] && moduleHome(x) === MONITORING_PARAMS);
  // части черновика: пока он не прочитан, на их месте одна загрузка или ошибка
  const draft = (id: string, node: (top: Topology) => ReactNode) => top && !d.error && <Part id={id}>{node(top)}</Part>;
  return (
    <Page title={text.nav.settings} wide>
      <Contents />
      <div className={c.board}>
        <Part id="telegram"><Telegram /></Part>
        {(d.error || !top) && <Part>{d.error ? <Section title={t.viaPlan}><LoadError onRetry={() => void d.reload()}>{d.error}</LoadError></Section> : <Loading />}</Part>}
        {draft('certificates', (top) => <Certificates d={d} top={top} />)}
        {draft('monitoring', (top) => <Monitoring d={d} top={top} />)}
        {draft('deadman', (top) => (
          <Section title={text.setup.deadmanStep} hint={text.setup.deadmanHint}>
            <DeadmanField topology={top} onChange={d.setTopology} />
            <FieldIssues issues={d.issues} path="notifications" deep />
          </Section>
        ))}
        {probes.length > 0 && draft('ports', (top) => (
          <Section title={t.ports} hint={t.portsHint}>
            {probes.map((x) => <ModuleParams key={x.id} d={d} top={top} m={x} />)}
          </Section>
        ))}
        {draft('access', (top) => <Access d={d} top={top} />)}
        <Part id="backup-key"><BackupKey /></Part>
        <Part><ExportSettings onKeyChange={() => setKeyRevision((n) => n + 1)} /></Part>
      </div>
      <Part id="secrets"><Secrets revision={keyRevision} /></Part>
    </Page>
  );
}
