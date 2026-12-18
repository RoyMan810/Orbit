import { useEffect, useState } from 'react';
import { api } from './api.ts';

interface Last { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: { step: string; ok: boolean; error?: string }[]; hasKeys: boolean; warnings?: string[] }

// Итог восстановления контроллера из бэкапа (ТЗ 14.2): показывается после входа, пока администратор его не закроет.
// Без ключей Komodo серверы подключаются заново: команда выпускается тем же маршрутом, что на экране «Серверы» (A2).
export function RestoreNotice() {
  const [data, setData] = useState<{ last: Last | null; reconnect: string[] } | null>(null);
  const [commands, setCommands] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void api<{ last: Last | null; reconnect: string[] }>('/api/restore/last').then(setData, () => undefined); }, []);
  if (!data?.last) return null;
  const { last, reconnect } = data;

  const command = async (name: string) => {
    setError(null);
    try {
      const d = await api<{ command: string }>('/api/servers', 'POST', { name });
      setCommands((c) => ({ ...c, [name]: d.command }));
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <section role={last.state === 'ok' ? 'status' : 'alert'}>
      <h2>Восстановление контроллера из бэкапа: {last.state === 'ok' ? 'выполнено' : last.state === 'unknown' ? 'исход неизвестен' : 'не удалось'}</h2>
      <p>{last.at}. Шагов выполнено: {last.steps.filter((s) => s.ok).length}.{last.error ? ` Ошибка: ${last.error}` : ''}</p>
      {last.steps.filter((s) => !s.ok).map((s) => <p key={s.step}>Шаг «{s.step}» не выполнен: {s.error ?? 'ошибка'}</p>)}
      {last.warnings?.map((w) => <p key={w}>Предупреждение: {w}</p>)}
      {last.state === 'ok' && !last.hasKeys && reconnect.length > 0 && (
        <>
          <p>В копии не было ключей Komodo: подключите серверы заново. Выполните команду на сервере от root.</p>
          <ul>
            {reconnect.map((n) => (
              <li key={n}>{n}: <button onClick={() => void command(n)}>Показать команду подключения</button>{commands[n] && <pre>{commands[n]}</pre>}</li>
            ))}
          </ul>
        </>
      )}
      {last.state === 'ok' && last.hasKeys && <p>Серверы переподключаются сами (до двух минут). UFW хоста в копию не входит: проверьте план на экране «План».</p>}
      <p><button onClick={() => void api('/api/restore/last', 'DELETE').then(() => setData(null), (e: Error) => setError(e.message))}>Скрыть</button></p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
