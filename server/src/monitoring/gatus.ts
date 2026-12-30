// Каталог конфигурации Gatus точек наблюдения: файлы `config/<модуль>.yaml` и `config/outside.yaml`.
// Чистая сборка без ввода-вывода: хуки, Komodo и SQLite читает collect.ts. Невалидный файл останавливает в Gatus и проверки, и веб,
// поэтому всё проверяется до выдачи.
import { isIP } from 'node:net';
import { parse, stringify } from 'yaml';
import { expectations } from '../firewall/check.ts';
import type { FirewallInfo } from '../firewall/observe.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { effectiveRoles } from '../render/context.ts';
import type { RenderedFile } from '../render/render.ts';
import type { Topology } from '../topology/types.ts';
import type { CheckDef } from './checks.ts';

/** Строка каталога `checks` (source gatus), по ней движок инцидентов сопоставляет события и сверку. */
export interface CheckRow {
  id: string;
  object: string;
  depends: string[];
  title: string;
  location: string;
  interval_s: number;
  failure_threshold: number;
  success_threshold: number;
  gatus_key: string;
  /** Точки, где проверка отрендерена (кворум движка); пусто: все точки. */
  points: string[];
}

export interface CatalogInput {
  topology: Topology;
  registry: ModuleRegistry;
  checks: CheckDef[];
  /** Файрвол серверов с manage: источник списка портов, которые должны быть закрыты снаружи. */
  firewall?: Record<string, FirewallInfo>;
  /** Точка -> имена проверок в её нынешнем config/outside.yaml: остаются, пока файрвол сервера прочитан не полностью. */
  previousOutside?: Record<string, string[]>;
  /** Пороги, уже записанные в файлы (таблица checks, source gatus). */
  applied?: Record<string, { failure: number; success: number }>;
  /** Проверки, по которым открыт инцидент: пока он открыт, пороги в файле не меняются (смена порога при открытом алерте теряет RESOLVED). */
  open?: Set<string>;
  /** Зависимости связей от стеков нод и панели (из хука checks): link id -> объекты; дописываются всем проверкам `link:<id>`. */
  linkDepends?: Record<string, string[]>;
}

export interface Catalog {
  points: string[];
  /** Точка -> файлы каталога (пути относительно run_directory стека: `config/...`). */
  files: Record<string, RenderedFile[]>;
  checks: CheckRow[];
  /** id проверок, у которых смена порога отложена. */
  deferred: string[];
  errors: string[];
}

const ID = /^[a-z0-9.-]+$/;
const DURATION = /^\d+[smh]$/;
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/;
const RESERVED = ['name', 'group', 'interval', 'alerts'];

/** Точки наблюдения: topology.monitoring.points, иначе серверы с ролью monitoring (как ctxFromDb движка инцидентов). */
export function monitoringPoints(t: Topology, registry: ModuleRegistry): string[] {
  const set = t.monitoring?.points;
  return set?.length ? set : t.servers.filter((s) => effectiveRoles(t, registry, s).includes('monitoring')).map((s) => s.id);
}

/** Ключ в `GET /api/v1/endpoints/statuses`: `<group>_<name>`, символы `/ _ . , пробел # + &` заменяются на `-` (config/key/key.go в Gatus). */
export function gatusKey(group: string, name: string): string {
  const clean = (s: string) => s.trim().toLowerCase().replace(/[/_., #+&]/g, '-');
  return `${clean(group)}_${clean(name)}`;
}

interface Endpoint extends Record<string, unknown> {
  name: string;
  group: string;
}

/** Проверка полей endpoint и алертов; текст ошибки или null. Своя проверка нужна, потому что Gatus при ошибке встаёт целиком. */
function endpointError(e: Record<string, unknown>): string | null {
  const who = `endpoint ${String(e.name)}`;
  if (typeof e.name !== 'string' || !ID.test(e.name)) return `${who}: name вне алфавита [a-z0-9.-]`;
  if (typeof e.group !== 'string' || !ID.test(e.group)) return `${who}: group вне алфавита [a-z0-9.-]`;
  if (typeof e.url !== 'string' || !URL_RE.test(e.url)) return `${who}: нет корректного url`;
  if (typeof e.interval !== 'string' || !DURATION.test(e.interval)) return `${who}: interval должен быть вида 60s`;
  if (!Array.isArray(e.conditions) || !e.conditions.length || !e.conditions.every((c) => typeof c === 'string' && c.trim())) return `${who}: conditions должен быть непустым списком строк`;
  for (const a of Array.isArray(e.alerts) ? e.alerts : e.alerts === undefined ? [] : [null]) {
    const x = a as Record<string, unknown> | null;
    const int = (v: unknown) => Number.isInteger(v) && (v as number) >= 1;
    if (!x || x.type !== 'custom' || !int(x['failure-threshold']) || !int(x['success-threshold']) || typeof x.description !== 'string' || !ID.test(x.description)) return `${who}: неверный alert`;
  }
  return null;
}

/** Файл каталога: заголовок, `endpoints`. Результат разбирается обратно и сверяется: что записано, то и прочитает Gatus. */
function fileOf(path: string, endpoints: Endpoint[], errors: string[]): RenderedFile {
  const contents = `# Создано Orbit, правки вручную будут перезаписаны.\n${stringify({ endpoints })}`;
  try {
    const back = (parse(contents) as { endpoints?: unknown[] }).endpoints ?? [];
    if (JSON.stringify(back) !== JSON.stringify(endpoints)) errors.push(`${path}: YAML после записи читается иначе`);
  } catch (e) {
    errors.push(`${path}: ${(e as Error).message}`);
  }
  return { path, contents };
}

/** Файрвол не прочитан или хук роли не ok: список закрытых портов неполный. */
export const partialFirewall = (f: FirewallInfo) => !f.state || !!f.skip;

export function buildCatalog(input: CatalogInput): Catalog {
  const { topology: t, registry } = input;
  const errors: string[] = [];
  const points = monitoringPoints(t, registry);
  const m = t.monitoring ?? {};
  const interval_s = m.interval_seconds ?? 60;
  const global = { failure: m.thresholds?.failure ?? 3, success: m.thresholds?.success ?? 2 };

  // файл есть у каждого модуля, объявившего checks: у модуля без проверок он `endpoints: []` (удаление файла Gatus не замечает)
  const modules = registry.list().filter((x) => Object.values(x.roles).some((r) => r.checks)).map((x) => x.id);
  const rows: CheckRow[] = [];
  const deferred: string[] = [];
  const keys = new Map<string, string>();
  const claim = (key: string, id: string) => {
    if (keys.has(key)) errors.push(`ключ Gatus ${key} занят проверкой ${keys.get(key)}, id ${id} дал тот же ключ`);
    keys.set(key, id);
  };

  const byModule: Record<string, Endpoint[]> = Object.fromEntries(modules.map((id) => [id, []]));
  // один id у роли на нескольких серверах (monitoring на каждой точке) = одна проверка; точки роли monitoring это сами серверы размещения
  const byId = new Map<string, { def: CheckDef; servers: Set<string> }>();
  for (const c of input.checks) {
    const e = byId.get(c.id) ?? { def: c, servers: new Set<string>() };
    e.servers.add(c.server);
    byId.set(c.id, e);
  }
  const where = new Map<string, string[] | null>();
  for (const { def: c, servers } of byId.values()) {
    const link = c.object.startsWith('link:') ? t.links.find((l) => `link:${l.id}` === c.object) : undefined;
    // у роли monitoring проверка живёт на точках размещения; у остальных ролей на всех точках
    where.set(c.id, c.role === 'monitoring' ? points.filter((p) => servers.has(p)) : null);
    let failure = link?.thresholds?.failure ?? global.failure;
    let success = link?.thresholds?.success ?? global.success;
    const prev = input.applied?.[c.id];
    if (prev && input.open?.has(c.id) && (prev.failure !== failure || prev.success !== success)) {
      ({ failure, success } = prev);
      deferred.push(c.id);
    }
    const bad = RESERVED.filter((k) => k in c.endpoint);
    if (bad.length) errors.push(`проверка ${c.id}: endpoint не должен содержать ${bad.join(', ')}, их добавляет Orbit`);
    const ep: Endpoint = {
      name: c.id,
      group: c.module,
      interval: `${interval_s}s`,
      ...c.endpoint, // зарезервированные ключи уже дали ошибку выше
      alerts: [{ type: 'custom', 'failure-threshold': failure, 'success-threshold': success, 'send-on-resolved': true, description: c.id }],
    };
    const key = gatusKey(c.module, c.id);
    claim(key, c.id);
    (byModule[c.module] ??= []).push(ep);
    const own = where.get(c.id) ?? [];
    const depends = [...new Set([...c.depends, ...(link ? (input.linkDepends?.[link.id] ?? []) : [])])];
    rows.push({ id: c.id, object: c.object, depends, title: c.title, location: (own.length ? own : points).join(', '), points: own, interval_s, failure_threshold: failure, success_threshold: success, gatus_key: key });
  }

  const files: Record<string, RenderedFile[]> = {};
  for (const point of points) {
    const here = t.servers.find((s) => s.id === point);
    const list = Object.entries(byModule).map(([mod, eps]) => fileOf(`config/${mod}.yaml`, eps.filter((e) => { const w = where.get(String(e.name)); return !w || w.includes(point); }), errors));
    // TCP-порты, которые должны быть закрыты снаружи: без алертов, результат читает экран Файрвол
    const outside: Endpoint[] = [];
    for (const [sid, info] of Object.entries(input.firewall ?? {})) {
      const addr = t.servers.find((s) => s.id === sid)?.address;
      if (sid === point || !addr || isIP(addr) === 0) continue;
      const known = info.state ? expectations(info, addr, here?.address ?? null).filter((x) => x.expect === 'closed' && x.proto === 'tcp').map((x) => x.port) : [];
      // сервер выключен или хук роли не ответил: прежние проверки остаются, кроме портов, о которых уже есть правило
      const kept = !partialFirewall(info) ? [] : (input.previousOutside?.[point] ?? [])
        .filter((n) => n.startsWith(`outside.${sid}.`)).map((n) => Number.parseInt(n.slice(`outside.${sid}.`.length), 10))
        .filter((p) => !info.state || known.includes(p) || !info.desired.some((r) => r.port === p && r.proto === 'tcp'));
      for (const port of new Set([...kept, ...known])) {
        const id = `outside.${sid}.${port}-tcp`;
        claim(`${point}:${gatusKey('outside', id)}`, id);
        outside.push({ name: id, group: 'outside', interval: `${interval_s}s`, url: `tcp://${isIP(addr) === 6 ? `[${addr}]` : addr}:${port}`, client: { timeout: '3s' }, conditions: ['[CONNECTED] == false'] });
      }
    }
    list.push(fileOf('config/outside.yaml', outside, errors));
    for (const f of list) for (const e of (parse(f.contents) as { endpoints: Record<string, unknown>[] }).endpoints) {
      const bad = endpointError(e);
      if (bad) errors.push(`${f.path}: ${bad}`);
    }
    files[point] = list;
  }
  return { points, files, checks: rows, deferred, errors };
}
