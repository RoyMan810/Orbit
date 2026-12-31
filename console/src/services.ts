// Добавление и удаление сервиса: чистые функции над черновиком по манифестам (ADR 0011, «Что Orbit делает сам»).
import { adoptRoles, configPlace, domainKeysOf, draftDiffers, EXTERNAL_INGRESS, linksOfServer, omit, ownerOf, roleTitles, patchMonitoring, setRole, type AdoptedEntry, type ModuleInfo, type ModuleRole, type TModule, type Topology, type TServer } from './lib.ts';
import { text } from './text.ts';

const roleInfo = (modules: ModuleInfo[], role: string): ModuleRole | undefined => ownerOf(modules, role)?.roles.find((r) => r.name === role);
const placed = (t: Topology, role: string) => t.servers.some((s) => s.roles.includes(role));
const serverOf = (t: Topology, id: string) => t.servers.find((s) => s.id === id);
export const patchServer = (t: Topology, id: string, patch: (s: TServer) => TServer): Topology => ({ ...t, servers: t.servers.map((s) => (s.id === id ? patch(s) : s)) });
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

/** Веб-сервер Orbit на сервере: роль, тип и модуль. */
function withIngress(t: Topology, modules: ModuleInfo[], serverId: string, type: string): Topology {
  return enable(patchServer(place(t, modules, serverId, 'ingress'), serverId, (s) => ({ ...s, ingress: type })), ingressModule(modules, type)?.id);
}

/** applied: сервер, у которого убрали последний сайт, получает прежний веб-сервер с его параметрами, а не nginx. */
export function addService(t: Topology, modules: ModuleInfo[], serverId: string, role: string, applied?: Topology | null): Topology {
  const info = roleInfo(modules, role);
  let next = serverOf(t, serverId) ? t : { ...t, servers: [...t.servers, { id: serverId, roles: [] }] };
  next = enable(place(next, modules, serverId, role), ownerOf(modules, role)?.id);
  const { ingress } = serverOf(next, serverId)!;
  if (info?.expose && ingress !== EXTERNAL_INGRESS) {
    const was = serverOf(applied ?? t, serverId)?.ingress;
    const type = ingress ?? (was && was !== EXTERNAL_INGRESS ? was : 'nginx');
    const own = `ingress-${type}`;
    if (!next.modules[own] && applied?.modules[own]) next = { ...next, modules: { ...next.modules, [own]: applied.modules[own] } };
    next = withIngress(next, modules, serverId, type);
  }
  if (info?.has_backup) next = enable(next, modules.find((m) => m.roles.some((r) => r.placement === 'has-backup'))?.id);
  const controller = next.servers.find((s) => s.roles.includes('controller'));
  const monitoring = ownerOf(modules, 'monitoring');
  if (controller && monitoring && !placed(next, 'monitoring')) next = enable(place(next, modules, controller.id, 'monitoring'), monitoring.id);
  return next;
}

/** Выключает модуль без сервисов. Параметры ingress и мониторинга живут на своих экранах и остаются. */
function disableUnused(t: Topology, m: ModuleInfo | undefined): Topology {
  if (!m || !t.modules[m.id]) return t;
  const used = t.servers.some((s) => m.roles.some((r) => s.roles.includes(r.name) && (r.name !== 'ingress' || `ingress-${s.ingress}` === m.id)));
  const inSettings = m.roles.some((r) => r.name === 'ingress' || r.name === 'monitoring');
  const probes = t.links.length > 0 && m.roles.some((r) => r.placement === 'link-from');
  // запись с config (даже пустым) была до addService: тот пишет {}
  if (used || probes || (inSettings && t.modules[m.id].config)) return t;
  return { ...t, modules: omit(t.modules, m.id) as Record<string, TModule> };
}

const usedDomains = (t: Topology, modules: ModuleInfo[]) => new Set(t.servers.flatMap((s) => s.roles.flatMap((r) => (r === 'controller' ? ['controller', 'komodo'] : domainKeysOf(ownerOf(modules, r), r)))));
/** Заданные домены, которых не требует ни один сервис: остались от прежней версии или пришли с импортом. */
export const unusedDomains = (t: Topology, modules: ModuleInfo[]): string[] => { const used = usedDomains(t, modules); return Object.keys(t.domains).filter((k) => !used.has(k)); };

/** Вместе с сервисом уходят те, кто требует его на этом сервере (requires_role). */
export function removeService(t: Topology, modules: ModuleInfo[], serverId: string, role: string): Topology {
  if (!serverOf(t, serverId)?.roles.includes(role)) return t;
  const dependents = serverOf(t, serverId)!.roles.filter((r) => roleInfo(modules, r)?.requires_role === role);
  let next = setRole(dependents.reduce((acc, r) => removeService(acc, modules, serverId, r), t), serverId, role, false);
  const points = next.monitoring?.points;
  if (role === 'monitoring' && points?.includes(serverId)) next = patchMonitoring(next, { points: points.filter((p) => p !== serverId) });
  const used = usedDomains(next, modules);
  const gone = domainKeysOf(ownerOf(modules, role), role).filter((k) => !used.has(k));
  next = { ...next, domains: omit(next.domains, ...gone) as Topology['domains'] };
  const server = serverOf(next, serverId)!;
  const sites = hasSites(modules, server);
  if (roleInfo(modules, role)?.expose && !sites && server.ingress !== EXTERNAL_INGRESS) {
    next = patchServer(setRole(next, serverId, 'ingress', false), serverId, (s) => omit(s, 'ingress') as unknown as TServer);
    next = disableUnused(next, ingressModule(modules, server.ingress));
  }
  // с последней принятой установкой ушёл внешний веб-сервер, а сайты остались (R4)
  if (sites && !server.ingress && serverOf(t, serverId)!.ingress === EXTERNAL_INGRESS) next = withIngress(next, modules, serverId, 'nginx');
  return disableUnused(next, ownerOf(modules, role));
}

/** Меняет тип веб-сервера. undefined: не нужен. Модуль прежнего типа без параметров выключается. */
export function setIngress(t: Topology, modules: ModuleInfo[], serverId: string, type: string | undefined): Topology {
  const old = serverOf(t, serverId)?.ingress;
  const bare = patchServer(setRole(t, serverId, 'ingress', false), serverId, (s) => omit(s, 'ingress') as unknown as TServer);
  const next = type === EXTERNAL_INGRESS ? patchServer(bare, serverId, (s) => ({ ...s, ingress: type })) : type ? withIngress(bare, modules, serverId, type) : bare;
  return disableUnused(next, ingressModule(modules, old));
}

/** Роли и принятые установки сервера в том же порядке, что в was; новые в конце. */
function ordered(t: Topology, was: Topology, serverId: string): Topology {
  const old = serverOf(was, serverId);
  const like = <T>(list: T[], before: T[], key: (x: T) => unknown): T[] => {
    const at = (x: T) => { const i = before.findIndex((y) => key(y) === key(x)); return i < 0 ? before.length : i; };
    return list.toSorted((a, b) => at(a) - at(b));
  };
  return !old ? t : patchServer(t, serverId, (s) => ({
    ...s, roles: like(s.roles, old.roles, (r) => r),
    ...(s.adopted && { adopted: like(s.adopted, old.adopted ?? [], (a) => a.project) }),
    ...(s.adopted_static && { adopted_static: like(s.adopted_static, old.adopted_static ?? [], (a) => a.role) }),
  }));
}

/** Повторное принятие (again) не вернёт прежний черновик: снятие отметки потеряло бы введённое или сменило веб-сервер. */
export const readoptDiffers = (before: Topology, again: Topology, serverId: string): boolean => draftDiffers(ordered(again, before, serverId), before);

/** Возвращает в черновик принятый проект, снятие которого ещё не применено: запись, веб-сервер, параметры ролей и модулей, домены. */
export function restoreAdopted(t: Topology, applied: Topology, modules: ModuleInfo[], serverId: string, entry: AdoptedEntry): Topology {
  let next = adoptRoles(t, modules, serverId, { entry }, {});
  const was = serverOf(applied, serverId);
  for (const role of Object.keys(entry.roles)) {
    const m = ownerOf(modules, role);
    if (m && !t.modules[m.id] && applied.modules[m.id]) next.modules[m.id] = applied.modules[m.id];
    for (const k of domainKeysOf(m, role)) if (!next.domains[k] && applied.domains[k]) next.domains = { ...next.domains, [k]: applied.domains[k] };
    const config = was?.role_config?.[role];
    if (config) next.servers = next.servers.map((s) => (s.id === serverId ? { ...s, role_config: { ...s.role_config, [role]: config } } : s));
  }
  // removeService убирает веб-сервер с последним сайтом, а чужой, выбранный в черновике, меняет на nginx. shortcut: nginx, выбранный до снятия вручную, от этого не отличить, он тоже сменится; понадобится различать: хранить черновик до снятия
  const web = serverOf(t, serverId)?.ingress;
  if (was?.ingress && was.ingress !== web && (!web || web === 'nginx')) {
    const own = `ingress-${was.ingress}`;
    const had = applied.modules[own] ? { [own]: applied.modules[own], ...next.modules } : next.modules;
    next = setIngress({ ...next, modules: had }, modules, serverId, was.ingress);
    // setIngress выключает прежний модуль без параметров, но применённый остаётся
    next.modules = { ...Object.fromEntries(Object.entries(had).filter(([k]) => applied.modules[k])), ...next.modules };
  }
  return ordered(next, applied, serverId);
}

/** Адрес сервера; пустой убирает поле. */
export const setAddress = (t: Topology, serverId: string, address: string): Topology =>
  patchServer(t, serverId, (s) => ({ ...(omit(s, 'address') as unknown as TServer), ...(address.trim() ? { address: address.trim() } : {}) }));

/** Есть ли на сервере сайты: без них веб-сервер не нужен. Сайты контроллера объявлены в ядре, а не в манифестах. */
export const hasSites = (modules: ModuleInfo[], s: TServer): boolean => s.roles.some((r) => r === 'controller' || roleInfo(modules, r)?.expose);

/** Что уйдёт вместе с сервисами roles: по разнице черновиков, как и «Orbit сделает сам». */
export function removalLosses(before: Topology, after: Topology, modules: ModuleInfo[], serverId: string, roles: string[]): string[] {
  const x = text.services.lost;
  const title = roleTitles(modules);
  const [was, now] = [serverOf(before, serverId)!, serverOf(after, serverId)!];
  const filled = (o: object | undefined) => Object.keys(o ?? {}).length > 0;
  const gone = was.roles.filter((r) => !now.roles.includes(r) && r !== 'ingress');
  return [
    ...[...roles, ...gone.filter((r) => !roles.includes(r))].map((r) => (roles.includes(r) ? `«${title(r)}»` : x.dependent(title(r), title(roleInfo(modules, r)!.requires_role!))) + (filled(was.role_config?.[r]) ? x.params : '')),
    ...(was.roles.includes('ingress') && !now.roles.includes('ingress') ? [x.ingress(title('ingress', `ingress-${was.ingress}`))] : []),
    ...Object.keys(before.domains).filter((k) => !(k in after.domains)).map((k) => x.domain(before.domains[k])),
    ...modules.filter((m) => filled(before.modules[m.id]?.config) && !after.modules[m.id]).map((m) => x.module(m.title)),
    ...(before.monitoring?.points?.includes(serverId) && !after.monitoring?.points?.includes(serverId) ? [x.point] : []),
  ];
}

/** Роли, которые ядро поставит на сервер само (placement), как autoRoles на сервере. */
export function autoRoles(t: Topology, modules: ModuleInfo[], serverId: string): string[] {
  const roles = serverOf(t, serverId)?.roles ?? [];
  const data = roles.some((r) => r === 'controller' || (roleInfo(modules, r)?.has_backup && t.modules[ownerOf(modules, r)!.id]));
  const entry = t.links.some((l) => l.from === serverId);
  return modules.filter((m) => t.modules[m.id]).flatMap((m) => m.roles.filter((r) => (r.placement === 'has-backup' && data) || (r.placement === 'link-from' && entry)).map((r) => r.name));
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

/** Какой сервер из asked убирает черновик: он должен быть равен применённому без этого сервера, без других правок. asked: кого просили убрать; одного черновика мало, таким же его делают откат и импорт. */
export function removedServer(draft: Topology, applied: Topology | null, modules: ModuleInfo[], asked: (string | undefined)[]): string | undefined {
  return asked.find((id) => id !== undefined && applied && !serverOf(draft, id) && !draftDiffers(draft, removeServer(applied, modules, id)));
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
  const addresses = after.servers.flatMap((s) => (s.address && !serverOf(before, s.id)?.address ? [text.services.fills(s.address)] : []));
  return [...roles, ...addresses, ...enabled.map((m) => text.services.enables(m.title))];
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

export const addServices = (t: Topology, modules: ModuleInfo[], serverId: string, roles: string[], applied?: Topology | null): Topology => roles.reduce((acc, r) => addService(acc, modules, serverId, r, applied), t);

/** Выбор без тех сервисов, которым не хватает снятого: остальные выбранные считаются уже добавленными. */
export function prunePicked(t: Topology, modules: ModuleInfo[], serverId: string, picked: string[]): string[] {
  const left = picked.filter((r) => unavailable(addServices(t, modules, serverId, picked.filter((x) => x !== r)), modules, serverId, r) === null);
  return left.length === picked.length ? left : prunePicked(t, modules, serverId, left);
}

/** Поля, которые видны сразу: обязательные без значения по умолчанию. */
export function primaryFields(schema: Record<string, unknown> | null): string[] {
  const props = (schema?.properties ?? {}) as Record<string, { default?: unknown }>;
  return ((schema?.required ?? []) as string[]).filter((k) => props[k]?.default === undefined);
}

/** Общие параметры модуля показывает ровно одна карточка. */
export function ownsModuleConfig(t: Topology, m: ModuleInfo, serverId: string, role: string): boolean {
  const place = configPlace(t, m);
  return place?.server === serverId && place.role === role;
}
