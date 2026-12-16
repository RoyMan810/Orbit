// Чтение statuses Gatus точки через терминал Komodo (ADR 0006, «Сверка») и кэш последних ответов.
import type { KomodoClient } from '../komodo/client.ts';
import { resolvePort } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { runScript } from '../firewall/host.ts';

export interface GatusResult {
  success: boolean;
  timestamp?: string;
  errors?: string[];
  conditionResults?: { condition: string; success: boolean }[];
}
export interface GatusEndpointStatus { key: string; name?: string; results?: GatusResult[] }

/** Свой терминал на сервер: параллельный вызов в терминал firewall/ingress оборвал бы их команду (стенд U11). */
export const MONITOR_TERMINAL = 'orbit-monitor';
const BEGIN = 'ORBIT_STATUSES_BEGIN';
const END = 'ORBIT_STATUSES_END';
// CSI, OSC и одиночные ESC-последовательности: терминал Komodo это TTY
// eslint-disable-next-line no-control-regex
const ESC = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Порт веба Gatus: role_config роли monitoring-ui, затем modules.monitoring-gatus.config, иначе 8081. */
export function gatusPort(t: Topology, server: string): number {
  const rc = t.servers.find((s) => s.id === server)?.role_config?.['monitoring-ui'];
  return resolvePort({ config_key: 'gatus_port', default: 8081 }, rc, t.modules['monitoring-gatus']?.config);
}

/** Скрипт чтения. pageSize: результатов на endpoint (по умолчанию в Gatus 50), хватает для порогов; не проверено на стенде. */
export const statusesScript = (port: number): string =>
  `echo ${BEGIN}\ncurl -fs --max-time 10 'http://127.0.0.1:${port}/api/v1/endpoints/statuses?pageSize=20' || exit 1\necho\necho ${END}\n`;

/** Разбор вывода терминала: ESC-последовательности убираются, JSON берётся между маркерами. null: вывод непригоден. */
export function parseStatuses(lines: string[]): GatusEndpointStatus[] | null {
  const text = lines.map((l) => l.replace(ESC, '').replace(/\r/g, '')).join('');
  const a = text.indexOf(BEGIN);
  const b = text.lastIndexOf(END);
  if (a < 0 || b < a) return null;
  try {
    const v: unknown = JSON.parse(text.slice(a + BEGIN.length, b));
    return Array.isArray(v) ? (v as GatusEndpointStatus[]).filter((s) => s && typeof s.key === 'string') : null;
  } catch {
    return null;
  }
}

/** Ошибка недоступности точки: текст без секретов. */
export async function fetchStatuses(client: Pick<KomodoClient, 'executeTerminal'>, t: Topology, point: string): Promise<GatusEndpointStatus[]> {
  const r = await runScript(client, t, point, statusesScript(gatusPort(t, point)), MONITOR_TERMINAL, 30_000);
  if (r.exitCode !== 0) throw new Error(`чтение statuses точки ${point}: код ${r.exitCode ?? 'не получен'}`);
  const st = parseStatuses(r.lines);
  if (!st) throw new Error(`чтение statuses точки ${point}: вывод не разобран`);
  return st;
}

/** Текст неудачи последнего результата: errors или невыполненные условия; пусто, если результат удачный или его нет. */
export function probeMessage(s: GatusEndpointStatus | undefined): string {
  const r = s?.results?.at(-1);
  if (!r || r.success) return '';
  const parts = [...(r.errors ?? []), ...(r.conditionResults ?? []).filter((c) => !c.success).map((c) => `условие не выполнено: ${c.condition}`)];
  return parts.join('; ').slice(0, 300);
}

// ---------- кэш последних statuses по точкам ----------
// Нужен экрану Файрвол и состоянию связей; после перезапуска пуст до первого цикла (старт сразу после запуска).
const cache = new Map<string, { at: number; statuses: GatusEndpointStatus[] }>();
export const setPointStatuses = (point: string, statuses: GatusEndpointStatus[] | null, now = Date.now()) =>
  void (statuses ? cache.set(point, { at: now, statuses }) : cache.delete(point));
/** Свежее содержимое кэша точки; устаревшее (старше maxAgeMs) не отдаётся: «устарело» не выдаётся за «ок». */
export const getPointStatuses = (point: string, maxAgeMs: number, now = Date.now()): GatusEndpointStatus[] | null => {
  const c = cache.get(point);
  return c && now - c.at <= maxAgeMs ? c.statuses : null;
};
export const clearStatusCache = () => cache.clear();

/** Свежие statuses всех точек, кроме `except` (точка на самом сервере проверяет не «снаружи»). */
export const freshStatuses = (maxAgeMs: number, except: string, now = Date.now()): [string, GatusEndpointStatus[]][] =>
  [...cache.entries()].filter(([p, c]) => p !== except && now - c.at <= maxAgeMs).map(([p, c]) => [p, c.statuses]);
