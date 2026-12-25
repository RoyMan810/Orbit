import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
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
import { hasUnsaved, Link, mayLeave, setDirty, usePath } from './nav.tsx';
import { SESSION_ENDED } from './api.ts';

// Пустая оболочка: заголовок и навигация-заглушка.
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
  const logout = () => {
    if (!mayLeave()) return;
    void fetch('/api/auth/logout', { method: 'POST' }).then(() => { setDirty(false); setUser(null); });
  };

  if (user === undefined) return <p>Загрузка…</p>;
  if (!user) return <Login expired={user === false} onDone={() => void check()} />;
  return (
    <>
      <header>
        <h1>Orbit</h1>
        <nav>
          {([['/', text.nav.overview], ['/incidents', text.nav.incidents], ['/servers', text.nav.servers], ['/topology', text.nav.topology], ['/cascades', text.nav.cascades], ['/firewall', text.nav.firewall], ['/modules', text.nav.modules], ['/plan', text.nav.plan], ['/backups', text.nav.backups], ['/updates', text.nav.updates], ['/settings', text.nav.settings], ['/journal', text.nav.journal]] as const).map(([href, label]) => (
            <Link key={href} href={href} style={{ marginRight: 12, fontWeight: path === href ? 'bold' : 'normal' }}>{label}</Link>
          ))}
        </nav>
        <span>{user} <button onClick={logout}>Выйти</button></span>
      </header>
      <main><RestoreNotice />{path === '/' && <Overview />}
        {/^\/incidents(\/\d+)?$/.test(path) && <Incidents key={path} />}
        {path === '/cascades' && <Cascades />}
        {path === '/settings' && <Settings />}
        {path === '/import' && <Import />}
        {path === '/welcome' && <Welcome />}
        {path === '/journal' && <Journal />}
        {path.startsWith('/rollback/') && <Rollback key={path} id={path.slice('/rollback/'.length)} />}
        {path === '/servers' && <Servers />}
        {path === '/adopt' && <Adopt />}
        {path === '/topology' && <Topology />}
        {path === '/modules' && <Modules />}
        {path === '/firewall' && <Firewall />}
        {path === '/plan' && <Plan />}
        {path === '/backups' && <Backups />}
        {path === '/updates' && <Updates />}</main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {location.pathname === '/setup' ? <Setup /> : <App />}
  </StrictMode>,
);
