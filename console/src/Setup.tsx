import { useEffect, useState, type FormEvent } from 'react';
import { Button, Checkbox, PasswordInput, TextInput, Title } from '@mantine/core';
import { useSharedDraft } from './draft.tsx';
import { ExportSettings } from './Export.tsx';
import { FieldIssues } from './Issues.tsx';
import { LinkButton, useDirty, useUnloadWarning } from './nav.tsx';
import { DeadmanField, DraftZone, KeyReveal, type ShownKey } from './Settings.tsx';
import { SetupRestore, Step } from './SetupRestore.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Outside } from './ui/Shell.tsx';
import { CopyBlock, Facts, Hint, Ic, Loading, LoadError, Notice, Page, Row, Section, Stack, Status } from './ui/ui.tsx';
import c from './Setup.module.css';

const t = text.setup;

interface State {
  steps: { admin: boolean; telegram: boolean; backupKey: boolean };
  backupKeyCreated: boolean;
  orbitDomain: string;
  komodoHost: string;
  adminUsername: string | null;
  telegram: { chat_id: string | null };
}
type Json = Record<string, unknown>;

async function api(path: string, payload?: object): Promise<{ status: number; data: Json }> {
  const r = await fetch(path, payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : undefined).catch(() => null);
  if (!r) return { status: 0, data: { message: text.offline } };
  return { status: r.status, data: (await r.json().catch(() => ({}))) as Json };
}
const msg = (d: Json) => (d.error === 'too_many_attempts' ? text.login.tooMany(String(d.retryAfter)) : typeof d.message === 'string' ? d.message : typeof d.error === 'string' ? d.error : t.error);

// Мастер первого запуска: администратор с 2FA, Telegram, ключ бэкапов.
export function Setup() {
  const [state, setState] = useState<State | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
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
  // первый экран: новая установка или восстановление из бэкапа; если шаги уже начаты, выбора нет
  const [mode, setMode] = useState<'new' | 'restore' | null>(null);
  // восстановление уже шло, когда страницу открыли (F5): сразу показывается его ход
  const [restoring, setRestoring] = useState(false);
  // коды восстановления сервер отдаёт один раз
  useDirty('codes', codes !== null);
  useUnloadWarning();

  async function load() {
    const { status, data } = await api('/api/setup/state');
    if (status === 410) return setFatal(t.finished);
    if (status === 0) return setMessage(msg(data)); // обрыв связи: введённое на экране не стираем
    if (status !== 200) return setFatal(t.noAccess);
    const s = data as unknown as State;
    if (!s.steps.admin && !s.steps.telegram && !s.steps.backupKey && ((await api('/api/setup/restore/status')).data.result as Json | undefined)?.state === 'running') {
      setMode('restore');
      setRestoring(true);
    }
    setState(s);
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

  if (fatal) return <Outside wide><Page title={t.title}><Notice kind={fatal === t.finished ? 'info' : 'fail'} action={fatal === t.finished && <Button component="a" href="/">{t.toLogin}</Button>}>{fatal}</Notice></Page></Outside>;
  if (!state) return <Outside wide><Page title={t.title}>{message ? <LoadError onRetry={() => { setMessage(null); void load(); }}>{message}</LoadError> : <Loading />}</Page></Outside>;
  const { steps } = state;
  const started = steps.admin || steps.telegram || steps.backupKey;
  if (!started && mode === null) {
    return (
      <Outside wide>
        <Page title={t.title} intro={t.choose}>
          <section className={c.choice}>
            <div><Title order={2}>{t.modeNew}</Title><Hint>{t.modeNewHint}</Hint></div>
            <Button variant="filled" onClick={() => setMode('new')}>{t.modeNewOpen}</Button>
          </section>
          <section className={c.choice}>
            <div><Title order={2}>{t.modeRestore}</Title><Hint>{t.modeRestoreHint}</Hint><div><Status kind="danger">{t.modeRestoreDanger}</Status></div></div>
            <Button onClick={() => setMode('restore')}>{t.modeRestore}</Button>
          </section>
        </Page>
      </Outside>
    );
  }
  if (!started && mode === 'restore') return <Outside wide><SetupRestore running={restoring} onBack={() => { setRestoring(false); setMode(null); }} /></Outside>;
  const submit = (f: () => void | Promise<void>) => (e: FormEvent) => { e.preventDefault(); void f(); };
  const relog = () => run('/api/setup/relogin', { username: state.adminUsername ?? '', password, code: rlCode }, (d) => {
    if (d.totp) return setRlTotp(true);
    setRelogin(false);
    setMessage(t.loggedIn);
    if (!steps.admin && !rlTotp) return load();
    if (!steps.admin) return run('/api/setup/admin/totp', { code: '-' }, (r) => { const list = r.recoveryCodes as string[]; setCodes(list.length ? list : null); return load(); });
    setMessage(t.loggedInRepeat);
    return load();
  });
  const skip = async () => { if (await ask(t.skipTelegramAsk)) void run('/api/setup/telegram/skip', {}, load); };
  const stepOf = (done: boolean, open: boolean) => (done ? 'done' : open ? 'now' : 'next');
  const adminDone = steps.admin && !codes;
  const all = steps.admin && steps.telegram && steps.backupKey;

  return (
    <Outside wide>
      <Page title={t.title}>
        {message && <Notice kind={message === t.loggedIn || message === t.loggedInRepeat ? 'ok' : 'fail'}>{message}</Notice>}
        {relogin && (
          <form className={c.relogin} onSubmit={submit(relog)}>
            <Title order={2}>{t.relogin}</Title>
            <Stack>
              <Hint>{rlTotp ? t.reloginBoth : t.reloginPassword}</Hint>
              <PasswordInput label={t.password} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              {rlTotp && <TextInput label={t.totp} inputMode="numeric" autoComplete="one-time-code" value={rlCode} onChange={(e) => setRlCode(e.target.value)} />}
              <Button type="submit" variant="filled">{t.login}</Button>
            </Stack>
          </form>
        )}
        <Hint>{t.domains}</Hint>
        <Facts items={[[t.orbitDomain, <strong key="orbit">{state.orbitDomain}</strong>], ...(state.komodoHost === state.orbitDomain ? [] : [[t.komodoHost, <strong key="komodo">{state.komodoHost}</strong>] as [string, React.ReactNode]])]} />

        <ol className={c.steps}>
          <Step n={1} title={t.adminStep} state={stepOf(adminDone, true)}>
            {adminDone && <p>{t.admin}: {state.adminUsername}</p>}
            {!steps.admin && !qr && (
              <form onSubmit={submit(() => run('/api/setup/admin', { username, password }, (d) => setQr(d as { uri: string; png: string })))}>
                <Stack>
                  <TextInput label={t.name} autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />
                  <PasswordInput label={t.password} description={t.passwordHint} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
                  <Button type="submit" variant="filled">{t.createAdmin}</Button>
                </Stack>
              </form>
            )}
            {!steps.admin && qr && (
              <form className={c.gap} onSubmit={submit(() => run('/api/setup/admin/totp', { code: totp }, (d) => { setCodes(d.recoveryCodes as string[]); setQr(null); return load(); }))}>
                <p>{t.scan}</p>
                <img className={c.qr} alt={t.qrAlt} src={`data:image/png;base64,${qr.png}`} />
                <Hint>{t.uri}</Hint>
                <CopyBlock key={qr.uri} value={qr.uri} />
                <Stack>
                  <TextInput label={t.code} inputMode="numeric" autoComplete="one-time-code" value={totp} onChange={(e) => setTotp(e.target.value)} />
                  <Button type="submit" variant="filled">{t.confirmCode}</Button>
                </Stack>
              </form>
            )}
            {codes && (
              <div className={c.gap}>
                <Notice kind="warn">{t.codes}</Notice>
                <CopyBlock value={codes.join('\n')} />
                <Stack>
                  <Checkbox label={t.codesSaved} checked={saved} onChange={(e) => setSaved(e.target.checked)} />
                  <Button variant="filled" disabled={!saved} onClick={() => setCodes(null)}>{t.proceed}</Button>
                </Stack>
              </div>
            )}
          </Step>

          <Step n={2} title={t.telegramStep} state={stepOf(steps.telegram, adminDone)} note={steps.telegram && !state.telegram.chat_id ? <Status kind="skipped">{t.skipped}</Status> : undefined}>
            {adminDone && !steps.telegram && (
              <>
                <form onSubmit={submit(() => run('/api/setup/telegram/test', { token: tg.token, chat_id: tg.chat_id, ...(tg.topic_id ? { topic_id: Number(tg.topic_id) } : {}), lang: 'ru' }, () => setTgSent(true)))}>
                  <Stack>
                    <PasswordInput label={t.token} autoComplete="off" value={tg.token} onChange={(e) => setTg({ ...tg, token: e.target.value })} />
                    <TextInput label={t.chatId} value={tg.chat_id} onChange={(e) => setTg({ ...tg, chat_id: e.target.value })} />
                    <TextInput label={t.topicId} inputMode="numeric" value={tg.topic_id} onChange={(e) => setTg({ ...tg, topic_id: e.target.value })} />
                    <Button type="submit" variant={tgSent ? 'default' : 'filled'}>{t.sendTest}</Button>
                  </Stack>
                </form>
                {tgSent && <Notice kind="info" title={t.sentTitle} action={<Button variant="filled" onClick={() => void run('/api/setup/telegram/confirm', {}, load)}>{t.arrived}</Button>}>{t.sentHint}</Notice>}
                <div className={c.alt}><Row><Button variant="subtle" onClick={() => void skip()}>{t.skipTelegram}</Button><Hint>{t.skipTelegramHint}</Hint></Row></div>
              </>
            )}
          </Step>

          <Step n={3} title={text.backupKey.title} state={stepOf(steps.backupKey, steps.telegram && !codes)}>
            {steps.telegram && !codes && !steps.backupKey && (backupKey
              ? <KeyReveal {...backupKey} onDone={() => run('/api/setup/backup-key/confirm', { publicKey: backupKey.publicKey }, () => { setBackupKey(null); return load(); })} />
              : (
                <Stack>
                  <p>{text.backupKey.warning}</p>
                  {state.backupKeyCreated && <Notice kind="warn">{text.backupKey.notShown}</Notice>}
                  <Button variant="filled" disabled={keyBusy} onClick={() => { setKeyBusy(true); void run('/api/setup/backup-key', {}, (d) => { setBackupKey(d as unknown as ShownKey); return load(); }).finally(() => setKeyBusy(false)); }}>
                    {state.backupKeyCreated ? text.backupKey.regenerate : text.backupKey.create}
                  </Button>
                </Stack>
              ))}
          </Step>

          <Step n={4} title={t.finishStep} state={stepOf(false, all)}>
            {all && (
              <Stack>
                <p>{t.afterLogin}</p>
                <Button variant="filled" onClick={() => void run('/api/setup/complete', {}, () => { location.href = '/welcome'; })}>{t.complete}</Button>
              </Stack>
            )}
          </Step>
        </ol>
      </Page>
    </Outside>
  );
}

/**
 * Последние шаги мастера (/welcome). Они идут после входа: экспорт и черновик требуют сессию администратора,
 * а сессия мастера её не даёт.
 */
export function Welcome() {
  const d = useSharedDraft();
  return (
    <Page title={t.welcome} intro={t.welcomeIntro} actions={<LinkButton href="/" leftSection={<Ic name="overview" />}>{t.finish}</LinkButton>}>
      {/* экспорт раньше импорта: импорту из Git нужны адрес и ключи */}
      <ExportSettings />
      <Section title={t.importStep} hint={t.importHint}><LinkButton href="/import" leftSection={<Ic name="upload" />}>{t.importOpen}</LinkButton></Section>
      <DraftZone d={d}>
        {(top) => (
          <Section title={t.deadmanStep} hint={t.deadmanHint}>
            <DeadmanField topology={top} onChange={d.setTopology} />
            <FieldIssues issues={d.issues} path="notifications" deep />
          </Section>
        )}
      </DraftZone>
    </Page>
  );
}
