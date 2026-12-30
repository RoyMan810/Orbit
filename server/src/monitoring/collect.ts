// Сбор данных мониторинга для плана: каталог Gatus точек, секреты приёмников, цели пробы, alerter Komodo.
// Асинхронная часть (хуки, Komodo, SQLite); сборка файлов чистая и живёт в gatus.ts.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parse } from 'yaml';
import { loadRoleSecrets } from '../apply/apply.ts';
import type { Db } from '../db/index.ts';
import { hasPreviousHookSecrets } from '../incidents/routes.ts';
import { hookRulesOf } from '../firewall/observe.ts';
import { hookRunOptions, runHook, type HookFirewallRule, type RunOptions } from '../hooks/runner.ts';
import { missingVariable, type AlerterConfig, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { fetchKomodoState, PlanError } from '../plan/plan.ts';
import { buildContext, placedRoles, variableName } from '../render/context.ts';
import type { RenderedFile } from '../render/render.ts';
import type { Topology } from '../topology/types.ts';
import { renderChecks } from './checks.ts';
import { buildCatalog, monitoringPoints, partialFirewall, type Catalog } from './gatus.ts';
import type { FirewallInfo } from '../firewall/observe.ts';
import { readHookRotation } from '../secrets/state.ts';
import { msg } from '../util.ts';

export const KOMODO_HOOK_VARIABLE = 'ORBIT_HOOK_KOMODO';
export const ALERTER_NAME = 'orbit';
export const ALERT_TYPES = ['ServerUnreachable', 'ServerCpu', 'ServerMem', 'ServerDisk', 'StackStateChange', 'ContainerStateChange'];

export interface MonitoringInfo {
  catalog: Catalog;
  /** Имя стека точки -> дополнительные файлы каталога Gatus. */
  files: Record<string, RenderedFile[]>;
  warnings: string[];
  /** Сервер для шагов, не привязанных к стеку (контроллер). */
  server: string;
  secrets: {
    /** Секреты приёмников: create = Variable нет, её создаёт Orbit; иначе значение уже есть и в hook_secrets пишется только хеш. */
    hooks: { source: 'gatus' | 'komodo'; variable: string; create: boolean; rotate?: boolean }[];
    /** Variables с целями пробы, которые нужно записать. */
    targets: string[];
    /** Что изменится, без значений. */
    notes: string[];
  };
  /** Значения Variables целей пробы (содержат subscription_url). Только в памяти: в план, журнал и лог не попадают. */
  values: Record<string, string>;
  /** Стеки, которым нужен принудительный деплой после записи Variables (смена целей пробы или секрета приёмника). */
  redeploy: string[];
  alerter: { action: 'create' | 'update' | null; config: AlerterConfig; before?: AlerterConfig };
}

export interface CollectDeps {
  db: Db;
  client: StackApi;
  registry: ModuleRegistry;
  topology: Topology;
  firewall?: Record<string, FirewallInfo>;
  hookOptions?: RunOptions;
  /** Каталог секретов контроллера: сверка файлов секретов ролей для фоновых проверок. */
  secretsDir?: string;
}

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const b64 = (x: unknown) => Buffer.from(JSON.stringify(x), 'utf8').toString('base64');

interface ProbeTarget { link: string; subscription_url: string; entry_address: string; expected_exit_ip: string; depends?: string[] }

/** Имена проверок в нынешних config/outside.yaml точек. */
async function currentOutside(client: StackApi, points: string[]): Promise<Record<string, string[]>> {
  const { stacks } = await fetchKomodoState(client, points.map((p) => `${p}-monitoring`));
  return Object.fromEntries(points.map((p) => {
    const text = stacks[`${p}-monitoring`]?.info?.remote_contents?.find((c) => c.path.endsWith('config/outside.yaml'))?.contents;
    try {
      return [p, ((parse(text ?? '') as { endpoints?: { name: string }[] } | null)?.endpoints ?? []).map((e) => String(e.name))];
    } catch {
      return [p, []]; // файл испорчен: сохранять нечего
    }
  }));
}

export async function collectMonitoring(d: CollectDeps): Promise<MonitoringInfo | null | undefined> {
  const { db, client, registry, topology: t } = d;
  const fresh = d.secretsDir ? { db, secretsDir: d.secretsDir } : undefined;
  const points = monitoringPoints(t, registry);
  const placed = placedRoles(t, registry);
  // роль monitoring без стека (фикстуры, модуль не подключён): мониторинга Orbit нет
  const roleOf = (server: string) => placed.find((p) => p.server.id === server && p.name === 'monitoring' && p.moduleId && p.role.stack);
  // точек нет: мониторинга в топологии нет (null, строки checks убираются); точки есть, но собрать нечем: undefined, checks не трогаются
  if (!points.length) return null;
  if (!points.every((p) => roleOf(p))) return undefined;
  const moduleId = roleOf(points[0])!.moduleId!;
  const mon = registry.get(moduleId)?.monitoring;
  if (!mon?.hook_secret) return undefined; // манифест без поля monitoring: имён секретов нет
  // стеки, роли которых получают core-секрет `secret` модуля: им после смены значения нужен принудительный деплой (по файлам стека смена Variable не видна)
  const stacksOf = (secret: string) => placed.filter((p) => p.moduleId === moduleId && p.role.stack?.core_secrets?.includes(secret)).map((p) => `${p.server.id}-${p.name}`);
  // ожидающие передеплой: шаг secrets уже записал Variables, а deploy не дошёл; иначе cur === next и стек навсегда остался бы со старыми значениями
  const redeploy = new Set((db.prepare('SELECT stack FROM pending_redeploy').all() as { stack: string }[]).map((r) => r.stack));
  const warnings: string[] = [];

  // 1. правила хуков firewall: нужны шаблонам checks (firewall_ports)
  const hookRules: Record<string, Record<string, HookFirewallRule[]>> = {};
  for (const sid of new Set(placed.filter((p) => p.role.checks).map((p) => p.server.id))) {
    const known = d.firewall?.[sid]?.hook_rules;
    if (known) hookRules[sid] = known;
    else {
      const r = await hookRulesOf({ client, registry, topology: t, hookOptions: d.hookOptions, fresh }, sid);
      hookRules[sid] = r.rules;
      if (r.skip) warnings.push(`проверки портов сервера ${sid} могут быть неполными: ${r.skip}`);
    }
  }
  const rendered = renderChecks(t, registry, hookRules);
  warnings.push(...rendered.errors.map((e) => e.message));

  // цели пробы от хука checks (панель отдаёт их один раз)
  let fromHook: ProbeTarget[] | undefined;
  const skipped = new Map<string, string>();
  if (t.links.length) {
    for (const p of placed.filter((x) => x.moduleId && registry.get(x.moduleId)?.hooks?.checks && x.role.stack)) {
      const m = registry.get(p.moduleId!)!;
      try {
        const out = await runHook(
          join(registry.dirOf(m.id), m.hooks!.checks!),
          { hook: 'checks', module: m.id, role: p.name, server: p.server.id, context: buildContext(t, registry, p.server.id, p.name), secrets: await loadRoleSecrets(client, registry, m.id, p.name, undefined, fresh) },
          hookRunOptions(m, d.hookOptions),
        );
        if (out.status !== 'fail') for (const x of out.checks?.probe_skipped ?? []) skipped.set(x.link, x.reason);
        if (out.status !== 'fail' && out.checks?.probe_targets) fromHook = [...(fromHook ?? []), ...out.checks.probe_targets];
      } catch (e) {
        warnings.push(`цели пробы: хук checks роли ${p.name} (${m.id}) на ${p.server.id}: ${msg(e)}`);
      }
    }
  }

  const linkDepends = Object.fromEntries((fromHook ?? []).filter((x) => x.depends?.length).map((x) => [x.link, x.depends!]));

  // 2. каталог Gatus: пороги из таблицы checks, пока по проверке открыт инцидент
  const applied = Object.fromEntries(
    (db.prepare("SELECT id, failure_threshold AS f, success_threshold AS s FROM checks WHERE source = 'gatus'").all() as { id: string; f: number; s: number }[]).map((r) => [r.id, { failure: r.f, success: r.s }]),
  );
  const open = new Set(
    (db.prepare("SELECT DISTINCT s.check_id AS id FROM incident_signals s JOIN incidents i ON i.id = s.incident_id WHERE i.state = 'open' AND s.role IN ('cause', 'member')").all() as { id: string }[]).map((r) => r.id),
  );
  const previousOutside = Object.values(d.firewall ?? {}).some(partialFirewall) ? await currentOutside(client, points) : undefined;
  const catalog = buildCatalog({ topology: t, registry, checks: rendered.checks, firewall: d.firewall, previousOutside, applied, open, linkDepends });
  if (catalog.errors.length) throw new PlanError(`Конфигурация Gatus не прошла проверку, файлы не записываются: ${catalog.errors.join('; ')}`);
  warnings.push(...catalog.deferred.map((id) => `Порог проверки ${id} отложен: по ней открыт инцидент, смена порога при открытом алерте потеряла бы закрытие. Применится после закрытия`));

  // 3. секреты приёмников
  const valueOf = async (name: string): Promise<string | null> => {
    try {
      return (await client.getVariable(name)).value;
    } catch (e) {
      if (missingVariable(e)) return null;
      throw e;
    }
  };
  const notes: string[] = [];
  const hooks: MonitoringInfo['secrets']['hooks'] = [];
  for (const [source, variable] of [['gatus', variableName(moduleId, mon.hook_secret)], ['komodo', KOMODO_HOOK_VARIABLE]] as const) {
    const value = await valueOf(variable);
    const row = db.prepare('SELECT sha256 FROM hook_secrets WHERE source = ?').get(source) as { sha256: string } | undefined;
    const rotating = source === 'gatus' ? readHookRotation(db) : null;
    if (rotating === 'create') {
      hooks.push({ source, variable, create: true, rotate: true });
      stacksOf(mon.hook_secret).forEach((x) => redeploy.add(x));
      notes.push(`сменить секрет приёмника ${source} (Variable ${variable})`);
    } else if (value === null) {
      hooks.push({ source, variable, create: true });
      // новый секрет приёмника Gatus: стеки точек (в том числе Gatus контроллера) перечитывают env только при пересоздании
      if (source === 'gatus') stacksOf(mon.hook_secret).forEach((x) => redeploy.add(x));
      notes.push(`создать секрет приёмника ${source} (Variable ${variable})`);
    } else if (row?.sha256 !== sha(value)) {
      // Variable есть, а хеша нет (например, потеряна БД Orbit): значение уже работает в стеках, Orbit принимает его, а не заменяет
      hooks.push({ source, variable, create: false });
      notes.push(`принять существующий секрет приёмника ${source} (Variable ${variable}), хеш в хранилище Orbit`);
    } else if (source === 'komodo' ? hasPreviousHookSecrets(db, source) : rotating === 'deploy' && !stacksOf(mon.hook_secret).some((x) => redeploy.has(x))) {
      // получатели уже на новом, а прежний хеш ещё принимается: шаг нужен, чтобы применение его убрало
      hooks.push({ source, variable, create: false });
      notes.push(`убрать прежний секрет приёмника ${source}`);
    }
  }

  // 4. цели пробы
  const values: Record<string, string> = {};
  const targets: string[] = [];
  const addr = (id: string) => t.servers.find((s) => s.id === id)?.address ?? null;
  const links = [...t.links].sort((a, b) => (a.id < b.id ? -1 : 1));
  if (fromHook === undefined && t.links.length) warnings.push('цели пробы не получены от панели, прежние сохранены, сигналы связей могут быть устаревшими');
  // Прежние цели не затираются: связь, для которой хук цель не отдал (панель недоступна, подписки нет), сохраняет прежнюю запись из Variable.
  const c2 = (cur: string | null): unknown[] | undefined => {
    if (!t.links.length) return [];
    let prev: { link: string; skip?: string }[] = [];
    try {
      prev = cur ? (JSON.parse(Buffer.from(cur, 'base64').toString('utf8')) as { link: string; skip?: string }[]) : [];
    } catch {
      // прежнее значение не разобрано: сохранять нечего
    }
    if (fromHook === undefined && !prev.length) return undefined;
    return links.flatMap((l) => {
      const skip = skipped.get(l.id);
      if (skip) return [{ link: l.id, from: l.from, protocol: l.outbound, skip }];
      const h = fromHook?.find((x) => x.link === l.id);
      // хук ответил без пропуска: прежняя причина пропуска устарела
      if (!h) return prev.filter((p) => p.link === l.id && !(p.skip && fromHook));
      return [{ link: l.id, from: l.from, protocol: l.outbound, entry_address: h.entry_address, ...(addr(l.to) ? { bridge_host: addr(l.to) } : {}), bridge_port: l.bridge_port, subscription_url: h.subscription_url, expected_exit_ip: h.expected_exit_ip }];
    });
  };
  const c1 = links.flatMap((l) => (addr(l.to) ? [{ link: l.id, from: l.from, protocol: l.outbound, bridge_host: addr(l.to), bridge_port: l.bridge_port }] : []));
  // какие core-секреты это цели пробы и чьи: у ролей с placement link-from цели ноды-входа (C1, без подписки), у остальных цели точки (C2)
  const wanted: { secret: string; variable: string; make: (cur: string | null) => unknown[] | undefined; label: string }[] = [];
  for (const secret of mon.probe_targets ?? []) {
    const roles = placed.filter((p) => p.moduleId === moduleId && p.role.stack?.core_secrets?.includes(secret));
    if (!roles.length) continue;
    const entry = roles[0].role.placement === 'link-from';
    wanted.push({ secret, variable: variableName(moduleId, secret), make: entry ? () => c1 : c2, label: entry ? 'C1 (ноды-входы)' : 'C2 (точки)' });
  }
  for (const { secret, variable, make, label } of wanted) {
    const cur = await valueOf(variable);
    const list = make(cur);
    if (list === undefined) {
      if (t.links.length) warnings.push(`цели пробы ${label} не получены от панели, прежние сохранены`);
      if (cur === null) { values[variable] = b64([]); targets.push(variable); stacksOf(secret).forEach((x) => redeploy.add(x)); }
      continue;
    }
    const next = b64(list);
    if (cur === next) continue;
    values[variable] = next;
    targets.push(variable);
    stacksOf(secret).forEach((x) => redeploy.add(x));
    notes.push(`цели пробы ${label} изменены: связей ${(list as unknown[]).length} (значения не показываются)`);
  }

  // 5. alerter Komodo
  const domain = t.domains.controller;
  const config: AlerterConfig = { enabled: true, endpoint: { type: 'Custom', params: { url: `https://${domain}/hooks/komodo/[[${KOMODO_HOOK_VARIABLE}]]` } }, alert_types: ALERT_TYPES };
  const alerter: MonitoringInfo['alerter'] = { action: null, config };
  if (!domain) warnings.push('alerter Komodo не настроен: не задан домен controller');
  else if (!client.listAlerters || !client.getAlerter) warnings.push('alerter Komodo не настроен: клиент Komodo без методов alerter');
  else {
    try {
      if (!(await client.listAlerters()).some((a) => a.name === ALERTER_NAME)) alerter.action = 'create';
      else {
        const cur = (await client.getAlerter(ALERTER_NAME)).config ?? {};
        const same = cur.enabled === true && cur.endpoint?.type === 'Custom' && cur.endpoint.params?.url === config.endpoint!.params.url && JSON.stringify([...(cur.alert_types ?? [])].sort()) === JSON.stringify([...ALERT_TYPES].sort());
        if (!same) Object.assign(alerter, { action: 'update', before: cur });
      }
    } catch (e) {
      warnings.push(`alerter Komodo не прочитан, шаг пропущен: ${msg(e)}`);
    }
  }

  const files = Object.fromEntries(points.map((p) => [`${p}-monitoring`, catalog.files[p]]));
  const server = t.servers.find((s) => s.roles.includes('controller'))?.id ?? points[0];
  return { catalog, files, warnings, server, secrets: { hooks, targets, notes }, values, alerter, redeploy: [...redeploy] };
}
