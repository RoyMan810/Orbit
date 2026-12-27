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
import { Adopt } from './Adopt.tsx';
import { Topology } from './Topology.tsx';
import { Modules } from './Modules.tsx';
import { Plan } from './Plan.tsx';
import { Firewall } from './Firewall.tsx';
import { Incidents } from './Incidents.tsx';
import { Cascades } from './Cascades.tsx';
import { Settings } from './Settings.tsx';
import { Backups } from './Backups.tsx';
import { Updates } from './Updates.tsx';
import { Overview } from './Overview.tsx';
import { text } from './text.ts';
import { RestoreNotice } from './RestoreNotice.tsx';
import { Setup, Welcome } from './Setup.tsx';
import { Import } from './Import.tsx';
import { Login } from './Login.tsx';
import { hasUnsaved, LinkButton, mayLeave, setDirty, usePath } from './nav.tsx';
import { SESSION_ENDED } from './api.ts';
import { DialogHost } from './ui/dialog.tsx';
import { Outside, Shell } from './ui/Shell.tsx';
import { cssVariables, theme } from './ui/theme.ts';
import { Empty, Loading, Page } from './ui/ui.tsx';

function screen(path: string) {
  if (/^\/incidents(\/\d+)?$/.test(path)) return <Incidents key={path} />;
  if (path.startsWith('/rollback/')) return <Rollback key={path} id={path.slice('/rollback/'.length)} />;
  switch (path) {
    case '/': return <Overview />;
    case '/cascades': return <Cascades />;
    case '/settings': return <Settings />;
    case '/import': return <Import />;
    case '/welcome': return <Welcome />;
    case '/journal': return <Journal />;
    case '/servers': return <Servers />;
    case '/adopt': return <Adopt />;
    case '/topology': return <Topology />;
    case '/modules': return <Modules />;
    case '/firewall': return <Firewall />;
    case '/plan': return <Plan />;
    case '/backups': return <Backups />;
    case '/updates': return <Updates />;
    default: return <Page title={text.shell.notFound}><Empty action={<LinkButton href="/">{text.shell.toOverview}</LinkButton>}>{text.shell.notFoundHint}</Empty></Page>;
  }
}

function App() {
  // undefined = проверяем сессию, null = не вошли, false = сессия кончилась посреди работы
  const path = usePath();
  const [user, setUser] = useState<string | null | false | undefined>(undefined);
  const end = () => { if (!hasUnsaved()) setUser((u) => (u || u === false ? false : null)); };
  const check = () =>
    fetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { username: string } | null) => setUser(d?.username ?? null), () => setUser(null));
  useEffect(() => void check(), []);
  // несохранённое на экране не теряем: там останется ошибка, войти можно в другой вкладке
  useEffect(() => {
    addEventListener(SESSION_ENDED, end);
    return () => removeEventListener(SESSION_ENDED, end);
  }, []);
  // не все экраны ходят через api(): при переходе сессия проверяется отдельно; обрыв связи из системы не выкидывает
  useEffect(() => {
    void fetch('/api/auth/me').then((r) => { if (r.status === 401) end(); }, () => undefined);
  }, [path]);
  const logout = async () => {
    if (!(await mayLeave())) return;
    void fetch('/api/auth/logout', { method: 'POST' }).then(() => { setDirty(false); setUser(null); });
  };

  if (user === undefined) return <Outside><Loading /></Outside>;
  if (!user) return <Login expired={user === false} onDone={() => void check()} />;
  return <Shell path={path} user={user} onLogout={() => void logout()}><RestoreNotice />{screen(path)}</Shell>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MantineProvider theme={theme} cssVariablesResolver={cssVariables} defaultColorScheme="auto">
      {location.pathname === '/setup' ? <Setup /> : <App />}
      <DialogHost />
    </MantineProvider>
  </StrictMode>,
);
