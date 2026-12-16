import { useEffect, useState } from 'react';
import { api, ApiError, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { effectivePoints, numOrUndef, patchMonitoring, setDeadman, telegramFormError } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { text } from './text.ts';

const t = text.settings;
// Токен в Orbit уже сохранён, а секрет Komodo не обновлён: предупреждение, не отказ
const SAVED_WITH_WARNING = ['komodo_failed', 'variable_not_secret'];

function Telegram() {
  const [cfg, setCfg] = useState<{ chat_id: string | null; topic_id: number | null; token_set: boolean } | null>(null);
  const [token, setToken] = useState('');
  const [chat, setChat] = useState('');
  const [topic, setTopic] = useState('');
  const [msg, setMsg] = useState<{ kind: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<NonNullable<typeof cfg>>('/api/settings/notifications').then((c) => {
    setCfg(c);
    setChat(c.chat_id ?? '');
    setTopic(c.topic_id ? String(c.topic_id) : '');
  }, (e: Error) => setMsg({ kind: 'err', text: e.message }));
  useEffect(() => void load(), []);

  const save = async () => {
    const bad = telegramFormError(token, chat.trim(), topic);
    if (bad) return setMsg({ kind: 'err', text: bad });
    setBusy(true);
    setMsg(null);
    try {
      await api('/api/settings/telegram', 'PUT', { ...(token ? { token } : {}), chat_id: chat.trim(), topic_id: numOrUndef(topic) ?? null });
      setMsg({ kind: 'ok', text: t.telegramOk });
    } catch (e) {
      const code = e instanceof ApiError ? e.body.error : undefined;
      // ошибка схемы Fastify приходит английским текстом: показываем свой
      const schema = e instanceof ApiError && e.body.code === 'FST_ERR_VALIDATION';
      setMsg({ kind: typeof code === 'string' && SAVED_WITH_WARNING.includes(code) ? 'warn' : 'err', text: schema ? t.telegramRejected : (e as Error).message });
    } finally {
      setToken(''); // открытый токен не остаётся в состоянии
      setBusy(false);
      void load();
    }
  };
  const colors = { ok: '#1b5e20', warn: '#8a6d00', err: '#b00020' } as const;
  return (
    <>
      <h3>{t.telegram}</h3>
      <p>{t.telegramHint}</p>
      <div><label>{t.token} <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} size={40} /></label> <em>{cfg?.token_set ? t.tokenSet : t.tokenNone}</em></div>
      <div><label>{t.chatId} <input value={chat} onChange={(e) => setChat(e.target.value)} /></label>{' '}
        <label>{t.topicId} <input type="number" min={1} value={topic} onChange={(e) => setTopic(e.target.value)} style={{ width: 90 }} /></label></div>
      <button disabled={busy || !chat.trim()} onClick={() => void save()}>{busy ? t.sending : t.saveTest}</button>
      {msg && <p role={msg.kind === 'ok' ? 'status' : 'alert'} style={{ color: colors[msg.kind] }}>{msg.text}</p>}
    </>
  );
}

export function Settings() {
  const d = useDraft();
  const top = d.topology;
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
      <h3>{t.monitoring}</h3>
      <p>{t.monitoringHint}</p>
      <IssueList issues={d.issues} />
      <div>{t.points}: {candidates.length === 0 && <em>{t.pointsEmpty}</em>}
        {isDefault && candidates.length > 0 && <p><em>{t.pointsDefault}</em></p>}
        {candidates.map((id) => (
          <label key={id} style={{ marginRight: 12 }}>
            <input type="checkbox" checked={chosen.includes(id)} onChange={(e) => edit(patchMonitoring(top, { points: e.target.checked ? [...chosen, id] : chosen.filter((x) => x !== id) }))} /> {id}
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
      <div>
        <label>{t.deadman} <input value={top.notifications?.deadman_url ?? ''} size={50} placeholder="https://" onChange={(e) => edit(setDeadman(top, e.target.value))} /></label>{' '}
        <button onClick={() => edit(setDeadman(top, ''))}>{t.deadmanClear}</button>
        <FieldIssues issues={d.issues} path="notifications" deep />
      </div>
      <p>
        <button onClick={() => void d.validate(top)}>{text.validate}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected)}>{t.saveDraft}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected).then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button>{' '}
        <Link href="/plan">{t.toPlan}</Link> {d.status}
      </p>
    </>
  );
}
