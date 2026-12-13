import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Journal } from './Journal.tsx';
import { Servers } from './Servers.tsx';
import { Setup } from './Setup.tsx';
import { Login } from './Login.tsx';

// Пустая оболочка: заголовок и навигация-заглушка.
function App() {
  // undefined = проверяем сессию, null = не вошли
  const [user, setUser] = useState<string | null | undefined>(undefined);
  const check = () =>
    fetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { username: string } | null) => setUser(d?.username ?? null), () => setUser(null));
  useEffect(() => void check(), []);
  const logout = () => fetch('/api/auth/logout', { method: 'POST' }).then(() => setUser(null));

  if (user === undefined) return <p>Загрузка…</p>;
  if (user === null) return <Login onDone={() => void check()} />;
  return (
    <>
      <header>
        <h1>Orbit</h1>
        <nav>
          <a href="/servers">Серверы</a> <a href="/journal">Журнал</a>
        </nav>
        <span>{user} <button onClick={() => void logout()}>Выйти</button></span>
      </header>
      <main>{location.pathname === '/journal' && <Journal />}
        {location.pathname === '/servers' && <Servers />}</main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {location.pathname === '/setup' ? <Setup /> : <App />}
  </StrictMode>,
);
