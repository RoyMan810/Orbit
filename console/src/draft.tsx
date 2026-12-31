// Один черновик на всю консоль: правки, сохранение, чужие изменения и ход применения. Полоса и окно плана только показывают это состояние.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, saveDraft, type DraftReply } from './api.ts';
import { draftDiffers, sameJson, type Issue, type ModuleInfo, type Topology } from './lib.ts';
import { navigate, PLAN, setDirty } from './nav.tsx';
import { useApplyRun } from './Procedure.tsx';

const REFRESH_MS = 30_000;
/** saved: на сервере то же, что на экране. rejected: ошибки проверки в issues. changed: черновик сменили в другой вкладке. failed: причина в status. */
export type SaveResult = 'saved' | 'rejected' | 'changed' | 'failed';

function useDraftState() {
  const [topology, setShown] = useState<Topology | null>(null);
  const [saved, setSaved] = useState<Topology | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [applied, setApplied] = useState<Topology | null>(null);
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  // то, по чему получены issues: после правки пустой список уже не значит «ошибок нет»
  const [checked, setChecked] = useState<Topology | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  // то же, что в состоянии, но без ожидания перерисовки: правка и открытие плана идут одним нажатием
  const now = useRef<{ topology: Topology | null; saved: Topology | null; base: string | null }>({ topology: null, saved: null, base: null });
  // каждая запись и перечитывание: ответ, запрошенный раньше них, уже устарел
  const turn = useRef(0);
  // номер последней проверки: поздний ответ прежней не заменяет новые замечания
  const checks = useRef(0);
  const last = useRef<Promise<void>>(Promise.resolve());

  /** Запись и перечитывание черновика идут по одному. Правка под запросом пропала бы под его ответом: весь экран (main) на это время не принимает ввод. */
  const alone = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const screen = document.querySelector('main');
    if (screen && now.current.topology) screen.inert = true;
    setBusy(true);
    const done = last.current.then(work);
    const end = () => {
      if (last.current !== ended) return;
      if (screen) screen.inert = false;
      setBusy(false);
    };
    const ended: Promise<void> = done.then(end, end);
    last.current = ended;
    return done;
  }, []);

  const dirty = topology !== null && saved !== null && draftDiffers(topology, saved);
  useEffect(() => { setDirty(dirty); }, [dirty]);
  useEffect(() => () => setDirty(false), []);

  /** Состояние с сервера заменяет экран: открытый текст секрета не должен остаться и уйти при следующем сохранении. */
  const adopt = useCallback((d: DraftReply) => {
    turn.current++;
    checks.current++;
    now.current = { topology: d.topology, saved: d.topology, base: d.updated_at };
    setShown(d.topology);
    setSaved(d.topology);
    setUpdatedAt(d.updated_at);
    setIssues(d.issues);
    setChecked(d.topology);
    setStatus(null);
    setChanged(false);
  }, []);
  const read = useCallback(() => api<DraftReply & { applied: Topology | null }>('/api/draft'), []);
  // прежний объект остаётся, если ничего не сменилось: экраны перечитывают своё по этой ссылке
  const setAppliedNow = useCallback((next: Topology | null) => setApplied((old) => (old && next && !draftDiffers(next, old) ? old : next)), []);

  /** Перечитывает черновик с сервера; несохранённые правки пропадают (спрашивает тот, кто зовёт). */
  const reload = useCallback(() => alone(async () => {
    setStatus(null);
    try {
      const [d, m] = await Promise.all([read(), api<ModuleInfo[]>('/api/modules')]);
      setAppliedNow(d.applied);
      setModules(m);
      adopt(d);
      setError(null);
    } catch (e) {
      if (now.current.topology) setStatus((e as Error).message); else setError((e as Error).message);
    }
  }), [adopt, alone, read, setAppliedNow]);

  /** Что нового на сервере: применённое берётся сразу, чужая правка черновика только отмечается. false: черновик там уже другой. */
  const refresh = useCallback(async (): Promise<boolean> => {
    const asked = turn.current;
    const d = await read();
    if (asked !== turn.current) return true;
    setAppliedNow(d.applied);
    const same = d.updated_at === now.current.base;
    setChanged(!same);
    return same;
  }, [read, setAppliedNow]);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => void (now.current.topology ? refresh().catch(() => undefined) : reload()), REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload, refresh]);

  const setTopology = useCallback((t: Topology) => {
    now.current.topology = t;
    setShown(t);
    setStatus(null);
  }, []);

  // сбой проверки или сохранения идёт в status: error заменяет весь экран, а несохранённые правки должны остаться видны
  const validate = useCallback(async (t: Topology) => {
    const mine = ++checks.current;
    try {
      const found = (await api<{ issues: Issue[] }>('/api/draft/validate', 'POST', t)).issues;
      if (mine !== checks.current) return;
      setIssues(found);
      setChecked(t);
      setStatus(null);
    } catch (e) {
      if (mine === checks.current) setStatus((e as Error).message);
    }
  }, []);

  /** Делает черновик на сервере таким, как на экране. Чужое сохранение не затирает. */
  const save = useCallback(() => alone(async (): Promise<SaveResult> => {
    const { topology: t, saved: old, base } = now.current;
    if (!t) return 'failed';
    setStatus(null);
    try {
      if (sameJson(t, old)) return (await refresh()) ? 'saved' : 'changed';
      adopt(await saveDraft(t, base));
      return 'saved';
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        checks.current++;
        setIssues(e.body.issues as Issue[]);
        setChecked(t);
        return 'rejected';
      }
      if (e instanceof ApiError && e.body.error === 'draft_changed') {
        // ответ на прошлое сохранение мог потеряться: тогда на сервере уже наше
        const d = await read().catch(() => null);
        if (d && !draftDiffers(d.topology, t)) { adopt(d); return 'saved'; }
        setChanged(true);
        return 'changed';
      }
      // частичный сбой секретов (502): черновик сохранён, состояние берём с сервера, иначе открытый текст останется
      if (e instanceof ApiError && e.body.topology) adopt(e.body as unknown as DraftReply);
      setStatus((e as Error).message);
      return 'failed';
    }
  }), [adopt, alone, read, refresh]);

  /** Заменяет черновик целиком (импорт, откат); отказ бросает. Несохранённые правки пропадают: спрашивает тот, кто зовёт. */
  const replace = useCallback((t: Topology) => alone(async () => {
    try {
      adopt(await saveDraft(t));
    } catch (e) {
      if (e instanceof ApiError && e.body.topology) adopt(e.body as unknown as DraftReply);
      throw e;
    }
  }), [adopt, alone]);

  /** Возвращает черновик к применённому; пока ничего не применялось, к сохранённому. */
  const discard = useCallback(() => alone(async () => {
    const { saved: old, base } = now.current;
    if (!old) return;
    if (!applied || !draftDiffers(old, applied)) {
      now.current.topology = old;
      setShown(old);
      setSaved({ ...old }); // новая ссылка: по ней экраны забывают отложенное (Backups)
      setStatus(null);
      void validate(old); // замечания были к отменённым правкам
      return;
    }
    try {
      adopt(await api<DraftReply>(`/api/draft/discard?base=${encodeURIComponent(base ?? '')}`, 'POST'));
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'draft_changed') setChanged(true); else setStatus((e as Error).message);
    }
  }), [adopt, alone, applied, validate]);

  /** Проверить и применить: окно само сохраняет черновик и строит план. removeServer: после плана сервер отключается от Orbit; restore: закрытие окна вернёт его в черновик. */
  const openPlan = useCallback((opts?: { removeServer?: string; restore?: boolean }) => navigate(PLAN, opts), []);
  const run = useApplyRun(refresh);

  // точно, вместе с порядком сервисов: пути замечаний указывают на номер в списке
  const stale = topology !== null && (checked === null || !sameJson(topology, checked));
  return useMemo(
    () => ({ topology, setTopology, saved, modules, issues, stale, error, status, dirty, applied, updatedAt, changed, busy, run, validate, save, replace, reload, discard, openPlan }),
    [topology, setTopology, saved, modules, issues, stale, error, status, dirty, applied, updatedAt, changed, busy, run, validate, save, replace, reload, discard, openPlan],
  );
}

export type SharedDraft = ReturnType<typeof useDraftState>;
const Context = createContext<SharedDraft | null>(null);

/** Живёт, пока есть сессия: при выходе и смене пользователя черновик в памяти пропадает. */
export function DraftProvider({ children }: { children: ReactNode }) {
  return <Context value={useDraftState()}>{children}</Context>;
}

export function useSharedDraft(): SharedDraft {
  const d = useContext(Context);
  if (!d) throw new Error('useSharedDraft вне DraftProvider');
  return d;
}
