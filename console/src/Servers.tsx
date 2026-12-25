import { useCallback, useEffect, useState } from 'react';
import { AdoptedList } from './Adopt.tsx';

interface Server { id: string; name: string; status: 'online' | 'offline' | 'disabled' | 'unknown'; version: string | null; err: string | null }

const label = { online: 'в сети', offline: 'недоступен', disabled: 'выключен', unknown: 'неизвестно' } as const;

export function Servers() {
  const [servers, setServers] = useState<Server[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [added, setAdded] = useState<{ command: string; expiresAt: number } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      fetch('/api/servers')
        .then(async (r) => {
          if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { message?: string }).message ?? `HTTP ${r.status}`);
          setServers((await r.json()) as Server[]);
          setError(null);
        })
        .catch((e: Error) => setError(e.message)),
    [],
  );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [load]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const r = await fetch('/api/servers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    const d = (await r.json().catch(() => ({}))) as { command?: string; expiresAt?: number; message?: string };
    if (!r.ok || !d.command || !d.expiresAt) return setFormError(d.message ?? `Ошибка HTTP ${r.status}`);
    setAdded({ command: d.command, expiresAt: d.expiresAt });
    setName('');
  };

  const remove = async (s: Server) => {
    const confirm = window.prompt(`Удаление сервера необратимо. Введите имя сервера «${s.name}» для подтверждения:`);
    if (confirm === null) return;
    const r = await fetch(`/api/servers/${encodeURIComponent(s.id)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm }) });
    if (!r.ok) window.alert(((await r.json().catch(() => ({}))) as { message?: string }).message ?? `Ошибка HTTP ${r.status}`);
    void load();
  };

  return (
    <>
      <h2>Серверы</h2>
      {error && <p role="alert">Не удалось получить список: {error}</p>}
      {servers && (
        <table>
          <thead><tr><th>Имя</th><th>Статус</th><th>Версия агента</th><th>Ошибка</th><th /></tr></thead>
          <tbody>
            {servers.map((s) => (
              <tr key={s.id}>
                <td>{s.name}</td>
                <td className={`status-${s.status}`}>{s.status === 'unknown' ? <em>{label.unknown}</em> : label[s.status]}</td>
                <td>{s.version ?? ''}</td><td>{s.err ?? ''}</td>
                <td><button onClick={() => void remove(s)}>Удалить</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <AdoptedList />
      <h3>Добавить сервер</h3>
      <form onSubmit={(e) => void add(e)}>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="имя (a-z, 0-9, -)" pattern="[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?" required />
        <button type="submit">Получить команду</button>
      </form>
      {formError && <p role="alert">{formError}</p>}
      {added && (
        <>
          <p><strong>Команда содержит ключ подключения: не публикуйте её.</strong> Действует до {new Date(added.expiresAt).toLocaleTimeString()}. Выполните на новом сервере от root. Если на нём уже есть агент другого Komodo, команда переключит его на этот контроллер, прежние настройки останутся в файлах <code>/etc/komodo/*.orbit-old</code>.</p>
          <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{added.command}</pre>
          <button onClick={() => void navigator.clipboard.writeText(added.command)}>Копировать</button>
        </>
      )}
    </>
  );
}
