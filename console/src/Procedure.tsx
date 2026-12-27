import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';
import { Loading, Notice } from './ui/ui.tsx';

const t = text.proc;

/** Ход процедуры бэкапа/обновления/восстановления: опрос журнала (SSE есть только у применения плана). Итог не выдаётся за успех, пока не получен. */
export const Procedure = (p: { id: number; onDone?: (status: string) => void }) => <Run key={p.id} {...p} />; // key: итог прошлой процедуры не остаётся на экране у новой

function Run({ id, onDone }: { id: number; onDone?: (status: string) => void }) {
  const [fails, setFails] = useState(0);
  const [state, setState] = useState<{ status: string; error: string | null } | 'lost'>({ status: 'running', error: null });
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    let stop = false;
    let net = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // процедура ищется по id (в списке журнала старая могла вытесниться); сетевая ошибка повторяется, сбой сервера (не 404) тоже
    const tick = async () => {
      try {
        const p = await api<{ status: string; error: string | null }>(`/api/procedures/${id}`);
        if (stop) return;
        net = 0; setFails(0);
        if (p.status !== 'running') { setState(p); done.current?.(p.status); return; }
      } catch (e) {
        if (stop) return;
        if ((e instanceof ApiError && e.status === 404) || ++net >= 15) { setState('lost'); return; }
        setFails(net);
      }
      timer = setTimeout(() => void tick(), 2000);
    };
    void tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [id]);
  const journal = <Link href="/journal">{t.journal}</Link>;
  if (state === 'lost') return <Notice kind="unknown" action={journal}>{t.lost}</Notice>;
  if (state.status === 'running') return <Loading>{t.running(id)}{fails > 0 ? ` ${t.retrying}` : ''}</Loading>;
  const [kind, label] = state.status === 'succeeded' ? (['ok', t.succeeded] as const) : state.status === 'unknown' ? (['unknown', t.unknown] as const) : (['fail', t.failed] as const);
  return <Notice kind={kind} title={label} action={journal}>{state.error}</Notice>;
}
