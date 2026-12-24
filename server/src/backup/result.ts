// Разбор итога контейнера бэкапа: последняя JSON-строка вывода терминала (job.schema.json, definitions/result).
import { validateResult } from './job.ts';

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

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

/** Нет маркера кода выхода или нет JSON: исход неизвестен, а не успех. */
export function parseOutcome(run: { lines: string[]; exitCode: number | null }): Outcome {
  if (run.exitCode === null) return { state: 'unknown', detail: 'код выхода не получен' };
  for (const raw of [...run.lines].reverse()) {
    const line = raw.replace(ANSI, '').trim();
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
