// Желаемые правила файрвола и различия с наблюдаемыми (CR-25). Чистые функции: UFW и сеть здесь не нужны.
import { isIP } from 'node:net';
import type { FirewallFrom, HookFirewallRule, ObservedRule, PortOrRange } from '../hooks/runner.ts';
import { resolvePort, type ModuleRegistry } from '../modules/registry.ts';
import { effectiveRoles, placedRoles } from '../render/context.ts';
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

/** Канон адреса как его печатает ufw: без /32 и /128, биты хоста CIDR обнулены, IPv6 сжат в нижнем регистре. null: не IP. */
export function canonAddr(a: string): string | null {
  const [ip, len, extra] = a.split('/');
  const v = isIP(ip);
  // зона (fe80::1%eth0) в правиле ufw невозможна
  if (v === 0 || ip.includes('%') || extra !== undefined || (len !== undefined && !/^\d{1,3}$/.test(len))) return null;
  const total = v === 4 ? 32 : 128;
  const bits = len === undefined ? total : Number(len);
  if (bits > total) return null;
  let n: bigint;
  if (v === 4) n = ip.split('.').reduce((acc, o) => (acc << 8n) | BigInt(o), 0n);
  else {
    // раскрыть «::» в восемь групп; встроенный IPv4 в хвосте не поддержан (shortcut: форма ufw для него не проверена)
    const [h, t] = ip.split('::');
    const head = h ? h.split(':') : [];
    const tail = t ? t.split(':') : [];
    const groups = t === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
    if (groups.length !== 8 || groups.some((g) => g.includes('.'))) return null;
    n = groups.reduce((acc, g) => (acc << 16n) | BigInt(`0x${g}`), 0n);
  }
  n &= ((1n << BigInt(total)) - 1n) ^ ((1n << BigInt(total - bits)) - 1n);
  let text: string;
  if (v === 4) text = [24n, 16n, 8n, 0n].map((sh) => (n >> sh) & 255n).join('.');
  else {
    const g = Array.from({ length: 8 }, (_, i) => ((n >> BigInt((7 - i) * 16)) & 0xffffn).toString(16)).join(':');
    // URL сжимает IPv6 по RFC 5952, как ufw
    text = new URL(`http://[${g}]`).hostname.slice(1, -1);
  }
  return bits === total ? text : `${text}/${bits}`;
}

/** Источник правила: канон ufw; подсеть /0 это «с любого адреса» (null), ufw печатает такое правило без from. */
export function ruleSource(a: string): string | null {
  const c = canonAddr(a) ?? a;
  return c.endsWith('/0') ? null : c;
}

const portText = (p: PortOrRange) => (typeof p === 'number' ? String(p) : `${p[0]}:${p[1]}`);
export const ruleKey = (r: { port: PortOrRange; proto: string; from: string | null }) => `${portText(r.port)}/${r.proto}/${r.from ?? 'any'}`;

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
    /** Адреса других серверов по условию в каноне ufw; не-IP и серверы без адреса дают warnings. */
    const addrsOf = (pick: (x: Topology['servers'][number]) => boolean, what: string, warnNoAddr: boolean) =>
      t.servers.filter((x) => x.id !== s.id && pick(x)).flatMap((x) => {
        if (!x.address) {
          if (warnNoAddr) warnings.push(`у сервера ${x.id} нет адреса: он выпал из источников правила ${what}, его агент может потерять доступ`);
          return [];
        }
        const c = canonAddr(x.address);
        if (!c) warnings.push(`адрес сервера ${x.id} не IP, правило ${what} для него не создано`);
        return c ? [c] : [];
      });
    /** Адрес выхода связи: expected_exit_ip, если задан (реальный внешний IP выхода), иначе address сервера. */
    const linkExits = (what: string): string[] =>
      [...new Set(t.links.filter((l) => l.to !== s.id).flatMap((l) => {
        const addr = l.expected_exit_ip || t.servers.find((x) => x.id === l.to)?.address;
        if (!addr) { warnings.push(`у выхода связи ${l.id} нет адреса: он выпал из источников правила ${what}`); return []; }
        const c = canonAddr(addr);
        if (!c) warnings.push(`адрес выхода связи ${l.id} не IP, правило ${what} для него не создано`);
        return c ? [c] : [];
      }))];
    const expand = (from: FirewallFrom, what: string, skipNoAddr = false): (string | null)[] => {
      if (from === 'any') return [null];
      const [res, label] =
        from === 'admin' ? [t.firewall.admin_allow_from.map(ruleSource), 'admin']
        : from === 'managed' ? [addrsOf(() => true, what, true), 'managed']
        : from.startsWith('role:') ? [addrsOf((x) => effectiveRoles(t, registry, x).includes(from.slice(5)), what, !skipNoAddr), `серверов с ролью ${from.slice(5)}`]
        : from === 'link-exit' ? [linkExits(what), 'выходов связей']
        : [addrsOf((x) => x.id === from.slice(7), what, false), `сервера "${from.slice(7)}"`];
      if (res.length === 0 && skipNoAddr) return res; // ни у одной точки нет адреса: правила нет, без предупреждения
      if (res.length === 0) warnings.push(`нет адресов источника (${label}) для правила ${what}`);
      return res;
    };

    const sshSrc = sshSources(t, s.id);
    if (sshSrc.length === 0) warnings.push('не заданы источники SSH');
    for (const from of sshSrc) push({ port: sshPort(t, s.id), proto: 'tcp', from: ruleSource(from), tag: 'ssh' });

    for (const p of placed.filter((x) => x.server.id === s.id)) {
      const tag = `${p.moduleId ?? 'core'}.${p.name}`;
      const decls: (HookFirewallRule & { skip?: boolean })[] = (p.role.firewall ?? []).map((f) => ({
        skip: f.skip_without_address,
        port: resolvePort('port' in f ? f.port : f, s.role_config?.[p.name], p.moduleId ? t.modules[p.moduleId]?.config : undefined),
        proto: f.proto,
        from: f.from,
      }));
      for (const f of [...decls, ...(hookRules[s.id]?.[tag] ?? [])]) {
        for (const from of expand(f.from, `${portText(f.port)}/${f.proto}`, 'skip' in f && f.skip === true)) push({ port: f.port, proto: f.proto, from, tag });
      }
    }
    out[s.id] = { rules, warnings };
  }
  return out;
}

/** ufw с IPV6=no отвергает правило с адресом IPv6, и всё применение откатилось бы: такие правила пропускаются. */
export const v6Off = (state: { ipv6?: boolean | null }, from: string | null) => state.ipv6 === false && !!from?.includes(':');
export const v6OffWarning = (server: string) => `IPv6 в UFW выключен (IPV6=no) на сервере ${server}: v6 не фильтруется, правила с источником IPv6 пропущены`;

/** Различия: add = желаемые, которых нет; remove = наблюдаемые orbit:-правила, чей ключ (порт, proto, источник) не желаем. Метка не в ключе: ufw при add с тем же ключом сам перепишет её. Чужие правила не трогаются. keep: метки снятых с управления ролей, их контейнеры работают, поэтому правила остаются. */
export function diffRules(desired: RuleLine[], observed: ObservedRule[], keep: Set<string> = new Set()): { add: RuleLine[]; remove: ObservedRule[] } {
  const mine = observed.filter((o) => o.comment?.startsWith(ORBIT_PREFIX));
  const have = new Map(mine.map((o) => [ruleKey(o), o.comment!.slice(ORBIT_PREFIX.length)]));
  const want = new Set(desired.map(ruleKey));
  return { add: desired.filter((d) => have.get(ruleKey(d)) !== d.tag), remove: mine.filter((o) => !want.has(ruleKey(o)) && !keep.has(o.comment!.slice(ORBIT_PREFIX.length))) };
}
