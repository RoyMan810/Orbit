import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';

const t = text.proc;

/** Ход процедуры бэкапа/обновления/восстановления: опрос журнала (SSE есть только у применения плана). Итог не выдаётся за успех, пока не получен. */
export function Procedure({ id, onDone }: { id: number; onDone?: (status: string) => void }) {
  const [state, setState] = useState<{ status: string; error: string | null } | 'lost'>({ status: 'running', error: null });
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const p = (await api<{ procedures: { id: number; status: string; error: string | null }[] }>('/api/journal')).procedures.find((x) => x.id === id);
        if (stop) return;
        if (p && p.status !== 'running') { setState(p); done.current?.(p.status); return; }
      } catch {
        if (!stop) setState('lost');
        return;
      }
      setTimeout(() => void tick(), 2000);
    };
    void tick();
    return () => { stop = true; };
  }, [id]);
  if (state === 'lost') return <p role="alert">{t.lost} <Link href="/journal">{t.journal}</Link></p>;
  if (state.status === 'running') return <p role="status">{t.running(id)}</p>;
  const label = state.status === 'succeeded' ? t.succeeded : state.status === 'unknown' ? t.unknown : t.failed;
  return <p role={state.status === 'succeeded' ? 'status' : 'alert'}><strong>{label}</strong>{state.error ? `: ${state.error}` : ''} <Link href="/journal">{t.journal}</Link></p>;
}
