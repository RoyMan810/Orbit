// Планировщик мониторинга: раз в monitoring.interval_seconds и при старте
// (а) statuses Gatus каждой точки -> reconcileGatus, (б) ListAlerts + ListStacks -> reconcileKomodo,
// (в) хук checks модулей -> сигналы Orbit, (г) tick (окна, уведомления). Недоступный источник даёт «неизвестно», а не «ок».
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { hookRunOptions, runHook, type HookOutput, type RunOptions } from '../hooks/runner.ts';
import { ctxFromDb } from '../incidents/routes.ts';
import { forgetOk, monitoringState, pruneOrbit, reconcileGatus, reconcileKomodo, recordOrbit, recordOrbitUnknown, tick, type KomodoAlert, type StackInfo } from '../incidents/engine.ts';
import { KomodoClient, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { buildContext, placedRoles } from '../render/context.ts';
import { appliedTopology, type Topology } from '../topology/types.ts';
import { isMasked, readRoleSecrets } from './role-secrets.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { noteObserved, PROBE_SKIPPED } from './state.ts';
import { fetchStatuses, setPointStatuses } from './statuses.ts';
import { msg } from '../util.ts';

const FIRST_RUN_MS = 5_000;
const MAX_ALERT_PAGES = 50;

export type MonitorClient = Pick<KomodoClient, 'executeTerminal' | 'listStacks' | 'listAlerts' | 'listServers'> & Pick<StackApi, 'getVariable'>;
interface Logger {
  warn(o: object, m: string): void;
  error(o: object, m: string): void;
}
export interface MonitoringOptions {
  db: Db;
  config: Pick<Config, 'secretsDir' | 'komodoUrl'>;
  registry: ModuleRegistry;
  log: Logger;
  /** По умолчанию клиент Komodo с ключом из secrets/komodo-service.json. */
  makeClient?: (key: { key: string; secret: string }) => MonitorClient;
  /** Секреты роли для хука checks; по умолчанию файл roles/<сервер>.<модуль>.<роль>.json каталога секретов (его пишет применение). null: файла нет, хук не запускается. */
  loadSecrets?: (client: MonitorClient, moduleId: string, role: string, server: string) => Promise<Record<string, string> | null>;
  hook?: RunOptions;
  now?: () => Date;
  firstRunMs?: number;
  /** Интервал вместо monitoring.interval_seconds (тесты). */
  intervalMs?: number;
}


async function readKey(dir: string): Promise<{ key: string; secret: string } | null> {
  const k = await readFile(join(dir, 'komodo-service.json'), 'utf8').then((t) => JSON.parse(t) as { key?: string; secret?: string }, () => null);
  return k?.key && k.secret ? { key: k.key, secret: k.secret } : null;
}

/** Открытые тревоги Komodo (resolved:false), постранично. null: источник недоступен. */
async function openAlerts(c: MonitorClient, o: MonitoringOptions): Promise<KomodoAlert[] | null> {
  try {
    const out: KomodoAlert[] = [];
    for (let page: number | null = 0, n = 0; page !== null && page !== undefined; n++) {
      if (n >= MAX_ALERT_PAGES) throw new Error('слишком много страниц ListAlerts');
      const r = await c.listAlerts({ resolved: false }, page);
      out.push(...(r.alerts as KomodoAlert[]));
      page = r.next_page ?? null;
    }
    return out;
  } catch (e) {
    o.log.error({ err: msg(e) }, 'мониторинг: ListAlerts недоступен');
    return null;
  }
}

/**
 * Состояния стеков; null: недоступны. Стек без проекта compose (project_missing) пропускается: его могли ещё не деплоить,
 * и «нет проекта» не отказ службы; прежнее «ок» такого стека сверка переводит в «неизвестно».
 */
async function stackStates(c: MonitorClient, o: MonitoringOptions): Promise<StackInfo[] | null> {
  try {
    return (await c.listStacks()).flatMap((s) =>
      s.info?.state && s.info.server_name && !s.info.project_missing ? [{ server: s.info.server_name, stack: s.name, state: s.info.state }] : []);
  } catch (e) {
    o.log.error({ err: msg(e) }, 'мониторинг: ListStacks недоступен');
    return null;
  }
}

/** Серверы, за которыми Komodo следит: на связи или недоступны. Не ответил: никого. */
async function watchedServers(c: MonitorClient, o: MonitoringOptions): Promise<Set<string>> {
  try {
    return new Set((await c.listServers()).filter((s) => s.info?.state === 'Ok' || s.info?.state === 'NotOk').map((s) => s.name));
  } catch (e) {
    o.log.error({ err: msg(e) }, 'мониторинг: ListServers недоступен');
    return new Set();
  }
}

/** Сигналы хука checks размещённых ролей (remnawave: один результат с роли panel, остальные роли отдают пустой). */
async function hookSignals(c: MonitorClient, o: MonitoringOptions, t: Topology) {
  const out: NonNullable<NonNullable<HookOutput['checks']>['signals']> = [];
  // без fallback на Variables: служебному пользователю они приходят маской, хук получил бы 401 и выдал ложный отказ
  const load = o.loadSecrets ?? ((_cl, m, r, sv) => readRoleSecrets(o.config.secretsDir, sv, m, r, o.registry.get(m)?.roles[r]?.checks_secrets ?? []));
  const noSecrets: string[] = [];
  // полный цикл: каждый хук checks выполнен и ответил ok; только тогда отсутствие сигнала значит, что проверки больше нет
  let complete = true;
  const skipped: Record<string, string> = {};
  for (const p of placedRoles(t, o.registry)) {
    const m = p.moduleId ? o.registry.get(p.moduleId) : undefined;
    if (!m?.hooks?.checks || !p.role.stack) continue;
    try {
      const secrets = await load(c, m.id, p.name, p.server.id);
      if (!secrets) {
        complete = false;
        noSecrets.push(`service:${p.server.id}:${m.id}.${p.name}`);
        continue;
      }
      // служебный пользователь видит секреты маской: хук с ней получил бы 401 и выдал ложный отказ
      if (Object.values(secrets).some(isMasked)) {
        complete = false;
        o.log.warn({ module: m.id, role: p.name }, 'мониторинг: хук checks пропущен, секрет роли недоступен служебному пользователю (маска)');
        continue;
      }
      const res = await runHook(
        join(o.registry.dirOf(m.id), m.hooks.checks),
        { hook: 'checks', module: m.id, role: p.name, server: p.server.id, context: buildContext(t, o.registry, p.server.id, p.name), secrets },
        hookRunOptions(m, o.hook),
      );
      if (res.status === 'fail') complete = false;
      if (res.status === 'fail') o.log.warn({ module: m.id, role: p.name }, `мониторинг: хук checks отказал: ${res.message ?? ''}`);
      out.push(...(res.checks?.signals ?? []));
      for (const x of res.checks?.probe_skipped ?? []) skipped[x.link] = x.reason;
    } catch (e) {
      complete = false;
      o.log.warn({ module: m.id, role: p.name, err: msg(e) }, 'мониторинг: хук checks не выполнен');
    }
  }
  // неполный цикл не доказывает, что прежняя причина ушла
  setSetting(o.db, PROBE_SKIPPED, JSON.stringify(complete ? skipped : { ...JSON.parse(getSetting(o.db, PROBE_SKIPPED) ?? '{}') as object, ...skipped }));
  return { signals: out, noSecrets, complete };
}

/** Один цикл. Исключения наружу не выходят: сбой источника отражается в сигналах, остальное продолжается. */
export async function monitorOnce(o: MonitoringOptions): Promise<void> {
  try {
    const applied = appliedTopology(o.db);
    if (!applied) return;
    const key = await readKey(o.config.secretsDir);
    if (!key) {
      o.log.warn({}, 'мониторинг: нет ключа служебного пользователя (komodo-service.json)');
      forgetOk(o.db, ctxFromDb(o.db, o.registry, o.now?.()));
      return;
    }
    const client = (o.makeClient ?? ((k) => new KomodoClient({ baseUrl: o.config.komodoUrl, auth: { type: 'apiKey', apiKey: k.key, apiSecret: k.secret } })))(key);
    const now = o.now ?? (() => new Date());
    const points = ctxFromDb(o.db, o.registry, now()).points;

    // (а) точки параллельно: недоступная не останавливает остальных
    const fetched = await Promise.all(points.map(async (point) => {
      try {
        return { point, statuses: await fetchStatuses(client, applied, point, o.registry) };
      } catch (e) {
        o.log.error({ point, err: msg(e) }, 'мониторинг: точка недоступна');
        return { point, statuses: null };
      }
    }));
    for (const f of fetched) {
      setPointStatuses(f.point, f.statuses, now().getTime());
      reconcileGatus(o.db, ctxFromDb(o.db, o.registry, now()), f.point, f.statuses);
    }
    // (б) Komodo; тревоги последними: пока читали бы остальное, их успел бы изменить вебхук
    const [stacks, watched, alerts] = [await stackStates(client, o), await watchedServers(client, o), await openAlerts(client, o)];
    reconcileKomodo(o.db, ctxFromDb(o.db, o.registry, now()), alerts, stacks);
    // (в) хуки checks
    const hooks = await hookSignals(client, o, applied);
    for (const object of hooks.noSecrets) recordOrbitUnknown(o.db, ctxFromDb(o.db, o.registry, now()), object, 'секреты фоновых проверок ещё не записаны: примените план');
    for (const s of hooks.signals) {
      try {
        recordOrbit(o.db, ctxFromDb(o.db, o.registry, now()), s);
      } catch (e) {
        o.log.warn({ check: s.id, err: msg(e) }, 'мониторинг: сигнал хука не записан');
      }
    }
    // чистка по полноте ответа хуков (secrets, status fail, исключение), а не по ok сигналов: сигнал в отказе остаётся в keep
    if (hooks.complete) pruneOrbit(o.db, ctxFromDb(o.db, o.registry, now()), new Set(hooks.signals.map((s) => s.id)));
    // (г)
    const ctx = ctxFromDb(o.db, o.registry, now());
    tick(o.db, ctx);
    const checks = monitoringState(o.db, ctx).checks;
    const unknown = checks.filter((c) => c.state === 'unknown').map((c) => c.object);
    // о недоступном сервере сообщает Komodo, но за отключённым не следит и тревоги по нему закрывает; если о сервисе сервера данных нет, то и о дне сервера сказать нечего
    const servers = alerts ? applied.servers.map((s) => s.id).filter((id) => watched.has(id) && !unknown.some((x) => x === `server:${id}` || x.startsWith(`service:${id}:`))) : [];
    noteObserved(o.db, ctx, [...servers.map((id) => `server:${id}`), ...checks.map((c) => c.object).filter((x) => x.startsWith('link:') && !unknown.includes(x))]);
  } catch (e) {
    o.log.error({ err: msg(e) }, 'мониторинг: сбой цикла');
  }
}

/** Пауза до следующего цикла: шаг от старта предыдущего; цикл длиннее интервала: следующий сразу после него (без наложения). */
export const nextDelay = (startedMs: number, intervalMs: number, nowMs: number): number => Math.max(0, startedMs + intervalMs - nowMs);

/** Цепочка таймеров: следующий цикл ставится после завершения предыдущего, наложения нет. Первый запуск через несколько секунд после старта. */
export function startMonitoring(o: MonitoringOptions): { stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const intervalMs = () => o.intervalMs ?? ctxFromDb(o.db, o.registry).defaults.interval_s * 1000;
  const run = async () => {
    const started = Date.now();
    await monitorOnce(o);
    if (stopped) return;
    // шаг от старта цикла: длинный цикл не растягивает период; не успели за интервал: следующий сразу после этого, без наложения
    timer = setTimeout(() => void run(), nextDelay(started, intervalMs(), Date.now()));
    timer.unref();
  };
  timer = setTimeout(() => void run(), o.firstRunMs ?? FIRST_RUN_MS);
  timer.unref();
  return { stop() { stopped = true; clearTimeout(timer); } };
}
