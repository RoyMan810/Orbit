// Кандидат импорта: топология из файла подгоняется под этот контроллер, дальше та же buildCandidate, что у отката.
// Ничего не пишет; черновик меняет только PUT /api/draft.
import { isDeepStrictEqual } from 'node:util';
import type { ModuleRegistry, RoleSpec } from '../modules/registry.ts';
import { capabilityProvider, placedRoles } from '../render/context.ts';
import { BUILTIN_ROLES } from '../topology/builtin.ts';
import { buildCandidate, type Candidate } from '../topology/candidate.ts';
import { EXTERNAL_INGRESS, isAdopted, type Topology, type TopologyModule, type TopologyServer } from '../topology/types.ts';

/** Что администратор выбрал на экране импорта; хранится вместе с импортом. */
export interface Choices {
  cert_mode?: 'file' | 'current';
  /** `<сервер>/<роль>` -> значения role_config из списков работающей панели. */
  roles?: Record<string, Record<string, string | number | boolean>>;
  /** id связи -> служебный пользователь. */
  service_users?: Record<string, string>;
}

/** Списки допустимых значений роли (хук options); problem: получить их не удалось. */
export type Options = (moduleId: string, role: string, server: string) => Promise<{ options: Record<string, unknown>; problem: string | null }>;

export interface Deferred { server?: string; role?: string; link?: string; reason: string; /** На контроллере это уже есть и остаётся как было. */ kept: boolean }

export type ImportCandidate = Omit<Candidate, 'versions'> & {
  deferred: Deferred[];
  /** Принять заново мастером. */
  adopted: { server: string; project?: string; roles: string[] }[];
  choose: { cert_mode?: { file: string; current: string } };
};

const controllerOf = (t: Topology) => t.servers.find((s) => s.roles.includes('controller'));

/** Как зовётся контроллер в файле и здесь; null: переименовывать нечего. */
export function controllerRename(file: Topology, current: Topology): { from: string; to: string } | null {
  const from = controllerOf(file)?.id;
  const to = controllerOf(current)?.id;
  return from && to && from !== to ? { from, to } : null;
}

function renameController(file: Topology, current: Topology): { t: Topology; error: string | null } {
  const t = structuredClone(file);
  const cur = controllerOf(current);
  const rename = controllerRename(file, current);
  // имя контроллера занято в файле другим сервером (или в файле нет роли controller, а имя есть)
  if (cur && controllerOf(file)?.id !== cur.id && file.servers.some((s) => s.id === cur.id)) {
    return { t, error: `Имя сервера контроллера "${cur.id}" в файле занято другим сервером: импорт невозможен.` };
  }
  if (!rename) return { t, error: null };
  const id = (x: string) => (x === rename.from ? rename.to : x);
  for (const s of t.servers) s.id = id(s.id);
  for (const l of t.links) Object.assign(l, { from: id(l.from), to: id(l.to) });
  if (t.monitoring?.points) t.monitoring.points = t.monitoring.points.map(id);
  const per = t.firewall.per_server;
  if (per?.[rename.from]) {
    per[rename.to] = per[rename.from];
    delete per[rename.from];
  }
  return { t, error: null };
}

/** Сервер контроллера: имя, адрес, ingress, домены интерфейсов и их сертификаты остаются нынешними, роли складываются. */
function mergeController(t: Topology, current: Topology, registry: ModuleRegistry, choices: Choices, warnings: string[]): ImportCandidate['choose'] {
  const cur = controllerOf(current);
  if (!cur) return {};
  let srv = t.servers.find((s) => s.id === cur.id);
  if (!srv) t.servers.unshift((srv = { id: cur.id, roles: [] }));
  srv.roles = [...new Set([...cur.roles, ...srv.roles])];
  if (cur.address) srv.address = cur.address;
  else {
    delete srv.address;
    warnings.push(`Адрес сервера контроллера не задан: адрес из файла принадлежит прежнему контроллеру и не берётся. Задайте его на экране «Топология».`);
  }
  if (cur.ingress) srv.ingress = cur.ingress;
  for (const [role, cfg] of Object.entries(cur.role_config ?? {})) (srv.role_config ??= {})[role] = structuredClone(cfg);
  for (const role of cur.roles) {
    const id = role === 'ingress' ? `ingress-${cur.ingress}` : registry.roleOwner(role)?.module.id;
    if (id && current.modules[id]) t.modules[id] ??= structuredClone(current.modules[id]);
  }

  // домены интерфейсов: встроенные роли и сайты только для администратора
  const changed = new Set<string>();
  const own = new Set<string>();
  for (const role of srv.roles) {
    for (const e of [(BUILTIN_ROLES[role] ?? registry.roleOwner(role)?.role)?.expose ?? []].flat()) {
      const now = e.domain_key && (BUILTIN_ROLES[role] || e.admin_only) ? current.domains[e.domain_key] : undefined;
      const before = t.domains[e.domain_key!];
      if (now === undefined) {
        // отдельный домен Komodo прежнего контроллера: здесь агенты подключаются через домен Orbit
        if (e.domain_optional && before !== undefined) {
          changed.add(before);
          delete t.domains[e.domain_key!];
        }
        continue;
      }
      if (before !== undefined && before !== now) changed.add(before);
      own.add(now);
      t.domains[e.domain_key!] = now;
    }
  }

  const id = `ingress-${srv.ingress}`;
  const mine = current.modules[id];
  if (!cur.ingress || !mine) return {};
  const theirs = t.modules[id];
  const schema = registry.configSchema(id) as { properties?: { cert_mode?: { default?: string } } } | null;
  const def = schema?.properties?.cert_mode?.default;
  const mode = (m: TopologyModule | undefined) => (m?.config?.cert_mode as string | undefined) ?? def;
  const out: TopologyModule = structuredClone(theirs ?? mine);
  const config: Record<string, unknown> = { ...(out.config ?? {}) };
  const now = mine.config ?? {};
  const differ = !!theirs && mode(theirs) !== mode(mine);
  const useFile = differ && choices.cert_mode === 'file';
  if (!useFile) {
    for (const k of ['cert_mode', 'acme_email', 'acme_server', 'acme_ca']) {
      if (now[k] === undefined) delete config[k];
      else config[k] = now[k];
    }
  }
  // свойства хоста, а не описания
  if (now.ipv6 !== undefined) config.ipv6 = now.ipv6;
  const certs = structuredClone((theirs?.config?.custom_certs ?? {}) as Record<string, unknown>);
  for (const d of [...changed, ...own]) delete certs[d];
  for (const d of own) {
    const c = (now.custom_certs as Record<string, unknown> | undefined)?.[d];
    if (c) certs[d] = structuredClone(c);
  }
  // свои сертификаты допустимы только в режиме custom
  if ((config.cert_mode ?? def) === 'custom' && Object.keys(certs).length) config.custom_certs = certs;
  else delete config.custom_certs;
  t.modules[id] = { ...out, config };
  return differ && !choices.cert_mode ? { cert_mode: { file: String(mode(theirs)), current: String(mode(mine)) } } : {};
}

/** Домены интерфейсов контроллера без своего сертификата при cert_mode custom. */
function uncertified(t: Topology, registry: ModuleRegistry): string[] {
  const srv = controllerOf(t);
  const config = srv ? t.modules[`ingress-${srv.ingress}`]?.config : undefined;
  if (config?.cert_mode !== 'custom') return [];
  const certs = (config.custom_certs ?? {}) as Record<string, unknown>;
  const domains = srv!.roles.flatMap((role) => [(BUILTIN_ROLES[role] ?? registry.roleOwner(role)?.role)?.expose ?? []].flat()
    .flatMap((e) => (e.domain_key && (BUILTIN_ROLES[role] || e.admin_only) ? [t.domains[e.domain_key]] : [])));
  return [...new Set(domains.filter((d) => d && !certs[d]))];
}

const needs = (registry: ModuleRegistry, moduleId: string, role: RoleSpec) => [...(role.requires ?? []), ...(registry.get(moduleId)?.requires ?? [])].map((r) => r.capability);
const gives = (registry: ModuleRegistry, moduleId: string, role: RoleSpec) => [...(role.provides ?? []), ...(registry.get(moduleId)?.provides ?? [])].map((c) => c.capability);
const same = (list: unknown, value: unknown) => Array.isArray(list) && list.some((x) => isDeepStrictEqual(x && typeof x === 'object' ? (x as { const?: unknown }).const : x, value));

/**
 * Откладываются: роли с обязательными значениями из списков чужой работающей службы (профиль ноды), каскады,
 * и всё, чему нужна возможность отложенной или принятой роли. Принятые установки убираются из файла целиком.
 */
async function defer(t: Topology, draft: Topology, applied: Topology | null, registry: ModuleRegistry, choices: Choices, options: Options, warnings: string[]) {
  const deferred: Deferred[] = [];
  const adopted: ImportCandidate['adopted'] = [];
  const live = applied ? placedRoles(applied, registry) : [];
  const fileRoles = placedRoles(t, registry);
  /** Возможности, которые были в файле и пропали. */
  const lost = new Set<string>();
  const lose = (role: string) => {
    const owner = registry.roleOwner(role);
    if (owner) for (const c of gives(registry, owner.module.id, owner.role)) lost.add(c);
  };
  const drop = (s: TopologyServer, role: string) => {
    s.roles = s.roles.filter((r) => r !== role);
    delete s.role_config?.[role];
    if (s.role_config && !Object.keys(s.role_config).length) delete s.role_config;
  };
  const wasHere = (server: string, role: string) => draft.servers.find((s) => s.id === server && s.roles.includes(role) && !isAdopted(s, role));
  const postpone = (s: TopologyServer, role: string, reason: string) => {
    const cur = wasHere(s.id, role);
    deferred.push({ server: s.id, role, reason, kept: !!cur });
    if (!cur) {
      drop(s, role);
      lose(role);
    } else if (cur.role_config?.[role]) (s.role_config ??= {})[role] = structuredClone(cur.role_config[role]);
    else delete s.role_config?.[role];
  };

  const external = new Set<string>();
  /** Серверы, где часть работающего из файла сейчас не добавляется: по ним нельзя судить о нужных правилах файрвола. Значение: отложенные каскады. */
  const partial = new Map<string, string[]>();
  const hold = (server: string, link?: string) => partial.set(server, [...(partial.get(server) ?? []), ...(link ? [link] : [])]);
  for (const s of t.servers) {
    const here = draft.servers.find((x) => x.id === s.id);
    // принятые здесь установки импорт не трогает: роль из файла уступает, принятую вернёт buildCandidate
    for (const role of s.roles.filter((r) => here && isAdopted(here, r) && !isAdopted(s, r))) {
      drop(s, role);
      warnings.push(`Роль ${role} на сервере ${s.id} здесь принята мастером: из файла она не берётся, принятая установка остаётся.`);
    }
    const taken = s.roles.filter((r) => isAdopted(s, r));
    /** Роли, которые здесь поставил Orbit: остаются, а не исчезают под видом «принять заново». */
    const ours = taken.filter((r) => wasHere(s.id, r));
    const notOurs = (roles: string[]) => roles.filter((r) => !ours.includes(r));
    // уже стоящее здесь (принято заново или поставлено Orbit) принимать не нужно
    const absent = (roles: string[]) => roles.filter((r) => !here?.roles.includes(r));
    for (const a of s.adopted ?? []) if (absent(Object.keys(a.roles)).length) adopted.push({ server: s.id, project: a.project, roles: absent(Object.keys(a.roles)) });
    for (const a of s.adopted_static ?? []) if (absent([a.role]).length) adopted.push({ server: s.id, roles: [a.role] });
    for (const role of notOurs(taken)) {
      drop(s, role);
      lose(role);
      // уже принята заново на этом контроллере: её вернёт buildCandidate
      if (!here?.roles.includes(role)) hold(s.id);
    }
    for (const role of ours) {
      deferred.push({ server: s.id, role, reason: 'в файле установка принята, а здесь роль поставил Orbit: остаётся нынешняя', kept: true });
      const cfg = here!.role_config?.[role];
      if (cfg) (s.role_config ??= {})[role] = structuredClone(cfg);
      else delete s.role_config?.[role];
      const owner = registry.roleOwner(role);
      if (owner && draft.modules[owner.module.id]) t.modules[owner.module.id] = structuredClone(draft.modules[owner.module.id]);
      for (const e of [owner?.role.expose ?? []].flat()) {
        if (e.domain_key && draft.domains[e.domain_key] !== undefined) t.domains[e.domain_key] = draft.domains[e.domain_key];
      }
    }
    delete s.adopted;
    delete s.adopted_static;
    if (s.ingress === EXTERNAL_INGRESS) {
      delete s.ingress;
      if (here?.ingress && here.ingress !== EXTERNAL_INGRESS && here.roles.includes('ingress')) {
        s.ingress = here.ingress;
        if (!s.roles.includes('ingress')) s.roles.push('ingress');
        const id = `ingress-${here.ingress}`;
        if (draft.modules[id]) t.modules[id] ??= structuredClone(draft.modules[id]);
      } else if (here?.ingress !== EXTERNAL_INGRESS) external.add(s.id);
      // чужой ingress уже принят здесь: его вернёт buildCandidate
    }
    // свой сертификат оставленного сайта переезжает вместе с его доменом
    const id = `ingress-${s.ingress}`;
    const certs = draft.modules[id]?.config?.custom_certs as Record<string, unknown> | undefined;
    const config = t.modules[id]?.config;
    if (!certs || config?.cert_mode !== 'custom') continue;
    for (const role of ours) {
      for (const e of [registry.roleOwner(role)?.role.expose ?? []].flat()) {
        const domain = e.domain_key ? t.domains[e.domain_key] : undefined;
        if (domain && certs[domain]) config.custom_certs = { ...(config.custom_certs as object), [domain]: structuredClone(certs[domain]) };
      }
    }
  }
  for (const s of t.servers.filter((x) => external.has(x.id))) {
    for (const role of [...s.roles]) {
      if (registry.roleOwner(role)?.role.expose) postpone(s, role, 'на сервере был чужой ingress: сначала примите установку заново мастером');
    }
  }

  for (const s of t.servers) {
    for (const role of [...s.roles]) {
      if (deferred.some((d) => d.server === s.id && d.role === role)) continue;
      const owner = registry.roleOwner(role);
      const required = (owner && (registry.roleConfigSchema(owner.module.id, role)?.required as string[] | undefined)) ?? [];
      if (!owner?.module.hooks?.options || !required.length || !needs(registry, owner.module.id, owner.role).length) continue;
      const chosen = choices.roles?.[`${s.id}/${role}`];
      if (chosen) (s.role_config ??= {})[role] = { ...s.role_config?.[role], ...chosen };
      const missing = needs(registry, owner.module.id, owner.role).find((c) => !capabilityProvider(live, registry, c, s.id));
      if (missing) {
        postpone(s, role, `служба с возможностью ${missing} ещё не применена: запустите её и продолжите импорт`);
        continue;
      }
      const got = await options(owner.module.id, role, s.id);
      for (const field of required) {
        const value = s.role_config?.[role]?.[field];
        const list = got.options[field];
        if (list === undefined && !got.problem) continue;
        if (same(list, value)) continue;
        postpone(s, role, got.problem && !Array.isArray(list) ? `список значений ${field} не получен: ${got.problem}` : `значения ${field} из файла в списке работающей службы нет: выберите его из списка`);
        break;
      }
    }
  }

  // всё, чему нужна пропавшая возможность, которую больше никто здесь не даёт
  for (let again = true; again;) {
    again = false;
    const provided = new Set([...placedRoles(t, registry), ...placedRoles(draft, registry).filter((p) => isAdopted(p.server, p.name))]
      .flatMap((p) => (p.moduleId ? gives(registry, p.moduleId, p.role) : [])));
    for (const s of t.servers) {
      for (const role of [...s.roles]) {
        const owner = registry.roleOwner(role);
        const missing = owner && needs(registry, owner.module.id, owner.role).find((c) => lost.has(c) && !provided.has(c));
        if (!missing || deferred.some((d) => d.server === s.id && d.role === role)) continue;
        postpone(s, role, `нужна возможность ${missing} отложенной или принятой роли`);
        again = true;
      }
    }
  }

  // каскады: служебный пользователь и профили нод живут в службе, дающей link_options
  const hub = fileRoles.find((p) => p.role.link_options && p.moduleId && registry.get(p.moduleId)?.hooks?.options);
  const hubLive = hub && live.find((p) => p.moduleId === hub.moduleId && p.name === hub.name);
  const links = [];
  let users: Awaited<ReturnType<Options>> | undefined;
  for (const l of t.links) {
    const cur = draft.links.find((x) => x.id === l.id);
    const chosen = choices.service_users?.[l.id];
    if (chosen) l.service_user = chosen;
    let reason: string | null = null;
    if (hub && !hubLive) reason = 'панель ещё не применена: каскад добавится после «Продолжить импорт»';
    else if (deferred.some((d) => !d.kept && (d.server === l.from || d.server === l.to))) reason = 'отложены роли на одном из концов каскада';
    else if (hubLive && l.service_user) {
      users ??= await options(hubLive.moduleId!, hubLive.name, hubLive.server.id);
      if (!same(users.options.service_user, l.service_user)) reason = users.problem ? `список служебных пользователей не получен: ${users.problem}` : 'служебного пользователя из файла в панели нет: выберите из списка';
    }
    if (!reason) links.push(l);
    else {
      deferred.push({ link: l.id, reason, kept: !!cur });
      if (cur) links.push(structuredClone(cur));
    }
  }
  for (const x of deferred.filter((d) => !d.kept)) {
    const link = x.link ? t.links.find((l) => l.id === x.link) : undefined;
    if (link) for (const id of [link.from, link.to]) hold(id, link.id);
    else if (x.server) hold(x.server);
  }
  t.links = links;
  return { deferred, adopted, partial };
}

/**
 * UFW на сервере с неполным составом ролей удалил бы порты того, что там уже работает (правила с меткой orbit:).
 * Если сейчас сервер не под manage, управление не включается; следующий проход с полным составом вернёт его из файла.
 */
function holdFirewall(t: Topology, draft: Topology, partial: Map<string, string[]>, warnings: string[]) {
  for (const [id, links] of partial) {
    const fw = t.firewall.per_server?.[id];
    if (!fw?.manage || draft.firewall.per_server?.[id]?.manage) continue;
    delete fw.manage;
    delete fw.close_published;
    delete fw.delete_foreign;
    const what = links.length ? `отложен каскад ${links.join(', ')} или часть ролей` : 'часть его ролей отложена или ещё не принята';
    warnings.push(`Файрвол сервера ${id} пока не берётся под управление: ${what}, UFW закрыл бы их порты. Управление вернётся после «Продолжить импорт»; если завершить импорт раньше, включите его на странице сервера.`);
  }
}

/** 11: импорт это файл целиком, поэтому правки, применённые после него, называются до замены черновика. */
function replacedByImport(applied: Topology, next: Topology): string[] {
  const out: string[] = [];
  for (const s of applied.servers) {
    const n = next.servers.find((x) => x.id === s.id);
    if (!n) out.push(`сервер ${s.id}`);
    else {
      for (const r of s.roles.filter((x) => !n.roles.includes(x))) out.push(`роль ${r} на ${s.id}`);
      const rest = (x: TopologyServer) => ({ ...x, roles: [] });
      if (!isDeepStrictEqual(rest(s), rest(n))) out.push(`параметры сервера ${s.id}`);
    }
  }
  for (const l of applied.links) if (!isDeepStrictEqual(l, next.links.find((x) => x.id === l.id))) out.push(`каскад ${l.id}`);
  for (const key of ['domains', 'modules', 'firewall', 'backups', 'maintenance', 'monitoring', 'notifications'] as const) {
    const after = (next[key] ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries((applied[key] ?? {}) as Record<string, unknown>)) if (!isDeepStrictEqual(v, after[k])) out.push(`${key}.${k}`);
  }
  return out;
}

export async function buildImportCandidate(input: { file: Topology; draft: Topology; applied: Topology | null; registry: ModuleRegistry; variables: string[]; choices: Choices; options: Options }): Promise<ImportCandidate> {
  const { draft, applied, registry, choices } = input;
  // списки берутся из одной панели: хук зовётся один раз на модуль и роль, а не на каждый сервер
  const cache = new Map<string, ReturnType<Options>>();
  const options: Options = (moduleId, role, server) => {
    const key = `${moduleId}/${role}`;
    if (!cache.has(key)) cache.set(key, input.options(moduleId, role, server));
    return cache.get(key)!;
  };
  const warnings: string[] = [];
  const { t, error } = renameController(input.file, draft);
  if (error) {
    return { topology: draft, errors: [{ rule: 'R6', severity: 'error', path: 'servers', message: error, hint: 'Переименуйте этот сервер в файле или установите контроллер с другим именем сервера.' }], secrets: [], warnings, deferred: [], adopted: [], choose: {} };
  }
  const choose = mergeController(t, draft, registry, choices, warnings);
  const { deferred, adopted, partial } = await defer(t, draft, applied, registry, choices, options, warnings);
  holdFirewall(t, draft, partial, warnings);
  if (!draft.notifications?.deadman_url) warnings.push('Адрес внешнего сервиса «мёртвого человека» не переносится: если он был, задайте его в «Настройках».');
  const versions = { modules: {}, adopted: {} };
  const { topology, errors, secrets, warnings: rollback } = buildCandidate({ target: t, draft, applied, versions, current: versions, registry, variables: input.variables, askNested: true });
  if (choose.cert_mode) errors.push({ rule: 'schema', severity: 'error', path: 'choose.cert_mode', message: 'Способ выпуска сертификатов в файле и на этом контроллере разный.', hint: 'Выберите, какой оставить.' });
  const current = controllerOf(draft);
  const wasCustom = !!current && draft.modules[`ingress-${current.ingress}`]?.config?.cert_mode === 'custom';
  const lacking = choices.cert_mode === 'file' && !wasCustom ? uncertified(topology, registry) : [];
  if (lacking.length) {
    const id = `ingress-${controllerOf(topology)!.ingress}`;
    errors.push({ rule: 'schema', severity: 'error', path: `modules.${id}.config.custom_certs`, message: `При своих сертификатах у доменов ${lacking.join(', ')} их нет: вход в Orbit и Komodo пропадёт.`, hint: `Выберите нынешний способ (cert_mode: current). Свои сертификаты этих доменов вводятся в форме модуля ${id} (custom_certs) после импорта, вместе со сменой способа.` });
  }
  const gone = applied ? replacedByImport(applied, topology) : [];
  if (gone.length) warnings.push(`Относительно применённой топологии будет удалено или заменено: ${gone.join(', ')}.`);
  // при заданном списке адресов ingress откроет Orbit и всем серверам топологии: незнакомые адреса называются до применения
  const known = new Set((applied ?? draft).servers.map((s) => s.address));
  const fresh = [...new Set(topology.servers.flatMap((s) => (s.address && !known.has(s.address) ? [s.address] : [])))];
  if (fresh.length && topology.firewall.admin_allow_from.length) warnings.push(`После применения доступ к Orbit откроется новым адресам серверов: ${fresh.join(', ')}. Проверьте, что это ваши серверы.`);
  return { topology, errors, secrets, warnings: [...rollback, ...warnings], deferred, adopted, choose };
}
