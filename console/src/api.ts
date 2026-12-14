import { useCallback, useEffect, useState } from 'react';
import type { Issue, ModuleInfo, Topology } from './lib.ts';

export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.message === 'string' ? body.message : `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

export async function api<T>(url: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch(url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError(r.status, data);
  return data as T;
}

/** Черновик топологии, список модулей и проверка/сохранение; общий для экранов Топология и Модули. */
export function useDraft() {
  const [topology, setTopology] = useState<Topology | null>(null);
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api<{ topology: Topology; issues: Issue[] }>('/api/draft'), api<ModuleInfo[]>('/api/modules')]).then(
      ([d, m]) => {
        setTopology(d.topology);
        setIssues(d.issues);
        setModules(m);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  const validate = useCallback(async (t: Topology) => {
    try {
      setIssues((await api<{ issues: Issue[] }>('/api/draft/validate', 'POST', t)).issues);
      setStatus(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  /** true, если сохранено; при 422 ошибки остаются на экране. */
  const save = useCallback(async (t: Topology, saved: string, rejected: string): Promise<boolean> => {
    try {
      const d = await api<{ issues: Issue[] }>('/api/draft', 'PUT', t);
      setIssues(d.issues);
      setStatus(saved);
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        setIssues(e.body.issues as Issue[]);
        setStatus(rejected);
      } else setError((e as Error).message);
      return false;
    }
  }, []);

  return { topology, setTopology, modules, issues, error, status, validate, save };
}
