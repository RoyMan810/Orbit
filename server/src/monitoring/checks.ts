// Рендер файлов checks ролей (ADR 0006, CR-28 п. 6): шаблон Handlebars -> YAML-список проверок Gatus.
// Только рендер и разбор: сборку каталога Gatus, пороги и запись файлов делает другой код.
import { join } from 'node:path';
import { parse } from 'yaml';
import type { HookFirewallRule } from '../hooks/runner.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { resolvePort } from '../modules/registry.ts';
import { buildContext, placedRoles, type RenderContext } from '../render/context.ts';
import { renderTemplate } from '../render/render.ts';
import type { Topology } from '../topology/types.ts';

export interface CheckDef {
  id: string;
  object: string;
  depends: string[];
  title: string;
  /** Endpoint Gatus без `alerts` и без `name`: их добавляет сборщик каталога. */
  endpoint: Record<string, unknown>;
  module: string;
  role: string;
  server: string;
}

export interface ChecksError {
  module: string;
  role: string;
  server: string;
  message: string;
}

/** Порт `from: any`, доступный снаружи: контекст checks добавляет их списком `firewall_ports`. */
export interface FirewallPort {
  port: number;
  proto: 'tcp' | 'udp';
}
export type ChecksContext = RenderContext & { firewall_ports: FirewallPort[] };

const ID = /^[a-z0-9.-]+$/;
const OBJECT = /^(server:[^:\s]+|service:[^:\s]+:[^:\s.]+\.[^:\s.]+|link:[^:\s]+)$/;
const asObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Проверяет форму одного элемента; возвращает текст ошибки или null. */
function shapeError(it: unknown, i: number): string | null {
  const at = `элемент ${i + 1}`;
  if (!asObject(it)) return `${at}: ожидался объект`;
  if (typeof it.id !== 'string' || !ID.test(it.id)) return `${at}: id должен быть из алфавита [a-z0-9.-]`;
  if (typeof it.object !== 'string' || !OBJECT.test(it.object)) return `${at} (${it.id}): object вне форм server:<id> | service:<server>:<module>.<role> | link:<id>`;
  if (typeof it.title !== 'string' || !it.title) return `${at} (${it.id}): нет title`;
  if (it.depends !== undefined && !(Array.isArray(it.depends) && it.depends.every((d) => typeof d === 'string' && OBJECT.test(d)))) return `${at} (${it.id}): depends должен быть списком объектов`;
  if (!asObject(it.endpoint)) return `${at} (${it.id}): нет endpoint`;
  if ('alerts' in it.endpoint) return `${at} (${it.id}): endpoint не должен содержать alerts, их добавляет Orbit из порогов`;
  return null;
}

/**
 * Проверки всех ролей топологии, у которых есть поле `checks`. Ошибка шаблона или формы одной роли
 * попадает в errors и не мешает остальным. hookRules: правила хуков firewall, как в desiredRules
 * (hookRules[сервер][`${модуль}.${роль}`]); `firewall_ports` берёт из них и из статических правил роли только `from: any`.
 * shortcut: диапазоны портов в firewall_ports не попадают, нужен шаблон с диапазоном: расширить тип.
 */
export function renderChecks(
  topology: Topology,
  registry: ModuleRegistry,
  hookRules: Record<string, Record<string, HookFirewallRule[]>> = {},
): { checks: CheckDef[]; errors: ChecksError[] } {
  const checks: CheckDef[] = [];
  const errors: ChecksError[] = [];
  // id уникален в пределах сервера; одинаковый id на разных серверах допустим только для одной и той же роли (точки мониторинга)
  const owner = new Map<string, { module: string; role: string }>();
  const onServer = new Set<string>();
  for (const p of placedRoles(topology, registry)) {
    const moduleId = p.moduleId;
    if (!moduleId || !p.role.checks) continue;
    const who = { module: moduleId, role: p.name, server: p.server.id };
    const fail = (message: string) => errors.push({ ...who, message: `Проверки ${p.moduleId}/${p.name} на сервере ${p.server.id}: ${message}` });
    try {
      const tag = `${p.moduleId}.${p.name}`;
      const statics = (p.role.firewall ?? []).map((f): HookFirewallRule => ({
        port: resolvePort('port' in f ? f.port : f, p.server.role_config?.[p.name], topology.modules[moduleId]?.config),
        proto: f.proto,
        from: f.from,
      }));
      const firewall_ports = [...statics, ...(hookRules[p.server.id]?.[tag] ?? [])]
        .filter((r): r is HookFirewallRule & { port: number } => r.from === 'any' && typeof r.port === 'number')
        .map((r) => ({ port: r.port, proto: r.proto }));
      const ctx: ChecksContext = { ...buildContext(topology, registry, p.server.id, p.name), firewall_ports };
      const text = renderTemplate(join(registry.dirOf(moduleId), p.role.checks), ctx);
      const list: unknown = parse(text) ?? [];
      if (!Array.isArray(list)) throw new Error('результат шаблона должен быть списком YAML (пустой: [])');
      const bad = list.map(shapeError).find((e) => e);
      if (bad) throw new Error(bad);
      const items = list as { id: string; object: string; depends?: string[]; title: string; endpoint: Record<string, unknown> }[];
      const local = new Set<string>();
      for (const it of items) {
        const o = owner.get(it.id);
        if (local.has(it.id) || onServer.has(`${p.server.id}|${it.id}`)) throw new Error(`id ${it.id} повторяется на сервере ${p.server.id}`);
        if (o && (o.module !== moduleId || o.role !== p.name)) throw new Error(`id ${it.id} уже занят другой ролью (${o.module}/${o.role})`);
        local.add(it.id);
      }
      for (const it of items) {
        owner.set(it.id, { module: moduleId, role: p.name });
        onServer.add(`${p.server.id}|${it.id}`);
        checks.push({ ...who, id: it.id, object: it.object, depends: it.depends ?? [], title: it.title, endpoint: it.endpoint });
      }
    } catch (e) {
      fail((e as Error).message);
    }
  }
  return { checks, errors };
}
