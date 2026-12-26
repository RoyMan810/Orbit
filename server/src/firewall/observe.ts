// Наблюдаемое и желаемое состояние файрвола серверов (ADR 0005): чтение через скрипт поставщика, правила ролей через хуки firewall.
import { join } from 'node:path';
import { loadRoleSecrets } from '../apply/apply.ts';
import { hookRunOptions, runHook, type FirewallState, type HookFirewallRule, type RunOptions } from '../hooks/runner.ts';
import { READ_TIMEOUT_MS, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { PlanError } from '../plan/plan.ts';
import { buildContext, placedRoles } from '../render/context.ts';
import type { Db } from '../db/index.ts';
import type { Topology } from '../topology/types.ts';
import { desiredRules, type RuleLine } from './desired.ts';
import { closeList, type CloseEntry } from './docker.ts';
import { firewallProvider, providerScript, runScript, TERMINAL } from './host.ts';
import { msg } from '../util.ts';

export interface FirewallDeps {
  client: Pick<StackApi, 'executeTerminal' | 'getVariable'>;
  registry: ModuleRegistry;
  topology: Topology;
  hookOptions?: RunOptions;
  /** Сеанс администратора: ключи с пометкой rotated берутся из файла роли (loadRoleSecrets). */
  fresh?: { db: Db; secretsDir: string };
}

/** Всё, что план и экран знают о файрволе сервера с manage. */
export interface FirewallInfo {
  state: FirewallState | null;
  error: string | null;
  desired: RuleLine[];
  warnings: string[];
  drift: string[];
  /** Причина, по которой шаг файрвола сервера не строится (хук роли не ok). */
  skip: string | null;
  /** Порты Docker, которые должны быть закрыты (close_published). */
  close?: CloseEntry[];
  /** Правила хуков firewall по `${модуль}.${роль}`: нужны мониторингу (firewall_ports в checks). */
  hook_rules?: Record<string, HookFirewallRule[]>;
}


/** Читает состояние UFW: скрипт read.sh поставщика, затем его хук discover. Ошибка = текст, состояние неизвестно. */
export async function observe(d: FirewallDeps, server: string): Promise<{ state: FirewallState | null; error: string | null }> {
  const mod = firewallProvider(d.registry);
  if (!mod?.hooks?.discover) return { state: null, error: 'нет модуля-поставщика файрвола с хуком discover' };
  try {
    const r = await runScript(d.client, d.topology, server, providerScript(d.registry, mod, 'read.sh'), TERMINAL.read, READ_TIMEOUT_MS);
    if (r.exitCode !== 0) return { state: null, error: `чтение состояния не удалось (код ${r.exitCode ?? 'не получен'}): ${r.lines.slice(-3).join(' ')}` };
    const out = await runHook(
      join(d.registry.dirOf(mod.id), mod.hooks.discover),
      { hook: 'discover', module: mod.id, role: '', server, context: null, secrets: {}, observed: r.lines.join('\n') },
      hookRunOptions(mod, d.hookOptions),
    );
    if (out.status === 'fail' || !out.firewall_state) return { state: null, error: out.message ?? 'хук discover не вернул состояние' };
    return { state: out.firewall_state, error: null };
  } catch (e) {
    return { state: null, error: msg(e) };
  }
}

/** Правила хуков firewall всех размещённых ролей сервера. Первая роль, чей хук не ok, останавливает сбор: правила были бы неполными. */
export async function hookRulesOf(d: FirewallDeps, server: string) {
  const rules: Record<string, HookFirewallRule[]> = {};
  const drift: string[] = [];
  for (const p of placedRoles(d.topology, d.registry).filter((x) => x.server.id === server && x.moduleId)) {
    const m = d.registry.get(p.moduleId!)!;
    if (!m.hooks?.firewall) continue;
    try {
      const out = await runHook(
        join(d.registry.dirOf(m.id), m.hooks.firewall),
        { hook: 'firewall', module: m.id, role: p.name, server, context: buildContext(d.topology, d.registry, server, p.name), secrets: await loadRoleSecrets(d.client as StackApi, d.registry, m.id, p.name, undefined, d.fresh) },
        hookRunOptions(m, d.hookOptions),
      );
      if (out.status !== 'ok') return { rules, drift, skip: `хук firewall роли ${p.name} (${m.id}): ${out.message ?? out.status}` };
      rules[`${m.id}.${p.name}`] = out.firewall?.rules ?? [];
      drift.push(...(out.firewall?.drift ?? []));
    } catch (e) {
      return { rules, drift, skip: `хук firewall роли ${p.name} (${m.id}): ${msg(e)}` };
    }
  }
  return { rules, drift, skip: null };
}

/** Серверы с manage (или из `only`): состояние, желаемые правила, замечания. Серверы параллельно. */
export async function collectFirewall(d: FirewallDeps, only?: string[]): Promise<Record<string, FirewallInfo>> {
  const ids = d.topology.servers.map((s) => s.id).filter((id) => d.topology.firewall.per_server?.[id]?.manage && (!only || only.includes(id)));
  const parts = await Promise.all(ids.map(async (id) => ({ id, obs: await observe(d, id), hooks: await hookRulesOf(d, id) })));
  let desired: ReturnType<typeof desiredRules>;
  try {
    desired = desiredRules(d.topology, d.registry, Object.fromEntries(parts.map((p) => [p.id, p.hooks.rules])));
  } catch (e) {
    throw new PlanError(`не удалось вычислить правила файрвола: ${msg(e)}`);
  }
  return Object.fromEntries(parts.map((p) => [p.id, { state: p.obs.state, error: p.obs.error, desired: desired[p.id].rules, warnings: desired[p.id].warnings, drift: p.hooks.drift, skip: p.hooks.skip, close: closeList(d.topology, p.id), hook_rules: p.hooks.rules }]));
}
