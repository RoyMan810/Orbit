import { useEffect, useState } from 'react';
import { api } from './api.ts';

interface Last { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: { step: string; ok: boolean; error?: string }[]; warnings?: string[] }

// Итог восстановления контроллера из бэкапа: показывается после входа, пока администратор его не закроет.
export function RestoreNotice() {
  const [data, setData] = useState<{ last: Last | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void api<{ last: Last | null }>('/api/restore/last').then(setData, () => undefined); }, []);
  if (!data?.last) return null;
  const { last } = data;
  return (
    <section role={last.state === 'ok' ? 'status' : 'alert'}>
      <h2>Восстановление контроллера из бэкапа: {last.state === 'ok' ? 'выполнено' : last.state === 'unknown' ? 'исход неизвестен' : 'не удалось'}</h2>
      <p>{last.at}. Шагов выполнено: {last.steps.filter((s) => s.ok).length}.{last.error ? ` Ошибка: ${last.error}` : ''}</p>
      {last.steps.filter((s) => !s.ok).map((s) => <p key={s.step}>Шаг «{s.step}» не выполнен: {s.error ?? 'ошибка'}</p>)}
      {last.warnings?.map((w) => <p key={w}>Предупреждение: {w}</p>)}
      {last.state === 'ok' && <p>Серверы переподключаются сами (до двух минут). UFW хоста в копию не входит: проверьте план на экране «План».</p>}
      <p><button onClick={() => void api('/api/restore/last', 'DELETE').then(() => setData(null), (e: Error) => setError(e.message))}>Скрыть</button></p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
