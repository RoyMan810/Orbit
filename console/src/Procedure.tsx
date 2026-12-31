import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, lostRun, runningProcedure } from './api.ts';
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

export interface PlanStep { id: string; server: string; stack: string; kind: string; summary: string; diff?: string; restarts: string[]; dangerous: boolean }
type StepEvent = { type: 'step'; id: string; summary: string; state: 'start' | 'done' | 'error'; message?: string };
type DoneEvent = { type: 'done'; status: 'succeeded' | 'failed' | 'unknown'; error?: string; message?: string };
/** Применение плана. refused: сервер ясно отказал, ничего не началось. lost: ход или ответ на запуск потерян, исход неизвестен. */
export interface ApplyRun {
  phase: 'running' | 'ended' | 'lost' | 'refused';
  id?: number; startedAt: number; steps: PlanStep[]; events: StepEvent[]; result?: DoneEvent; note?: string; warnings?: string[]; error?: ApiError | Error;
  /** Сервер, который это применение отключает от Orbit. */
  removeServer?: string;
  /** Сервисы, которых до этого применения в применённой конфигурации не было. Нет значения: неизвестно (запуск был не отсюда или до F5). */
  fresh?: ServiceAt[];
}
export interface ServiceAt { server: string; role: string }

/** Последнее событие каждого шага: начат, выполнен или сорвался. */
export const progressOf = (run: ApplyRun): StepEvent[] => [...new Map(run.events.map((e) => [e.id, e])).values()];

const LOOK_MS = 5000;
/** Ход применения для всей консоли: живёт вне окна, поэтому окно можно закрыть, а после F5 ход находится по журналу. onEnd: применённое на сервере могло смениться. */
export function useApplyRun(onEnd: () => Promise<unknown>) {
  const [state, setState] = useState<ApplyRun | null>(null);
  /** Журнал ещё не прочитан: state null не значит, что ничего не идёт. */
  const [unread, setUnread] = useState(true);
  const now = useRef<ApplyRun | null>(null);
  const source = useRef<EventSource | null>(null);
  const looking = useRef<Promise<boolean> | null>(null);
  const gone = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; clearTimeout(timer.current); source.current?.close(); };
  }, []);

  const put = useCallback((next: ApplyRun | null) => { now.current = next; setState(next); }, []);
  const patch = useCallback((p: Partial<ApplyRun>) => { if (now.current) put({ ...now.current, ...p }); }, [put]);

  const follow = useCallback((id: number) => {
    if (gone.current) return; // вышли из консоли, пока ждали ответ: поток некому закрыть
    patch({ phase: 'running', id, events: [] });
    const es = new EventSource(`/api/procedures/${id}/events`);
    source.current = es;
    const end = (p: Partial<ApplyRun>) => { es.close(); patch({ ...p, note: undefined }); void onEnd().catch(() => undefined); };
    es.onmessage = (m) => {
      const e = JSON.parse(m.data as string) as StepEvent | DoneEvent;
      if (e.type === 'done') end({ phase: 'ended', result: e });
      else patch({ events: [...now.current!.events, e] });
    };
    // обрыв соединения не равен итогу: исход узнаём повторным подключением или по журналу
    es.onerror = () => end({ phase: 'lost' });
  }, [patch, onEnd]);

  /** Подключается к идущему применению, в том числе запущенному до F5 или в другой вкладке. false: ничего не идёт. Журнал не прочитан: ошибка. */
  const attach = useCallback((): Promise<boolean> => {
    if (now.current?.phase === 'running') return Promise.resolve(true);
    // процедура известна: сервер повторит её шаги и итог
    if (now.current?.phase === 'lost' && now.current.id !== undefined) { follow(now.current.id); return Promise.resolve(true); }
    looking.current ??= (async () => {
      const id = await runningProcedure('apply');
      // пока читали журнал, применение могли запустить отсюда
      if (now.current?.phase === 'running') return true;
      if (id === null) return false;
      const p = await api<{ started_at: string; details: string }>(`/api/procedures/${id}`).catch(() => null);
      const { plan, remove_server: removed } = JSON.parse(p?.details ?? '{}') as { plan?: { steps: PlanStep[] }; remove_server?: { name: string } };
      put({ phase: 'running', startedAt: p ? Date.parse(p.started_at) : Date.now(), steps: plan?.steps ?? [], events: [], removeServer: removed?.name });
      follow(id);
      return true;
    })().then((found) => { setUnread(false); return found; }, (e: unknown) => { setUnread(true); throw e; }).finally(() => { looking.current = null; });
    return looking.current;
  }, [follow, put]);
  /** Ищет идущее применение, пока журнал не прочитан: иначе один сбой скрыл бы его до перезагрузки. */
  const look = useCallback(() => {
    clearTimeout(timer.current);
    attach().catch(() => { if (!gone.current) timer.current = setTimeout(look, LOOK_MS); });
  }, [attach]);
  useEffect(look, [look]);

  const start = useCallback(async (plan: { hash: string; steps: PlanStep[] }, removeServer?: string, fresh?: ServiceAt[]) => {
    if (now.current?.phase === 'running') return;
    put({ phase: 'running', startedAt: Date.now(), steps: plan.steps, events: [], removeServer, fresh });
    const refuse = (error: Error) => patch({ phase: 'refused', error });
    try {
      const r = await api<{ procedure_id: number | null; message?: string; warnings?: string[] }>('/api/apply', 'POST', {
        hash: plan.hash, confirm_dangerous: plan.steps.some((s) => s.dangerous), ...(removeServer === undefined ? {} : { remove_server: removeServer }),
      });
      if (r.procedure_id === null) return refuse(new Error(r.message ?? text.plan.empty));
      patch({ warnings: r.warnings });
      follow(r.procedure_id);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'apply_running') {
        put(null);
        // пока отказ шёл, чужое применение могло кончиться: план пересчитается вместе с причиной отказа
        const other: ApplyRun = { phase: 'refused', startedAt: Date.now(), steps: [], events: [], error: e };
        try { if (!(await attach())) put(other); } catch { put({ ...other, phase: 'lost', error: undefined }); look(); }
        return;
      }
      const lost = await lostRun(e, 'apply');
      if (!lost) return refuse(e as Error);
      patch({ note: text.proc.lostStart(lost.id !== null) });
      if (lost.id === null) { patch({ phase: 'lost' }); return look(); }
      follow(lost.id);
    }
  }, [attach, follow, look, patch, put]);

  /** Убирает итог по кнопке или после сверки. Идущее остаётся. */
  const dismiss = useCallback(() => { if (now.current?.phase !== 'running') put(null); }, [put]);
  /** Окно закрыли: итог просмотрен, а неизвестный исход остаётся в полосе. */
  const seen = useCallback(() => { if (now.current?.phase !== 'lost') dismiss(); }, [dismiss]);

  return useMemo(() => ({ state, unread, attach, start, dismiss, seen }), [state, unread, attach, start, dismiss, seen]);
}
