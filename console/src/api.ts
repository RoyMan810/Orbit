import { useCallback, useEffect, useState } from 'react';
import { updateOutcome, type Issue, type Topology } from './lib.ts';
import { text } from './text.ts';

export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.message === 'string' ? body.message : `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

/** Событие окна: сервер ответил, что сессии больше нет. */
export const SESSION_ENDED = 'orbit:session-ended';

export async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }).catch(() => { throw new Error(text.offline); });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  // сессия кончилась посреди работы: App по этому событию показывает вход, если на экране нечего терять
  if (r.status === 401 && data.error === 'unauthorized') {
    data.message ??= text.sessionEnded;
    dispatchEvent(new Event(SESSION_ENDED));
  }
  if (!r.ok) throw new ApiError(r.status, data);
  return data as T;
}

const pending = new Map<string, Promise<unknown>>();
/** Чтение, общее для всех, кто спросил одновременно. */
export function apiOnce<T>(url: string): Promise<T> {
  const p = pending.get(url) ?? api<T>(url).finally(() => pending.delete(url));
  pending.set(url, p);
  return p as Promise<T>;
}

/** Адрес из таблицы маршрутов сервера. null: не прочитан, причина в reason. */
export interface AddressReply { address: string | null; public: boolean; reason?: string }
/** Параллельные чтения адреса одного сервера обрывают друг друга, поэтому запрос один на всех. */
export const readAddress = (server: string) => apiOnce<AddressReply>(`/api/servers/${encodeURIComponent(server)}/address`);

/** id идущей процедуры этого вида по журналу; null: такой нет. Журнал не прочитан: ошибка, а не «ничего не идёт». */
export async function runningProcedure(kind: string, pauseMs = 1000): Promise<number | null> {
  for (let left = 60; ; left--) {
    const j = await api<{ procedures: { id: number; kind: string; status: string }[]; applying?: boolean }>('/api/journal');
    const id = j.procedures.find((p) => p.kind === kind && p.status === 'running')?.id ?? null;
    // применение принято, но план ещё перепроверяется и в журнал не записан: ждём запись
    if (id !== null || kind !== 'apply' || !j.applying || !left) return id;
    await new Promise((r) => setTimeout(r, pauseMs));
  }
}

/** Сервер, который убирало последнее применение, если оно не кончилось успехом: это удаление надо довести до конца. Более старые применения уже не в счёт. */
export async function interruptedRemoval(): Promise<string | undefined> {
  const { procedures } = await api<{ procedures: { id: number; kind: string; status: string }[] }>('/api/journal');
  const last = procedures.find((p) => p.kind === 'apply');
  if (!last || last.status === 'succeeded') return undefined;
  const { details } = await api<{ details: string }>(`/api/procedures/${last.id}`);
  return (JSON.parse(details) as { remove_server?: { name: string } }).remove_server?.name;
}

/** Ошибка запуска. null: сервер ясно отказал. Иначе ответ потерян и операция могла начаться: id идущей из журнала. */
export async function lostRun(e: unknown, kind: string): Promise<{ id: number | null } | null> {
  const x = e instanceof ApiError ? e : undefined;
  return updateOutcome(x?.status, x?.body.error) === 'refused' ? null : { id: await runningProcedure(kind).catch(() => null) };
}

/** Пока на сервере идёт операция, список перечитывается: иначе «идёт» висит до перезагрузки страницы. */
export function usePoll(active: boolean, load: () => unknown) {
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [active, load]);
}

/** Читает сразу и дальше раз в ms, пока вкладка видна; вернулись на вкладку: читает сразу. again: прочитать заново при смене. */
export function usePollVisible(load: () => unknown, ms: number, again?: unknown) {
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') void load(); };
    tick();
    const timer = setInterval(tick, ms);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [load, ms, again]);
}

/** Черновик, как его отдаёт сервер (секреты как маркеры). updated_at: по нему видно, что его сменили в другой вкладке. */
export interface DraftReply { topology: Topology; issues: Issue[]; updated_at: string | null }

/** Сохраняет черновик; ответом заменяют состояние Console. base: updated_at прочитанного черновика; без него запись заменяет черновик целиком. */
export const saveDraft = (t: Topology, base?: string | null) => api<DraftReply>(`/api/draft${base === undefined ? '' : `?base=${encodeURIComponent(base ?? '')}`}`, 'PUT', t);

/** Одно действие за раз: пока идёт запрос, кнопки блокируются; отказ остаётся текстом на экране. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const run = useCallback(async (fn: () => Promise<string | void>, fail: (e: Error) => string | Promise<string> = (e) => e.message) => {
    setBusy(true);
    setMessage(null);
    try {
      const done = await fn();
      if (done) setMessage({ error: false, text: done });
    } catch (e) {
      setMessage({ error: true, text: await fail(e as Error) });
    }
    setBusy(false);
  }, []);
  return { busy, message, run };
}

/** Отдаёт содержимое браузеру как файл. */
export function saveFile(name: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
