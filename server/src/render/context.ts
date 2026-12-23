import { isIP } from 'node:net';
import { exposePort, type ExposeSpec, type ModuleRegistry, type RoleSpec } from '../modules/registry.ts';
import { BUILTIN_ROLES } from '../topology/builtin.ts';
import { adminSecretRefs } from '../topology/secrets.ts';
import type { Topology, TopologyLink, TopologyServer } from '../topology/types.ts';

const INGRESS_ROLE = 'ingress';
/** Идентификатор «модуля» для встроенных ролей ядра (в ingress.sites). */
const CORE_MODULE = 'core';

/** Адреса, которые ядро вычисляет по R2: ключ возможности (capability) и roles[<имя роли>]. */
export interface Endpoints {
  /** Первый (или единственный) expose каждой роли топологии. */
  roles: Record<string, string>;
  [capability: string]: string | Record<string, string>;
}

export interface IngressSite {
  domain: string;
  domain_key: string;
  /** Всегда 127.0.0.1: по R3 службы публикуются только на loopback. */
  upstream: string;
  kind: ExposeSpec['kind'];
  role: string;
  module: string;
  /** Адреса, которым разрешён доступ (allow/deny); null: без ограничения в nginx. */
  allow: string[] | null;
  /** Сайт контроллера (ТЗ 17): шаблон обязан закрыть его `deny all` даже при пустом allow. */
  restricted: boolean;
  /** Маршруты по путям из expose.routes (длинные пути раньше); пусто, если их нет. */
  routes: { path: string; upstream: string; strip_prefix: boolean }[];
  /** Пути без allow/deny к тому же upstream (приёмники); остаток пути в журнале доступа маскируется. */
  open_paths: string[];
  /** expose.large_uploads: ingress не ограничивает и не буферизует тело запроса. */
  large_uploads: boolean;
}

/** Всё, что видит шаблон роли. Логику топологии считает ядро, шаблон только подставляет и перебирает. */
export interface RenderContext {
  server: { id: string; address: string | null };
  /** Имя роли, для которой рендерится шаблон. */
  role: string;
  /** Параметры модуля из topology.modules[id].config с подставленными default схемы (секретов там нет). */
  module: { id: string; version: string; /** Каталог модуля на диске (для helper file_sha256). */ dir: string; config: Record<string, unknown> };
  /** Параметры этого экземпляра роли (servers[].role_config.<роль>) с подставленными default схемы роли; без схемы {}. */
  role_config: Record<string, unknown>;
  /** Для каждой известной роли (ядра и всех модулей): на каких серверах топологии она стоит. Пусто, если не размещена: `{{#if placed_roles.[subscription-page]}}`. */
  placed_roles: Record<string, string[]>;
  /** Для каждой известной роли: стоит ли она на этом же сервере (в strict-режиме шаблона нельзя проверить вхождение в список). */
  local_roles: Record<string, boolean>;
  /** Все домены топологии: ключ → домен. */
  domains: Record<string, string>;
  /** Имя секрета → `[[<ИМЯ Variable>]]`; значение подставит Komodo. */
  secrets: Record<string, string>;
  /** Только при stack.admin_secrets: `[[VARIABLE]]` заданных writeOnly-полей формы модуля в форме его config (для pre_deploy), иначе {}. */
  admin_secrets: Record<string, unknown>;
  endpoints: Endpoints;
  /** Только у роли ingress: сайты всех ролей этого сервера. */
  ingress?: { type: string; sites: IngressSite[] };
  admin_allow_from: string[];
  /** Адреса всех серверов топологии (id -> адрес или null): хукам нужен адрес сервера-источника и выхода связи. */
  server_addresses: Record<string, string | null>;
  /** Связи топологии как есть (хук firewall читает каскады, ТЗ 8.5). */
  links: TopologyLink[];
}

export interface PlacedRole {
  server: TopologyServer;
  name: string;
  /** null у встроенных ролей ядра. */
  moduleId: string | null;
  role: RoleSpec;
}

const asList = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

/** Имя секретной Variable в Komodo: <МОДУЛЬ>_<ИМЯ> в UPPER_SNAKE, чтобы модули не пересекались. */
export function variableName(moduleId: string, secret: string): string {
  return `${moduleId}_${secret}`.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
}

/** Роль данных для бэкапа: непустой раздел backup в манифесте роли (ADR 0007). */
const hasBackupData = (r: RoleSpec | undefined) => !!r?.backup && !!(r.backup.postgres?.length || r.backup.volumes?.length || r.backup.files?.length);

/** У сервера есть роль включённого модуля с данными для бэкапа сервисов (scope svc). */
export function hasServiceBackup(t: Topology, registry: ModuleRegistry, server: TopologyServer): boolean {
  return server.roles.some((name) => {
    const owner = registry.roleOwner(name);
    return !!owner && Object.hasOwn(t.modules, owner.module.id) && hasBackupData(owner.role);
  });
}

/** Сервер, которому нужна роль has-backup: данные сервисов или роль controller (бэкап контроллера, scope ctl). */
const needsBackupRole = (t: Topology, registry: ModuleRegistry, server: TopologyServer) => server.roles.includes('controller') || hasServiceBackup(t, registry, server);

/** Роли, которые ядро ставит на сервер само: link-from (сервер стоит from связи) и has-backup (на сервере есть данные для бэкапа). Модуль должен быть включён. */
export function autoRoles(t: Topology, registry: ModuleRegistry, serverId: string): string[] {
  const server = t.servers.find((s) => s.id === serverId);
  const isLinkFrom = t.links.some((l) => l.from === serverId);
  const hasBackup = !!server && needsBackupRole(t, registry, server);
  return Object.keys(t.modules).flatMap((id) =>
    Object.entries(registry.get(id)?.roles ?? {}).filter(([, r]) => (r.placement === 'link-from' && isLinkFrom) || (r.placement === 'has-backup' && hasBackup)).map(([n]) => n));
}

/** Действующие роли сервера: назначенные администратором плюс автоматические (link-from). Единое место для рендера, плана, файрвола и проверок. */
export function effectiveRoles(t: Topology, registry: ModuleRegistry, server: TopologyServer): string[] {
  return [...server.roles, ...autoRoles(t, registry, server.id).filter((r) => !server.roles.includes(r))];
}

/** Все роли топологии с их модулями (роль ingress берётся у модуля ingress-<тип>). Неизвестные роли пропускаются: их ловит validateTopology. */
export function placedRoles(t: Topology, registry: ModuleRegistry): PlacedRole[] {
  const out: PlacedRole[] = [];
  for (const server of t.servers) {
    for (const name of effectiveRoles(t, registry, server)) {
      const builtin = BUILTIN_ROLES[name];
      if (builtin) {
        out.push({ server, name, moduleId: null, role: builtin });
        continue;
      }
      const moduleId = name === INGRESS_ROLE ? (server.ingress ? `ingress-${server.ingress}` : undefined) : registry.roleOwner(name)?.module.id;
      const role = moduleId ? registry.get(moduleId)?.roles[name] : undefined;
      if (moduleId && role) out.push({ server, name, moduleId, role });
    }
  }
  return out;
}

/** CR-22: требования роли с `secret` (роли и модуля): значение секрета потребителя выдаёт хук grant поставщика. */
export function grantNeeds(registry: ModuleRegistry, moduleId: string, role: RoleSpec): { capability: string; secret: string; scopes: string[] }[] {
  const out: { capability: string; secret: string; scopes: string[] }[] = [];
  for (const r of [...(role.requires ?? []), ...(registry.get(moduleId)?.requires ?? [])]) {
    if (!r.secret) continue;
    // один grant на (возможность, секрет): scopes всех требований объединяются, отсортированно и без повторов
    const have = out.find((o) => o.capability === r.capability && o.secret === r.secret);
    if (have) have.scopes = [...new Set([...have.scopes, ...(r.scopes ?? [])])].sort();
    else out.push({ capability: r.capability, secret: r.secret, scopes: [...new Set(r.scopes ?? [])].sort() });
  }
  return out;
}

/** Scopes grant: Variable одна на модуль, поэтому scopes объединяются по всем размещённым ролям модуля с тем же секретом и возможностью. */
export function grantScopes(all: PlacedRole[], registry: ModuleRegistry, moduleId: string, need: { capability: string; secret: string }): string[] {
  return [...new Set(all.filter((p) => p.moduleId === moduleId).flatMap((p) => grantNeeds(registry, moduleId, p.role).filter((x) => x.secret === need.secret && x.capability === need.capability).flatMap((x) => x.scopes)))].sort();
}

/** Поставщик возможности: размещённая роль, которая её provides (expose не нужен: R6 считает поставщиком любую такую роль); локальная (на сервере потребителя) выигрывает, как в endpoints. */
export function capabilityProvider(placed: PlacedRole[], registry: ModuleRegistry, capability: string, serverId: string): PlacedRole | undefined {
  const ordered = [...placed.filter((p) => p.server.id === serverId), ...placed.filter((p) => p.server.id !== serverId)];
  return ordered.find(
    (p) => p.moduleId && p.name !== INGRESS_ROLE && [...(p.role.provides ?? []), ...(registry.get(p.moduleId)?.provides ?? [])].some((c) => c.capability === capability),
  );
}

/** ТЗ 17: allow-список сайтов контроллера: адреса администратора и IP серверов топологии (имена хостов пропускаются), без дублей. */
export function controllerAllow(t: Topology): string[] {
  return [...new Set([...t.firewall.admin_allow_from, ...t.servers.flatMap((s) => (s.address && isIP(s.address) ? [s.address] : []))])];
}

export function buildContext(topology: Topology, registry: ModuleRegistry, serverId: string, roleName: string): RenderContext {
  const server = topology.servers.find((s) => s.id === serverId);
  if (!server) throw new Error(`Сервер "${serverId}" не найден в топологии`);
  const placed = placedRoles(topology, registry);
  const me = placed.find((p) => p.server.id === serverId && p.name === roleName);
  if (!me?.moduleId) throw new Error(`Роль "${roleName}" на сервере "${serverId}" не даёт стека (нет в топологии или встроенная)`);
  const manifest = registry.get(me.moduleId)!;

  const secrets = Object.fromEntries((me.role.stack?.secrets ?? []).map((s) => [s, `[[${variableName(me.moduleId!, s)}]]`]));

  // R2: тот же сервер → loopback (R3: службы слушают 127.0.0.1), другой сервер → публичный домен ingress.
  // shortcut: внутреннее имя в общей docker-сети `orbit` по R2 заменено на 127.0.0.1; менять, когда модулю
  // понадобится обращение контейнер→контейнер (loopback хоста из контейнера недоступен).
  // регистр в имени хоста не значим, а в путях сертификатов на Linux значим
  const domains = Object.fromEntries(Object.entries(topology.domains).map(([k, v]) => [k, v.toLowerCase()]));
  const portOf = (p: PlacedRole, e: ExposeSpec) => exposePort(e, p.server.role_config?.[p.name], p.moduleId ? topology.modules[p.moduleId]?.config : undefined);
  const addressOf = (p: PlacedRole, e: ExposeSpec): string | undefined => {
    if (p.server.id === serverId) return `http://127.0.0.1:${portOf(p, e)}`;
    const domain = e.domain_key ? domains[e.domain_key] : undefined;
    return domain ? `https://${domain}` : undefined;
  };
  // сначала роли своего сервера, чтобы при нескольких поставщиках выигрывал локальный
  const ordered = [...placed.filter((p) => p.server.id === serverId), ...placed.filter((p) => p.server.id !== serverId)];
  const endpoints: Endpoints = { roles: {} };
  for (const p of ordered) {
    const e = asList(p.role.expose)[0];
    if (!e || p.name === INGRESS_ROLE) continue;
    const addr = addressOf(p, e);
    if (!addr) continue;
    endpoints.roles[p.name] ??= addr;
    const caps = [...(p.role.provides ?? []), ...(p.moduleId ? (registry.get(p.moduleId)?.provides ?? []) : [])];
    for (const c of caps) if (!(c.capability in endpoints)) endpoints[c.capability] = addr;
  }

  const placedRoleNames: Record<string, string[]> = {};
  for (const name of [...Object.keys(BUILTIN_ROLES), INGRESS_ROLE, ...registry.list().flatMap((m) => Object.keys(m.roles))]) placedRoleNames[name] = [];
  for (const p of placed) (placedRoleNames[p.name] ??= []).push(p.server.id);

  const ctx: RenderContext = {
    server: { id: server.id, address: server.address ?? null },
    role: roleName,
    module: { id: manifest.id, version: manifest.version, dir: registry.dirOf(manifest.id), config: registry.configWithDefaults(manifest.id, topology.modules[manifest.id]?.config) },
    role_config: registry.roleConfigWithDefaults(manifest.id, roleName, server.role_config?.[roleName]),
    placed_roles: placedRoleNames,
    local_roles: Object.fromEntries(Object.entries(placedRoleNames).map(([n, ids]) => [n, ids.includes(serverId)])),
    domains,
    secrets,
    admin_secrets: me.role.stack?.admin_secrets ? adminSecretRefs(topology, manifest.id, registry) : {},
    endpoints,
    admin_allow_from: topology.firewall.admin_allow_from,
    server_addresses: Object.fromEntries(topology.servers.map((x) => [x.id, x.address ?? null])),
    links: topology.links,
  };

  if (roleName === INGRESS_ROLE) {
    const sites: IngressSite[] = [];
    for (const p of placed.filter((x) => x.server.id === serverId)) {
      for (const e of asList(p.role.expose)) {
        const domain = e.domain_key ? domains[e.domain_key] : undefined;
        if (!e.domain_key || !domain) continue;
        // ТЗ 17: интерфейсы контроллера (Orbit, Komodo) только с адресов администратора
        const restricted = p.moduleId === null || !!e.admin_only;
        const allow = restricted ? controllerAllow(topology) : null;
        const routes = (e.routes ?? []).flatMap((r) => {
          const te = asList(registry.get(p.moduleId!)?.roles[r.role]?.expose)[0];
          const port = te && exposePort(te, p.server.role_config?.[r.role], topology.modules[p.moduleId!]?.config);
          return port === undefined ? [] : [{ path: r.path, upstream: `http://127.0.0.1:${port}`, strip_prefix: r.strip_prefix ?? false }];
        });
        routes.sort((a, b) => b.path.length - a.path.length);
        sites.push({ domain, domain_key: e.domain_key, upstream: `http://127.0.0.1:${portOf(p, e)}`, kind: e.kind, role: p.name, module: p.moduleId ?? CORE_MODULE, allow, restricted, routes, open_paths: e.open_paths ?? [], large_uploads: !!e.large_uploads });
      }
    }
    sites.sort((a, b) => (a.domain < b.domain ? -1 : a.domain > b.domain ? 1 : 0));
    ctx.ingress = { type: server.ingress ?? '', sites };
  }
  return ctx;
}
