import { useCallback, useEffect, useState } from 'react';
import { setDirty } from './nav.tsx';
import { updateOutcome, type Issue, type ModuleInfo, type Topology } from './lib.ts';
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

/** Событие окна: черновик сохранён или план применён, отметку в меню пора обновить. */
export const DRAFT_CHANGED = 'orbit:draft-changed';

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

/** id идущей процедуры этого вида по журналу; null: такой нет или журнал не прочитан. */
export async function runningProcedure(kind: string, pauseMs = 1000): Promise<number | null> {
  for (let left = 60; ; left--) {
    const j = await api<{ procedures: { id: number; kind: string; status: string }[]; applying?: boolean }>('/api/journal').catch(() => null);
    const id = j?.procedures.find((p) => p.kind === kind && p.status === 'running')?.id ?? null;
    // применение принято, но план ещё перепроверяется и в журнал не записан: ждём запись
    if (id !== null || kind !== 'apply' || !j?.applying || !left) return id;
    await new Promise((r) => setTimeout(r, pauseMs));
  }
}

/** Ошибка запуска. null: сервер ясно отказал. Иначе ответ потерян и операция могла начаться: id идущей из журнала. */
export async function lostRun(e: unknown, kind: string): Promise<{ id: number | null } | null> {
  const x = e instanceof ApiError ? e : undefined;
  return updateOutcome(x?.status, x?.body.error) === 'refused' ? null : { id: await runningProcedure(kind) };
}

/** Пока на сервере идёт операция, список перечитывается: иначе «идёт» висит до перезагрузки страницы. */
export function usePoll(active: boolean, load: () => unknown) {
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [active, load]);
}

/** Сохраняет черновик; возвращает то, что хранит сервер (секреты как маркеры): им заменяют состояние Console. */
export const saveDraft = async (t: Topology) => {
  const d = await api<{ topology: Topology; issues: Issue[] }>('/api/draft', 'PUT', t);
  dispatchEvent(new Event(DRAFT_CHANGED));
  return d;
};

/** Черновик топологии, список модулей и проверка/сохранение; общий для экранов Топология и Модули. */
export function useDraft() {
  const [topology, setTopology] = useState<Topology | null>(null);
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [saved, setSaved] = useState('');
  // то, по чему получены issues: после правки пустой список уже не значит «ошибок нет»
  const [checked, setChecked] = useState('');
  // несохранённое = отличается от загруженного или сохранённого; план строится по сохранённому
  const dirty = topology !== null && JSON.stringify(topology) !== saved;
  useEffect(() => {
    setDirty(dirty);
    return () => setDirty(false);
  }, [dirty]);

  useEffect(() => {
    Promise.all([api<{ topology: Topology; issues: Issue[] }>('/api/draft'), api<ModuleInfo[]>('/api/modules')]).then(
      ([d, m]) => {
        setTopology(d.topology);
        setSaved(JSON.stringify(d.topology));
        setChecked(JSON.stringify(d.topology));
        setIssues(d.issues);
        setModules(m);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  /** Правка пользователя: «Черновик сохранён» больше не про то, что на экране. */
  const edit = useCallback((t: Topology) => { setTopology(t); setStatus(null); }, []);

  // сбой проверки или сохранения идёт в status: error заменяет весь экран, а несохранённые правки должны остаться видны
  const validate = useCallback(async (t: Topology) => {
    try {
      setIssues((await api<{ issues: Issue[] }>('/api/draft/validate', 'POST', t)).issues);
      setChecked(JSON.stringify(t));
      setStatus(null);
    } catch (e) {
      setStatus((e as Error).message);
    }
  }, []);

  /** true, если сохранено; при 422 ошибки остаются на экране. */
  const save = useCallback(async (t: Topology, savedMsg: string, rejected: string): Promise<boolean> => {
    // правка во время запроса пропала бы под ответом сервера: весь экран (main) на это время не принимает ввод
    const screen = document.querySelector('main');
    if (screen) screen.inert = true;
    try {
      const d = await saveDraft(t);
      // открытый текст секрета не должен остаться в состоянии и уйти при следующем сохранении
      setTopology(d.topology);
      setIssues(d.issues);
      setStatus(savedMsg);
      setSaved(JSON.stringify(d.topology));
      setChecked(JSON.stringify(d.topology));
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        setIssues(e.body.issues as Issue[]);
        setChecked(JSON.stringify(t));
        setStatus(rejected);
      } else {
        // частичный сбой секретов (502): черновик сохранён, состояние берём с сервера, иначе открытый текст останется
        if (e instanceof ApiError && e.body.topology) {
          setTopology(e.body.topology as Topology);
          setSaved(JSON.stringify(e.body.topology));
        }
        setStatus((e as Error).message);
      }
      return false;
    } finally {
      if (screen) screen.inert = false;
    }
  }, []);

  const stale = topology !== null && JSON.stringify(topology) !== checked;
  return { topology, setTopology: edit, modules, issues, stale, error, status, dirty, validate, save };
}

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
