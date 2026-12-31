import '@fontsource-variable/golos-text';
import '@fontsource-variable/sofia-sans-semi-condensed';
import '@fontsource/pt-mono';
import '@mantine/core/styles.css';
import './ui/tokens.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import { Journal } from './Journal.tsx';
import { Rollback } from './Candidate.tsx';
import { Servers } from './Servers.tsx';
import { nameAt } from './server/state.ts';
import { DraftProvider } from './draft.tsx';
import { PlanDialog } from './PlanDialog.tsx';
import { Monitoring } from './Monitoring.tsx';
import { Cascades } from './Cascades.tsx';
import { Settings } from './Settings.tsx';
import { Backups } from './Backups.tsx';
import { Updates } from './Updates.tsx';
import { Overview } from './Overview.tsx';
import { text } from './text.ts';
import { RestoreNotice } from './RestoreNotice.tsx';
import { Setup } from './Setup.tsx';
import { Import } from './Import.tsx';
import { Login } from './Login.tsx';
import { hasUnsaved, LinkButton, mayLeave, usePath } from './nav.tsx';
import { api, ApiError, SESSION_ENDED } from './api.ts';
import { DialogHost } from './ui/dialog.tsx';
import { Outside, Shell } from './ui/Shell.tsx';
import { cssVariables, theme } from './ui/theme.ts';
import { Empty, Loading, LoadError, Notice, Page } from './ui/ui.tsx';

function screenAt(path: string) {
  // ссылка из Telegram: /incidents/<номер>
  const incident = /^\/incidents\/(\d+)$/.exec(path)?.[1];
  if (incident || path === '/monitoring') return <Monitoring key={path} incident={incident ? Number(incident) : undefined} />;
  if (path.startsWith('/rollback/')) return <Rollback key={path} id={path.slice('/rollback/'.length)} />;
  if (path === '/servers' || path.startsWith('/servers/')) return <Servers name={nameAt(path)} />;
  if (path === '/cascades' || path.startsWith('/cascades/')) return <Cascades name={nameAt(path)} />;
  switch (path) {
    case '/': return <Overview />;
    case '/settings': return <Settings />;
    case '/import': return <Import />;
    case '/journal': return <Journal />;
    case '/backups': return <Backups />;
    case '/updates': return <Updates />;
    default: return <Page title={text.shell.notFound}><Empty action={<LinkButton href="/">{text.shell.toOverview}</LinkButton>}>{text.shell.notFoundHint}</Empty></Page>;
  }
}

function App() {
  // undefined = проверяем сессию, null = не вошли, false = сессия кончилась посреди работы
  const { screen: path, plan, removeServer, restore } = usePath();
  const [user, setUser] = useState<string | null | false | undefined>(undefined);
  const end = () => { if (!hasUnsaved()) setUser((u) => (u || u === false ? false : null)); };
  const [checkError, setCheckError] = useState<string | null>(null);
  const check = () => {
    setCheckError(null);
    return api<{ username: string }>('/api/auth/me').then((d) => setUser(d.username), (e: Error) => {
      if (e instanceof ApiError && e.status === 401) return setUser(null);
      // Komodo или связь недоступны: сессия может быть жива, форма входа тут врала бы
      setUser(undefined);
      setCheckError(e.message);
    });
  };
  useEffect(() => void check(), []);
  // несохранённое на экране не теряем: там останется ошибка, войти можно в другой вкладке
  useEffect(() => {
    addEventListener(SESSION_ENDED, end);
    return () => removeEventListener(SESSION_ENDED, end);
  }, []);
  // не каждый переход сразу что-то запрашивает: при переходе сессия проверяется отдельно; обрыв связи из системы не выкидывает
  useEffect(() => {
    void fetch('/api/auth/me').then(async (r) => {
      if (r.status === 401) return end();
      // в другой вкладке вошёл другой пользователь: черновик прежнего в памяти не остаётся (key у DraftProvider)
      if (r.ok) { const { username } = (await r.json()) as { username: string }; setUser((u) => (u ? username : u)); }
    }).catch(() => undefined);
  }, [path]);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const logout = async () => {
    if (!(await mayLeave(true))) return;
    setLogoutError(null);
    try {
      await api('/api/auth/logout', 'POST');
      setUser(null);
    } catch (e) {
      // сессия на сервере жива: показать «вышли» нельзя
      setLogoutError((e as Error).message);
    }
  };

  if (user === undefined) return <Outside>{checkError ? <LoadError onRetry={() => void check()}>{checkError}</LoadError> : <Loading />}</Outside>;
  if (!user) return <Login expired={user === false} onDone={() => void check()} />;
  return (
    <DraftProvider key={user}>
      <Shell path={path} planOpen={plan} user={user} onLogout={() => void logout()}>{logoutError && <Notice kind="fail">{text.shell.logoutFailed(logoutError)}</Notice>}<RestoreNotice />{screenAt(path)}</Shell>
      <PlanDialog open={plan} removeServer={removeServer} restore={restore} />
    </DraftProvider>
  );
}

/** Прежние адреса из закладок: этих экранов больше нет, их настройки на странице сервера, в «Мониторинге» и в «Настройках». */
const MOVED: Record<string, string> = { '/topology': '/servers', '/modules': '/servers', '/firewall': '/servers', '/adopt': '/servers', '/welcome': '/', '/incidents': '/monitoring', '/settings#monitoring': '/monitoring#checks', '/settings#ports': '/monitoring#ports', '/settings#deadman': '/monitoring#deadman' };
const from = location.pathname + (location.pathname === '/settings' ? location.hash : '');
if (Object.hasOwn(MOVED, from)) history.replaceState(null, '', MOVED[from]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MantineProvider theme={theme} cssVariablesResolver={cssVariables} defaultColorScheme="auto">
      {location.pathname === '/setup' ? <Setup /> : <App />}
      <DialogHost />
    </MantineProvider>
  </StrictMode>,
);
