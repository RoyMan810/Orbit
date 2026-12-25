import { useEffect, useState } from 'react';
import { api, ApiError, saveFile, useDraft } from './api.ts';
import { ExportSettings } from './Export.tsx';
import { FieldIssues, IssueList } from './Issues.tsx';
import { effectivePoints, numOrUndef, patchMonitoring, setDeadman, telegramFormError, type Topology, sourceRef } from './lib.ts';
import { Link, navigate, setKeyShown, useDirty } from './nav.tsx';
import { Secrets } from './Secrets.tsx';
import { text } from './text.ts';

const t = text.settings;
const k = text.backupKey;

/** Показ приватного ключа один раз: копирование, файл, обязательное подтверждение. Общий с шагом 4 мастера. */
export interface ShownKey { privateKey: string; publicKey: string; previous: boolean }

export function KeyReveal({ privateKey, previous, onDone }: ShownKey & { onDone: () => Promise<unknown> }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const done = () => { setBusy(true); void onDone().finally(() => setBusy(false)); };
  useEffect(() => { setKeyShown(true); return () => setKeyShown(false); }, []);
  const download = () => saveFile('age-key.txt', `${privateKey}\n`);
  return (
    <div>
      <p role="alert">{k.warning}</p>
      {previous && <p role="alert">{k.replaceWarning}</p>}
      <pre>{privateKey}</pre>
      <button onClick={() => void navigator.clipboard.writeText(privateKey).then(() => setCopied(true))}>{copied ? k.copied : k.copy}</button>{' '}
      <button onClick={download}>{k.download}</button>
      <p><label><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> {k.saved}</label></p>
      <p><small>{k.activate}</small></p>
      <button disabled={!saved || busy} onClick={done}>{k.done}</button>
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
    if (replace && !window.confirm(`${k.replaceConfirm}\n\n${k.replaceWarning}`)) return;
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
    <>
      <h3>{k.title}</h3>
      {shown ? <KeyReveal {...shown} onDone={() => confirm(shown.publicKey)} /> : cfg && (
        cfg.age_public ? (
          <>
            <p>{k.publicKey}: <code>{cfg.age_public}</code>, {k.createdAt.toLowerCase()}: {cfg.age_created_at}</p>
            <p><small>{k.replaceWarning}</small></p>
            <button disabled={busy} onClick={() => void create(true)}>{k.replace}</button>
          </>
        ) : (
          <>
            <p>{k.none}</p>
            <button disabled={busy} onClick={() => void create(false)}>{k.create}</button>
          </>
        )
      )}
      {cfg && <p><label><input type="checkbox" checked={cfg.notify_success} onChange={(e) => void notify(e.target.checked)} /> {k.notify}</label> <small>{k.notifyHint}</small></p>}
      {msg && <p role="alert">{msg}</p>}
    </>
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
  const [msg, setMsg] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<NonNullable<typeof cfg>>('/api/settings/notifications').then((c) => {
    setCfg(c);
    setChat(c.chat_id ?? '');
    setTopic(c.topic_id ? String(c.topic_id) : '');
    setTopics({ incidents: String(c.topics.incidents ?? ''), backups: String(c.topics.backups ?? ''), updates: String(c.topics.updates ?? '') });
  }, (e: Error) => setMsg({ kind: 'err', text: e.message }));
  useEffect(() => void load(), []);
  useDirty('telegram', cfg !== null && (token !== '' || chat !== (cfg.chat_id ?? '') || topic !== String(cfg.topic_id ?? '') || TOPIC_KEYS.some((x) => topics[x] !== String(cfg.topics[x] ?? ''))));

  const save = async () => {
    const bad = telegramFormError(token, chat.trim(), topic, ...Object.values(topics));
    if (bad) return setMsg({ kind: 'err', text: bad });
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
      setMsg({ kind: saved ? 'warn' : 'err', text: schema ? t.telegramRejected : (e as Error).message });
    } finally {
      setToken(''); // открытый токен не остаётся в состоянии
      setBusy(false);
    }
  };
  const failed = cfg ? [...(cfg.topic_id && cfg.failed_topics.includes(cfg.topic_id) ? [t.topicCommon] : []), ...TOPIC_KEYS.filter((x) => cfg.failed_topics.includes(cfg.topics[x] ?? 0)).map((x) => t.topics[x])] : [];
  const colors = { ok: '#1b5e20', warn: '#8a6d00', err: '#b00020' } as const;
  return (
    <>
      <h3>{t.telegram}</h3>
      <p>{t.telegramHint}</p>
      <div><label>{t.token} <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} size={40} /></label> <em>{cfg?.token_set ? t.tokenSet : t.tokenNone}</em></div>
      <div><label>{t.chatId} <input value={chat} onChange={(e) => setChat(e.target.value)} /></label>{' '}
        <label>{t.topicId} <input type="number" min={1} value={topic} onChange={(e) => setTopic(e.target.value)} style={{ width: 90 }} /></label></div>
      <p>{t.topicsHint}</p>
      <div>{TOPIC_KEYS.map((x) => <label key={x}>{t.topics[x]} <input type="number" min={1} value={topics[x]} onChange={(e) => setTopics({ ...topics, [x]: e.target.value })} style={{ width: 90 }} />{' '}</label>)}</div>
      {failed.length > 0 && <p role="alert" style={{ color: '#8a6d00' }}>{t.topicFailed(failed)}</p>}
      <button disabled={busy || !chat.trim()} onClick={() => void save()}>{busy ? t.sending : t.saveTest}</button>
      {msg && <p role={msg.kind === 'ok' ? 'status' : 'alert'} style={{ color: colors[msg.kind] }}>{msg.text}</p>}
    </>
  );
}

/** Адрес «мёртвого человека» в черновике; общий с шагом мастера. */
export function DeadmanField({ topology, onChange }: { topology: Topology; onChange: (t: Topology) => void }) {
  return (
    <div>
      <label>{t.deadman} <input value={topology.notifications?.deadman_url ?? ''} size={50} placeholder="https://" onChange={(e) => onChange(setDeadman(topology, e.target.value))} /></label>{' '}
      <button onClick={() => onChange(setDeadman(topology, ''))}>{t.deadmanClear}</button>
    </div>
  );
}

export function Settings() {
  const d = useDraft();
  const [keyRevision, setKeyRevision] = useState(0);
  const top = d.topology;
  // undefined: ещё загружается; '': получить не удалось
  const [version, setVersion] = useState<string>();
  useEffect(() => void api<{ version: string }>('/api/health').then((r) => setVersion(r.version ?? ''), () => setVersion('')), []);
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!top) return <p>{text.loading}</p>;
  const m = top.monitoring ?? {};
  const own = m.points ?? [];
  // кандидаты: серверы с ролью monitoring плюс уже выбранные (чтобы любую точку можно было убрать)
  const candidates = [...new Set([...top.servers.filter((s) => s.roles.includes('monitoring')).map((s) => s.id), ...own])];
  // пустой список = все серверы с ролью monitoring: флажки показывают то, что сохранится
  const chosen = effectivePoints(top, candidates);
  const isDefault = own.length === 0;
  const edit = d.setTopology;
  const num = (v: string) => numOrUndef(v);
  return (
    <>
      <h2>{text.nav.settings}</h2>
      <Telegram />
      <BackupKey />
      <Secrets revision={keyRevision} />
      <h3>{t.monitoring}</h3>
      <p>{t.monitoringHint}</p>
      <IssueList issues={d.issues} />
      <div>{t.points}: {candidates.length === 0 && <em>{t.pointsEmpty}</em>}
        {isDefault && candidates.length > 0 && <p><em>{t.pointsDefault}</em></p>}
        {candidates.map((id) => (
          <label key={id} style={{ marginRight: 12 }}>
            <input type="checkbox" checked={chosen.includes(id)} disabled={chosen.length === 1 && chosen[0] === id} onChange={(e) => edit(patchMonitoring(top, { points: e.target.checked ? [...chosen, id] : chosen.filter((x) => x !== id) }))} /> {id}
          </label>
        ))}
        <FieldIssues issues={d.issues} path="monitoring.points" deep />
      </div>
      <div>
        <label>{t.interval} <input type="number" min={30} max={3600} style={{ width: 80 }} value={m.interval_seconds ?? ''} onChange={(e) => edit(patchMonitoring(top, { interval_seconds: num(e.target.value) }))} /></label>{' '}
        <label>{t.failure} <input type="number" min={1} max={10} style={{ width: 60 }} value={m.thresholds?.failure ?? ''} onChange={(e) => edit(patchMonitoring(top, { thresholds: { ...m.thresholds, failure: num(e.target.value) } }))} /></label>{' '}
        <label>{t.success} <input type="number" min={1} max={10} style={{ width: 60 }} value={m.thresholds?.success ?? ''} onChange={(e) => edit(patchMonitoring(top, { thresholds: { ...m.thresholds, success: num(e.target.value) } }))} /></label>
        <FieldIssues issues={d.issues} path="monitoring" deep />
      </div>
      <DeadmanField topology={top} onChange={edit} />
      <FieldIssues issues={d.issues} path="notifications" deep />
      <p>
        <button onClick={() => void d.validate(top)}>{text.validate}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected)}>{t.saveDraft}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected).then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button>{' '}
        <Link href="/plan">{t.toPlan}</Link> {d.status}
      </p>
      <ExportSettings onKeyChange={() => setKeyRevision((n) => n + 1)} />
      {version !== undefined && <p><small>
        {version ? `Orbit ${version}` : t.versionUnknown}{' · '}
        <a href={sourceRef(version).code} target="_blank" rel="noreferrer">{version ? t.sourceCode : t.repository}</a>{' · '}
        <a href={sourceRef(version).license} target="_blank" rel="noreferrer">{t.license}</a>
      </small></p>}
    </>
  );
}
