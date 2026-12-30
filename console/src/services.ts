// Добавление и удаление сервиса: чистые функции над черновиком по манифестам (ADR 0011, «Что Orbit делает сам»).
import { domainKeysOf, EXTERNAL_INGRESS, linksOfServer, omit, ownerOf, roleTitles, patchMonitoring, setRole, type ModuleInfo, type ModuleRole, type TModule, type Topology, type TServer } from './lib.ts';
import { text } from './text.ts';

const roleInfo = (modules: ModuleInfo[], role: string): ModuleRole | undefined => ownerOf(modules, role)?.roles.find((r) => r.name === role);
const placed = (t: Topology, role: string) => t.servers.some((s) => s.roles.includes(role));
const serverOf = (t: Topology, id: string) => t.servers.find((s) => s.id === id);
const patchServer = (t: Topology, id: string, patch: (s: TServer) => TServer): Topology => ({ ...t, servers: t.servers.map((s) => (s.id === id ? patch(s) : s)) });
const enable = (t: Topology, id: string | undefined): Topology => (!id || t.modules[id] ? t : { ...t, modules: { ...t.modules, [id]: {} } });
const ingressModule = (modules: ModuleInfo[], type: string | undefined) => modules.find((m) => m.id === `ingress-${type}`);

/** Роль встаёт по порядку манифестов, а не в конец: порядок выбора не меняет черновик. */
function place(t: Topology, modules: ModuleInfo[], serverId: string, role: string): Topology {
  const order = ['controller', 'ingress', 'monitoring', ...modules.flatMap((m) => m.roles.map((r) => r.name))];
  return patchServer(t, serverId, (s) => {
    if (s.roles.includes(role)) return s;
    const after = s.roles.findIndex((r) => order.indexOf(r) > order.indexOf(role));
    return { ...s, roles: s.roles.toSpliced(after < 0 ? s.roles.length : after, 0, role) };
  });
}

export function addService(t: Topology, modules: ModuleInfo[], serverId: string, role: string): Topology {
  const info = roleInfo(modules, role);
  let next = serverOf(t, serverId) ? t : { ...t, servers: [...t.servers, { id: serverId, roles: [] }] };
  next = enable(place(next, modules, serverId, role), ownerOf(modules, role)?.id);
  const { ingress } = serverOf(next, serverId)!;
  if (info?.expose && ingress !== EXTERNAL_INGRESS) {
    next = patchServer(place(next, modules, serverId, 'ingress'), serverId, (s) => ({ ...s, ingress: s.ingress ?? 'nginx' }));
    next = enable(next, ingressModule(modules, ingress ?? 'nginx')?.id);
  }
  if (info?.has_backup) next = enable(next, modules.find((m) => m.roles.some((r) => r.placement === 'has-backup'))?.id);
  const controller = next.servers.find((s) => s.roles.includes('controller'));
  const monitoring = ownerOf(modules, 'monitoring');
  if (controller && monitoring && !placed(next, 'monitoring')) next = enable(place(next, modules, controller.id, 'monitoring'), monitoring.id);
  return next;
}

/** Выключает модуль без сервисов. Параметры ingress и мониторинга живут в «Настройках» и остаются. */
function disableUnused(t: Topology, m: ModuleInfo | undefined): Topology {
  if (!m || !t.modules[m.id]) return t;
  const used = t.servers.some((s) => m.roles.some((r) => s.roles.includes(r.name) && (r.name !== 'ingress' || `ingress-${s.ingress}` === m.id)));
  const inSettings = m.roles.some((r) => r.name === 'ingress' || r.name === 'monitoring');
  const probes = t.links.length > 0 && m.roles.some((r) => r.placement === 'link-from');
  // запись с config (даже пустым) была до addService: тот пишет {}
  if (used || probes || (inSettings && t.modules[m.id].config)) return t;
  return { ...t, modules: omit(t.modules, m.id) as Record<string, TModule> };
}

/** Вместе с сервисом уходят те, кто требует его на этом сервере (requires_role). */
export function removeService(t: Topology, modules: ModuleInfo[], serverId: string, role: string): Topology {
  if (!serverOf(t, serverId)?.roles.includes(role)) return t;
  const dependents = serverOf(t, serverId)!.roles.filter((r) => roleInfo(modules, r)?.requires_role === role);
  let next = setRole(dependents.reduce((acc, r) => removeService(acc, modules, serverId, r), t), serverId, role, false);
  const points = next.monitoring?.points;
  if (role === 'monitoring' && points?.includes(serverId)) next = patchMonitoring(next, { points: points.filter((p) => p !== serverId) });
  const used = new Set(next.servers.flatMap((s) => s.roles.flatMap((r) => domainKeysOf(ownerOf(modules, r), r))));
  const gone = domainKeysOf(ownerOf(modules, role), role).filter((k) => !used.has(k));
  next = { ...next, domains: omit(next.domains, ...gone) as Topology['domains'] };
  const server = serverOf(next, serverId)!;
  // сайты контроллера объявлены в ядре, а не в манифестах
  const sites = server.roles.some((r) => r === 'controller' || roleInfo(modules, r)?.expose);
  if (roleInfo(modules, role)?.expose && !sites && server.ingress !== EXTERNAL_INGRESS) {
    next = patchServer(setRole(next, serverId, 'ingress', false), serverId, (s) => omit(s, 'ingress') as unknown as TServer);
    next = disableUnused(next, ingressModule(modules, server.ingress));
  }
  return disableUnused(next, ownerOf(modules, role));
}

/** Черновик без сервера: с ним уходят его сервисы (как в removeService), каскады, настройки файрвола и точка мониторинга. */
export function removeServer(t: Topology, modules: ModuleInfo[], id: string): Topology {
  const server = serverOf(t, id);
  if (!server) return t;
  const gone = linksOfServer(t, id);
  // каскады раньше сервисов: модуль их проверок без каскадов не нужен; веб-сервер последним, его модуль зависит от типа
  let next = server.roles.filter((r) => r !== 'ingress').reduce((acc, r) => removeService(acc, modules, id, r), { ...t, links: t.links.filter((l) => !gone.includes(l.id)) });
  next = { ...next, servers: next.servers.filter((s) => s.id !== id) };
  if (server.roles.includes('ingress')) next = disableUnused(next, ingressModule(modules, server.ingress));
  if (next.firewall.per_server) next = { ...next, firewall: { ...next.firewall, per_server: omit(next.firewall.per_server as object, id) } };
  const points = next.monitoring?.points;
  return points?.includes(id) ? patchMonitoring(next, { points: points.filter((p) => p !== id) }) : next;
}

/** Строки «Orbit сделает сам»: различия черновиков без того, что выбрал человек (asked). */
export function autoChanges(before: Topology, after: Topology, modules: ModuleInfo[], asked: string[]): string[] {
  const title = roleTitles(modules);
  const added = after.servers.map((s) => ({ s, roles: s.roles.filter((r) => !serverOf(before, s.id)?.roles.includes(r)) }));
  // имя сервера пишется только там, где человек ничего не выбирал
  const chosen = new Set(added.filter((a) => a.roles.some((r) => asked.includes(r))).map((a) => a.s.id));
  const roles = added.flatMap(({ s, roles }) => roles.filter((r) => !asked.includes(r)).map((r) =>
    text.services.adds(title(r, r === 'ingress' ? `ingress-${s.ingress}` : undefined), chosen.has(s.id) ? null : s.id)));
  const explained = new Set(added.flatMap(({ s, roles }) => roles.map((r) => (r === 'ingress' ? `ingress-${s.ingress}` : ownerOf(modules, r)?.id))));
  const enabled = modules.filter((m) => after.modules[m.id] && !before.modules[m.id] && !explained.has(m.id));
  return [...roles, ...enabled.map((m) => text.services.enables(m.title))];
}

/** Почему сервис нельзя добавить на сервер; null: можно. */
export function unavailable(t: Topology, modules: ModuleInfo[], serverId: string, role: string): string | null {
  const info = roleInfo(modules, role);
  const title = roleTitles(modules);
  if (info?.requires_role && !serverOf(t, serverId)?.roles.includes(info.requires_role)) return text.services.needsHere(title(info.requires_role));
  const all = modules.flatMap((m) => m.roles);
  for (const cap of info?.requires ?? []) {
    const providers = all.filter((r) => r.provides?.includes(cap));
    if (!providers.some((r) => placed(t, r.name))) return text.services.needs(providers.map((r) => r.title));
  }
  // R6: домен обслуживает ровно одно размещение
  const keys = domainKeysOf(ownerOf(modules, role), role);
  for (const s of t.servers) {
    const other = s.roles.find((r) => (s.id !== serverId || r !== role) && domainKeysOf(ownerOf(modules, r), r).some((k) => keys.includes(k)));
    if (other) return text.services.taken(title(other), s.id);
  }
  return null;
}

/** Поля, которые видны сразу: обязательные без значения по умолчанию. */
export function primaryFields(schema: Record<string, unknown> | null): string[] {
  const props = (schema?.properties ?? {}) as Record<string, { default?: unknown }>;
  return ((schema?.required ?? []) as string[]).filter((k) => props[k]?.default === undefined);
}

/** Общие параметры модуля показывает первая размещённая роль по порядку манифеста. */
export const ownsModuleConfig = (t: Topology, m: ModuleInfo, role: string): boolean => m.roles.find((r) => placed(t, r.name))?.name === role;
