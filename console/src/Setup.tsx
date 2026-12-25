import { useEffect, useState, type FormEvent } from 'react';
import { useDraft } from './api.ts';
import { ExportSettings } from './Export.tsx';
import { FieldIssues } from './Issues.tsx';
import { Link } from './nav.tsx';
import { DeadmanField, KeyReveal, type ShownKey } from './Settings.tsx';
import { SetupRestore } from './SetupRestore.tsx';
import { text } from './text.ts';

interface State {
  steps: { addresses: boolean; admin: boolean; telegram: boolean; backupKey: boolean };
  backupKeyCreated: boolean;
  orbitDomain: string;
  komodoHost: string;
  adminAllow: string[];
  adminUsername: string | null;
}
type Json = Record<string, unknown>;

async function api(path: string, payload?: object): Promise<{ status: number; data: Json }> {
  const r = await fetch(path, payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : undefined).catch(() => null);
  if (!r) return { status: 0, data: { message: text.offline } };
  return { status: r.status, data: (await r.json().catch(() => ({}))) as Json };
}
const msg = (d: Json) => (typeof d.message === 'string' ? d.message : typeof d.error === 'string' ? d.error : 'Ошибка');

// Мастер первого запуска: адреса, администратор с 2FA, Telegram.
export function Setup() {
  const [state, setState] = useState<State | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [allow, setAllow] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [qr, setQr] = useState<{ uri: string; png: string } | null>(null);
  const [totp, setTotp] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const [tg, setTg] = useState({ token: '', chat_id: '', topic_id: '' });
  const [tgSent, setTgSent] = useState(false);
  const [backupKey, setBackupKey] = useState<ShownKey | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [relogin, setRelogin] = useState(false);
  const [rlCode, setRlCode] = useState('');
  const [rlTotp, setRlTotp] = useState(false);
  // первый экран: новая установка или восстановление из бэкапа (ТЗ 14.2); если шаги уже начаты, выбора нет
  const [mode, setMode] = useState<'new' | 'restore' | null>(null);

  async function load() {
    const { status, data } = await api('/api/setup/state');
    if (status === 410) return setFatal('Мастер уже завершён. Войдите обычным способом.');
    if (status === 0) return setMessage(msg(data)); // обрыв связи: введённое на экране не стираем
    if (status !== 200) return setFatal('Нет доступа к мастеру. Откройте адрес с кодом из вывода установщика.');
    const s = data as unknown as State;
    setState(s);
    setAllow((a) => a || s.adminAllow.join(', '));
  }
  useEffect(() => {
    // код в #fragment: не уходит на сервер и не попадает в access.log nginx
    const code = new URLSearchParams(location.hash.slice(1)).get('code');
    if (code) history.replaceState(null, '', '/setup'); // код не остаётся в адресной строке и истории
    void (async () => {
      if (code) {
        const r = await api('/api/setup/start', { code });
        if (r.status !== 200) return setFatal(msg(r.data));
      }
      await load();
    })();
  }, []);

  // Общий вызов: сообщение об ошибке или результат
  async function run(path: string, payload: object, onOk: (d: Json) => void | Promise<void>) {
    setMessage(null);
    const { status, data } = await api(path, payload);
    if (status === 200) return onOk(data);
    if (['admin_session_lost', 'outcome_unknown', 'bootstrap_missing'].includes(data.error as string)) setRelogin(true);
    if (typeof data.png === 'string') { setQr(data as { uri: string; png: string }); setTotp(''); } // неверный код: прежний QR сброшен
    if (data.error === 'key_mismatch') setBackupKey(null); // ключ создали заново в другой вкладке: этот уже не подтвердить
    if (data.error === 'no_admin_step') setQr(null); // подключение истекло: снова имя и пароль
    setMessage(msg(data));
  }

  if (fatal) return <p role="alert">{fatal}</p>;
  if (!state) return message ? <p role="alert">{message}</p> : <p>{text.loading}</p>;
  const { steps } = state;
  const started = steps.addresses || steps.admin || steps.telegram || steps.backupKey;
  if (!started && mode === null) {
    return (
      <main>
        <h1>Первый запуск Orbit</h1>
        <p><button onClick={() => setMode('new')}>Новая установка</button></p>
        <p><button onClick={() => setMode('restore')}>Восстановить из бэкапа</button></p>
        <p><small>Восстановление: копия контроллера и приватный ключ age. Текущая установка будет заменена.</small></p>
      </main>
    );
  }
  if (!started && mode === 'restore') return <SetupRestore onBack={() => setMode(null)} />;
  const submit = (f: () => Promise<void>) => (e: FormEvent) => { e.preventDefault(); void f(); };

  return (
    <main>
      <h1>Первый запуск Orbit</h1>
      {message && <p role="alert">{message}</p>}

      <section>
        <h2>1. Домены и адреса администратора {steps.addresses && '(готово)'}</h2>
        <p>Домен Orbit: <b>{state.orbitDomain}</b>, домен Komodo: <b>{state.komodoHost}</b>. Сверьте с нужными.</p>
        <form onSubmit={submit(() => run('/api/setup/addresses', { allow: allow.split(/[,\s]+/).filter(Boolean) }, load))}>
          <p><input value={allow} onChange={(e) => setAllow(e.target.value)} size={50} placeholder="IP или CIDR через запятую" /></p>
          <p><small>Адреса войдут в черновик топологии и начнут действовать в nginx после применения первого плана; до него действует значение, заданное при установке.</small></p>
          <button type="submit">Сохранить адреса</button>
        </form>
      </section>

      {steps.addresses && (
        <section>
          <h2>2. Администратор с 2FA {steps.admin && '(готово)'}</h2>
          {steps.admin && !codes && <p>Администратор: {state.adminUsername}</p>}
          {!steps.admin && !qr && (
            <form onSubmit={submit(() => run('/api/setup/admin', { username, password }, (d) => setQr(d as { uri: string; png: string })))}>
              <p><input placeholder="Имя" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} /></p>
              <p><input type="password" placeholder="Пароль (не короче 12 символов)" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></p>
              <button type="submit">Создать администратора</button>
            </form>
          )}
          {!steps.admin && qr && (
            <form onSubmit={submit(() => run('/api/setup/admin/totp', { code: totp }, (d) => { setCodes(d.recoveryCodes as string[]); setQr(null); return load(); }))}>
              <p>Отсканируйте QR в приложении-аутентификаторе и введите код.</p>
              <img alt="QR TOTP" src={`data:image/png;base64,${qr.png}`} />
              <p><small>{qr.uri}</small></p>
              <p><input placeholder="Код из приложения" inputMode="numeric" autoComplete="one-time-code" value={totp} onChange={(e) => setTotp(e.target.value)} /></p>
              <button type="submit">Подтвердить</button>
            </form>
          )}
          {codes && (
            <div>
              <p>Коды восстановления. Они показываются один раз, сохраните их.</p>
              <pre>{codes.join('\n')}</pre>
              <label><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> Я сохранил коды</label>
              <p><button disabled={!saved} onClick={() => setCodes(null)}>Продолжить</button></p>
            </div>
          )}
        </section>
      )}

      {steps.admin && !codes && (
        <section>
          <h2>3. Telegram {steps.telegram && '(готово)'}</h2>
          {!steps.telegram && (
            <>
              <form onSubmit={submit(() => run('/api/setup/telegram/test', { token: tg.token, chat_id: tg.chat_id, ...(tg.topic_id ? { topic_id: Number(tg.topic_id) } : {}), lang: 'ru' }, () => setTgSent(true)))}>
                <p><input type="password" placeholder="Токен бота" autoComplete="off" value={tg.token} onChange={(e) => setTg({ ...tg, token: e.target.value })} /></p>
                <p><input placeholder="chat_id" value={tg.chat_id} onChange={(e) => setTg({ ...tg, chat_id: e.target.value })} /></p>
                <p><input placeholder="topic_id (необязательно)" value={tg.topic_id} onChange={(e) => setTg({ ...tg, topic_id: e.target.value })} /></p>
                <button type="submit">Отправить тестовое сообщение</button>
              </form>
              {tgSent && <p><button onClick={() => void run('/api/setup/telegram/confirm', {}, load)}>Сообщение пришло</button></p>}
              <p><button onClick={() => { if (window.confirm(text.setup.skipTelegramConfirm)) void run('/api/setup/telegram/skip', {}, load); }}>{text.setup.skipTelegram}</button> <small>{text.setup.skipTelegramHint}</small></p>
            </>
          )}
        </section>
      )}

      {steps.telegram && !codes && (
        <section>
          <h2>4. {text.backupKey.title} {steps.backupKey && '(готово)'}</h2>
          {!steps.backupKey && !backupKey && (
            <>
              <p>{text.backupKey.warning}</p>
              <button disabled={keyBusy} onClick={() => { setKeyBusy(true); void run('/api/setup/backup-key', {}, (d) => { setBackupKey(d as unknown as ShownKey); return load(); }).finally(() => setKeyBusy(false)); }}>
                {state.backupKeyCreated ? text.backupKey.regenerate : text.backupKey.create}
              </button>
            </>
          )}
          {!steps.backupKey && backupKey && <KeyReveal {...backupKey} onDone={() => run('/api/setup/backup-key/confirm', { publicKey: backupKey.publicKey }, () => { setBackupKey(null); return load(); })} />}
        </section>
      )}

      {relogin && (
        <section>
                <form onSubmit={submit(() => run('/api/setup/relogin', { username: state.adminUsername ?? '', password, code: rlCode }, (d) => { if (d.totp) setRlTotp(true); else { setRelogin(false); setMessage('Вход выполнен.'); if (!steps.admin && !rlTotp) return load(); if (!steps.admin) return run('/api/setup/admin/totp', { code: '-' }, (r) => { const c = r.recoveryCodes as string[]; setCodes(c.length ? c : null); return load(); }); setMessage('Вход выполнен, повторите последнее действие.'); return load(); } }))}>
                  <p>Сессия администратора потеряна. Введите пароль{rlTotp && ' и код TOTP'} ещё раз.</p>
                  <p><input type="password" placeholder="Пароль" value={password} onChange={(e) => setPassword(e.target.value)} /></p>
                  {rlTotp && <p><input placeholder="Код TOTP" value={rlCode} onChange={(e) => setRlCode(e.target.value)} /></p>}
                  <button type="submit">Войти</button>
                </form>
        </section>
      )}

      {steps.addresses && steps.admin && steps.telegram && steps.backupKey && (
        <>
          <p>{text.setup.afterLogin}</p>
          <p><button onClick={() => void run('/api/setup/complete', {}, () => { location.href = '/welcome'; })}>Завершить</button></p>
        </>
      )}
    </main>
  );
}

/**
 * Последние шаги мастера (/welcome). Они идут после входа: экспорт и черновик требуют сессию администратора,
 * а сессия мастера её не даёт.
 */
export function Welcome() {
  const d = useDraft();
  const t = text.setup;
  const top = d.topology;
  return (
    <>
      <h2>{t.welcome}</h2>
      <p>{t.welcomeIntro}</p>
      {/* экспорт раньше импорта: импорту из Git нужны адрес и ключи */}
      <ExportSettings />
      <h3>{t.importStep}</h3>
      <p>{t.importHint} <Link href="/import">{t.importOpen}</Link></p>
      <h3>{t.deadmanStep}</h3>
      <p>{t.deadmanHint}</p>
      {d.error && <p role="alert">{d.error}</p>}
      {!top && !d.error && <p role="status">{text.loading}</p>}
      {top && (
        <>
          <DeadmanField topology={top} onChange={d.setTopology} />
          <FieldIssues issues={d.issues} path="notifications" deep />
          <p><button onClick={() => void d.save(top, text.saved, text.saveRejected)}>{text.save}</button> <span role="status">{d.status}</span> <Link href="/plan">{text.topology.toPlan}</Link></p>
        </>
      )}
      <p><Link href="/">{t.finish}</Link></p>
    </>
  );
}
