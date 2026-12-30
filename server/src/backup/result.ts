// Разбор итога контейнера бэкапа: последняя JSON-строка вывода терминала (job.schema.json, definitions/result).
import { validateResult } from './job.ts';
import { plain } from '../util.ts';

export interface BackupResult {
  ok: boolean;
  mode: 'run' | 'verify' | 'restore' | 'put' | 'get';
  file?: string;
  bytes?: number;
  sha256?: string;
  seconds?: number;
  pruned?: string[];
  telegram?: { status?: 'sent' | 'failed' | 'disabled'; parts?: number; error?: string; topic_failed?: true };
  files?: { name: string; same: boolean }[];
  /** restore: контейнеры, у которых сменился адрес в сети Docker. */
  moved?: string[];
  checks?: { name: string; ok: boolean; rows?: Record<string, number>; migration?: string; missing_tables?: string[]; error?: string }[];
  error?: string;
  /** get: файл с таким именем уже был в /archive и не перезаписан (sha256 его). */
  exists?: boolean;
}
export type Outcome = { state: 'ok' | 'failed'; result: BackupResult } | { state: 'unknown'; detail: string };


/** Метка исходников образа бэкапа на сервере: чем плоха относительно ожидаемой; null, если совпала. */
export function labelProblem(run: { lines: string[]; exitCode: number | null }, expected: string): string | null {
  const actual = run.exitCode === 0 ? run.lines.map(plain).filter((x) => /^[0-9a-f]{64}$/.test(x)).at(-1) : undefined;
  if (!actual) return 'стек backup не развёрнут на сервере, образ бэкапа не скачан или у него нет метки: примените план';
  return actual.startsWith(expected) ? null : 'образ бэкапа на сервере не совпадает с модулем: примените план для обновления образа';
}

/** Нет маркера кода выхода или нет JSON: исход неизвестен, а не успех. */
export function parseOutcome(run: { lines: string[]; exitCode: number | null }): Outcome {
  if (run.exitCode === null) return { state: 'unknown', detail: 'код выхода не получен' };
  for (const raw of [...run.lines].reverse()) {
    const line = plain(raw);
    if (!line.startsWith('{')) continue;
    try {
      const j: unknown = JSON.parse(line);
      if (!validateResult(j)) continue;
      const r = j as BackupResult;
      if (r.ok && run.exitCode !== 0) return { state: 'unknown', detail: `итог ok, но код выхода ${run.exitCode}` };
      return { state: r.ok ? 'ok' : 'failed', result: r };
    } catch {
      // не JSON: ищем выше
    }
  }
  return { state: 'unknown', detail: `нет итога в выводе (код выхода ${run.exitCode})` };
}
