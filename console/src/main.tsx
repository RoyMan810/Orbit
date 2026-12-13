import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Journal } from './Journal.tsx';

// Пустая оболочка: заголовок и навигация-заглушка.
function App() {
  return (
    <>
      <header>
        <h1>Orbit</h1>
        <nav>
          <a href="/servers">Серверы</a> <a href="/journal">Журнал</a>
        </nav>
      </header>
      <main>{location.pathname === '/journal' && <Journal />}</main>
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
