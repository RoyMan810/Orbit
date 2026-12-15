// Желаемые правила файрвола и различия с наблюдаемыми (CR-25). Чистые функции: UFW и сеть здесь не нужны.
import type { FirewallFrom, HookFirewallRule, ObservedRule, PortOrRange } from '../hooks/runner.ts';
import { resolvePort, type ModuleRegistry } from '../modules/registry.ts';
import { placedRoles } from '../render/context.ts';
import { sshPort, sshSources } from '../topology/validate.ts';
import type { Topology } from '../topology/types.ts';

export interface RuleLine {
  port: PortOrRange;
  proto: 'tcp' | 'udp';
  /** null = с любого адреса. */
  from: string | null;
  /** Метка без префикса orbit:. */
  tag: string;
}
export const ORBIT_PREFIX = 'orbit:';

export interface ServerRules {
  rules: RuleLine[];
  warnings: string[];
}

const portText = (p: PortOrRange) => (typeof p === 'number' ? String(p) : `${p[0]}:${p[1]}`);
const ruleKey = (r: { port: PortOrRange; proto: string; from: string | null }) => `${portText(r.port)}/${r.proto}/${r.from ?? 'any'}`;

/** Желаемые правила серверов с manage: SSH первым, затем правила ролей (статические и от хуков firewall). Хуки: hookRules[сервер][`${модуль}.${роль}`]. */
export function desiredRules(t: Topology, registry: ModuleRegistry, hookRules: Record<string, Record<string, HookFirewallRule[]>> = {}): Record<string, ServerRules> {
  const placed = placedRoles(t, registry);
  const out: Record<string, ServerRules> = {};
  for (const s of t.servers) {
    if (!t.firewall.per_server?.[s.id]?.manage) continue;
    const rules: RuleLine[] = [];
    const warnings: string[] = [];
    const seen = new Set<string>();
    const push = (r: RuleLine) => {
      if (!seen.has(ruleKey(r))) {
        seen.add(ruleKey(r));
        rules.push(r);
      }
    };
    /** Адреса других серверов (без пустых) по условию. */
    const addrsOf = (pick: (x: Topology['servers'][number]) => boolean) => t.servers.filter((x) => x.id !== s.id && pick(x)).flatMap((x) => (x.address ? [x.address] : []));
    const expand = (from: FirewallFrom, what: string): (string | null)[] => {
      if (from === 'any') return [null];
      const [res, label] =
        from === 'admin' ? [t.firewall.admin_allow_from, 'admin']
        : from === 'managed' ? [addrsOf(() => true), 'managed']
        : from.startsWith('role:') ? [addrsOf((x) => x.roles.includes(from.slice(5))), `серверов с ролью ${from.slice(5)}`]
        : [addrsOf((x) => x.id === from.slice(7)), `сервера "${from.slice(7)}"`];
      if (res.length === 0) warnings.push(`нет адресов источника (${label}) для правила ${what}`);
      return res;
    };

    const sshSrc = sshSources(t, s.id);
    if (sshSrc.length === 0) warnings.push('не заданы источники SSH');
    for (const from of sshSrc) push({ port: sshPort(t, s.id), proto: 'tcp', from, tag: 'ssh' });

    for (const p of placed.filter((x) => x.server.id === s.id)) {
      const tag = `${p.moduleId ?? 'core'}.${p.name}`;
      const decls: HookFirewallRule[] = (p.role.firewall ?? []).map((f) => ({
        port: resolvePort('port' in f ? f.port : f, s.role_config?.[p.name], p.moduleId ? t.modules[p.moduleId]?.config : undefined),
        proto: f.proto,
        from: f.from,
      }));
      for (const f of [...decls, ...(hookRules[s.id]?.[tag] ?? [])]) {
        for (const from of expand(f.from, `${portText(f.port)}/${f.proto}`)) push({ port: f.port, proto: f.proto, from, tag });
      }
    }
    out[s.id] = { rules, warnings };
  }
  return out;
}

/** Различия: add = желаемые, которых нет; remove = наблюдаемые с меткой orbit:, которых нет в желаемом. Чужие правила (без метки) не трогаются. */
export function diffRules(desired: RuleLine[], observed: ObservedRule[]): { add: RuleLine[]; remove: ObservedRule[] } {
  const tagOf = (o: ObservedRule) => o.comment!.slice(ORBIT_PREFIX.length);
  const key = (r: { port: PortOrRange; proto: string; from: string | null }, tag: string) => `${ruleKey(r)}/${tag}`;
  const mine = observed.filter((o) => o.comment?.startsWith(ORBIT_PREFIX));
  const have = new Set(mine.map((o) => key(o, tagOf(o))));
  const want = new Set(desired.map((d) => key(d, d.tag)));
  return { add: desired.filter((d) => !have.has(key(d, d.tag))), remove: mine.filter((o) => !want.has(key(o, tagOf(o)))) };
}
