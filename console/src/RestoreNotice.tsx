import { useEffect, useState } from 'react';
import { Button } from '@mantine/core';
import { api } from './api.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';
import { Notice } from './ui/ui.tsx';

const t = text.restoreNotice;
interface Last { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: { step: string; ok: boolean; error?: string }[]; warnings?: string[] }

// Итог восстановления контроллера из бэкапа: показывается после входа, пока администратор его не закроет.
export function RestoreNotice() {
  const [data, setData] = useState<{ last: Last | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void api<{ last: Last | null }>('/api/restore/last').then(setData, () => undefined); }, []);
  if (!data?.last) return null;
  const { last } = data;
  return (
    <Notice kind={last.state === 'ok' ? 'ok' : last.state === 'unknown' ? 'unknown' : 'fail'} title={t.title[last.state]}
      action={<Button onClick={() => void api('/api/restore/last', 'DELETE').then(() => setData(null), (e: Error) => setError(e.message))}>{t.hide}</Button>}>
      <p>{t.steps(new Date(last.at).toLocaleString('ru-RU'), last.steps.filter((s) => s.ok).length)}{last.error ? ` ${t.error}: ${last.error}` : ''}</p>
      {last.steps.filter((s) => !s.ok).map((s) => <p key={s.step}>{t.step(s.step, s.error ?? t.stepError)}</p>)}
      {last.warnings?.map((w) => <p key={w}>{t.warning}: {w}</p>)}
      {last.state === 'ok' && <p>{t.after} <Link href="/plan">{t.toPlan}</Link></p>}
      {error && <p role="alert">{error}</p>}
    </Notice>
  );
}
