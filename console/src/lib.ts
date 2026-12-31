// Чистые функции Console без DOM: сопоставление ошибок по path, разбор diff, подстановка options в схему.
// Console не знает ничего про конкретные модули: всё приходит из /api/modules и черновика.
import { FIELD_HOME, moduleHome, SERVICE } from './fieldHome.ts';
import { text } from './text.ts';

export interface Issue {
  rule: string;
  severity: 'error' | 'warning';
  path: string;
  message: string;
  hint: string;
  server?: string;
}

/** Чужой ingress на сервере принятой установки; то же значение, что в server/src/topology/types.ts (Docker-сборка консоли сервер не видит). */
export const EXTERNAL_INGRESS = 'external';
/** Запись принятого compose-проекта: приходит готовой из обнаружения, Console её не собирает. */
export interface AdoptedEntry { project: string; run_directory: string; files: string[]; level: 'observe' | 'manage'; roles: Record<string, unknown> }
export interface TServer { id: string; address?: string; roles: string[]; ingress?: string; adopted?: AdoptedEntry[]; adopted_static?: { role: string; root: string }[]; role_config?: Record<string, Record<string, unknown>> }
export interface TModule { auto_update?: boolean; allow_latest?: boolean; config?: Record<string, unknown> }
export interface TLink { id: string; kind: 'cascade'; from: string; to: string; outbound: 'vless' | 'hysteria2'; bridge_port: number; expected_exit_ip: string; thresholds?: Thresholds; service_user?: string }
export interface Thresholds { failure?: number; success?: number }
export interface TMonitoring { points?: string[]; interval_seconds?: number; thresholds?: Thresholds }
export interface Topology {
  version: 1;
  servers: TServer[];
  modules: Record<string, TModule>;
  domains: Record<string, string>;
  links: TLink[];
  firewall: { admin_allow_from: string[]; [k: string]: unknown };
  monitoring?: TMonitoring;
  backups?: TBackups;
  maintenance?: { update_window_minutes?: number };
  notifications?: { deadman_url?: string | null };
  [k: string]: unknown;
}

export interface ModuleRole { name: string; title: string; description?: string; optional: boolean; placement?: string; expose?: unknown; config_schema?: Record<string, unknown> | null; requires?: string[]; requires_role?: string; requires_address?: boolean; provides?: string[]; has_backup?: boolean; has_login?: boolean }
export interface ModuleInfo { /** Есть источники новых версий. */ updatable?: boolean; id: string; title: string; version: string; roles: ModuleRole[]; config_schema: Record<string, unknown> | null; presets?: { title: string; roles: string[] }[] }

/** Ошибки поля: точное совпадение path; deep = и вложенные (servers[0] включает servers[0].roles[1]). */
export function issuesAt(issues: Issue[], path: string, deep = false): Issue[] {
  const at = issues.filter((i) => i.path === path || (deep && (i.path.startsWith(`${path}.`) || i.path.startsWith(`${path}[`))));
  // «Нужен IP-адрес сервера» приходит от каждого сервера, которому он нужен
  return at.filter((i, n) => at.findIndex((x) => x.path === i.path && x.message === i.message) === n);
}

/** Роли, которые можно назначить вручную: без повторов (monitoring есть и в ядре, ingress у двух модулей) и без тех, что ядро ставит само (placement). */
export const assignableRoles = (modules: ModuleInfo[]): string[] => [...new Set(['controller', 'monitoring', ...modules.flatMap((m) => m.roles.filter((r) => !r.placement).map((r) => r.name))])];

export type RoleTitle = (role: string, module?: string) => string;
/** Название роли из манифеста. Без модуля одноимённые роли с разными названиями (ingress) не различить: остаётся имя. */
export const roleTitles = (modules: ModuleInfo[]): RoleTitle => (role, module) => {
  const found = new Set(modules.filter((m) => !module || m.id === module).flatMap((m) => m.roles.filter((r) => r.name === role).map((r) => r.title)));
  return found.size === 1 ? [...found][0] : role === 'controller' ? text.lib.controller : role;
};
/** «Панель Remnawave (panel)»: имя остаётся, оно стоит в файлах и журналах. */
export const withName = (title: string, name: string): string => (title === name ? name : `${title} (${name})`);

/** Копия объекта без ключей. */
export function omit<T extends object>(o: T, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
}

export type DiffLine = { kind: 'add' | 'del' | 'hunk' | 'meta' | 'ctx'; text: string };

export function parseDiff(diff: string): DiffLine[] {
  return diff.split('\n').map((text): DiffLine => {
    if (text.startsWith('+++') || text.startsWith('---')) return { kind: 'meta', text };
    if (text.startsWith('@@')) return { kind: 'hunk', text };
    if (text.startsWith('+')) return { kind: 'add', text };
    if (text.startsWith('-')) return { kind: 'del', text };
    return { kind: 'ctx', text };
  });
}

type Option = string | number | boolean | { const: unknown; title?: string };

/**
 * Подставляет допустимые значения хука options в свойства схемы верхнего уровня:
 * скаляры -> enum, {const,title} (формат хука, как oneOf JSON Schema) -> oneOf. Ключи $schema/$id убираются: ajv формы их не разбирает.
 * shortcut: формат зафиксирован в server/src/render/README.md; ключ = имя свойства верхнего уровня, вложенные поля не поддержаны.
 */
export function applyOptions(schema: Record<string, unknown>, options: Record<string, unknown>): Record<string, unknown> {
  const rest = omit(schema, '$schema', '$id');
  const props = (rest.properties ?? {}) as Record<string, Record<string, unknown>>;
  const out: Record<string, Record<string, unknown>> = { ...props };
  for (const [key, list] of Object.entries(options)) {
    if (!out[key] || !Array.isArray(list) || list.length === 0) continue;
    const field = omit(out[key], 'enum', 'oneOf');
    out[key] = (list as Option[]).every((o) => typeof o === 'object' && o !== null)
      ? { ...field, oneOf: (list as { const: unknown; title?: string }[]).map((o) => ({ const: o.const, title: o.title ?? String(o.const) })) }
      : { ...field, enum: list };
  }
  return { ...rest, properties: out };
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
/** Маркер секрета в черновике (writeOnly-поля): значения секретов Console не получает. */
export const isSecretMarker = (x: unknown): boolean => isObj(x) && x.$secret === 'set';

/** Копия значения без маркеров секретов: в форме поле пустое, а не объект там, где схема ждёт строку. */
export function hideMarkers(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(hideMarkers);
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([, x]) => !isSecretMarker(x)).map(([k, x]) => [k, hideMarkers(x)]));
}

/** Возвращает маркеры из original туда, где форма оставила поле пустым («не менять»); введённое значение побеждает. */
export function restoreMarkers(form: unknown, original: unknown): unknown {
  if (!isObj(form) || !isObj(original)) return form;
  const out = { ...form };
  for (const [k, o] of Object.entries(original)) {
    if (isSecretMarker(o)) {
      if (out[k] === undefined || out[k] === '') out[k] = o;
    } else out[k] = restoreMarkers(out[k], o);
  }
  return out;
}

/** Ошибки required по полям с маркером (секрет задан) и вызванные ими if/then не показываем. */
export function dropSecretErrors<E extends { name?: string; params?: Record<string, unknown> }>(errors: E[], value: unknown): E[] {
  const keys = new Set<string>();
  const collect = (v: unknown) => isObj(v) && Object.entries(v).forEach(([k, x]) => (isSecretMarker(x) ? keys.add(k) : collect(x)));
  collect(value);
  const secret = (e: E) => e.name === 'required' && keys.has(String(e.params?.missingProperty));
  return errors.some(secret) ? errors.filter((e) => !secret(e) && e.name !== 'if') : errors;
}

/** Ошибка формы по-русски: проверка отдаёт английский текст, разбирается только известное. */
export function ruFormError<E extends { name?: string; message?: string }>(e: E): E {
  const t = text.form.errors;
  const last = /(\S+?)\.?$/.exec(e.message ?? '')?.[1] ?? '';
  const ru = e.name === 'required' ? t.required
    : e.name === 'minimum' ? t.minimum(last) : e.name === 'maximum' ? t.maximum(last)
    : e.name && Object.hasOwn(t.plain, e.name) ? t.plain[e.name as keyof typeof t.plain] : undefined;
  return ru ? { ...e, message: ru } : e;
}

/** uiSchema для writeOnly-полей по схеме (без кода модуля): поле пароля и подсказка; additionalProperties-словари тоже. */
export function secretUiSchema(schema: Record<string, unknown>, value: unknown, hints: { set: string; hidden: string }): Record<string, unknown> {
  const ui: Record<string, unknown> = {};
  const val = isObj(value) ? value : {};
  const field = (sub: unknown, v: unknown): Record<string, unknown> | undefined => {
    if (!isObj(sub)) return undefined;
    // схема модуля может задать виджет сама (многострочный PEM не вводится в однострочное поле)
    const widget = typeof sub['ui:widget'] === 'string' ? sub['ui:widget'] : undefined;
    if (sub.writeOnly === true) return { 'ui:widget': widget ?? 'password', 'ui:help': isSecretMarker(v) ? hints.set : hints.hidden };
    const inner = secretUiSchema(sub, v, hints);
    return Object.keys(inner).length ? inner : widget ? { 'ui:widget': widget } : undefined;
  };
  for (const [k, sub] of Object.entries(isObj(schema.properties) ? schema.properties : {})) {
    const u = field(sub, val[k]);
    if (u) ui[k] = u;
  }
  const dict = field(schema.additionalProperties, undefined);
  if (dict) ui.additionalProperties = dict;
  return ui;
}

/** Добавляет роль серверу (без дублей) либо убирает её вместе с role_config и записью о принятии. Возвращает новую топологию. */
export function setRole(t: Topology, serverId: string, role: string, on: boolean): Topology {
  return {
    ...t,
    servers: t.servers.map((s) => {
      if (s.id !== serverId) return s;
      if (on) return s.roles.includes(role) ? s : { ...s, roles: [...s.roles, role] };
      const left = omit(s.role_config ?? {}, role) as Record<string, Record<string, unknown>>;
      const next = { ...s, roles: s.roles.filter((r) => r !== role) };
      if (s.role_config) next.role_config = left;
      if (s.adopted) next.adopted = s.adopted.map((a) => ({ ...a, roles: omit(a.roles, role) })).filter((a) => Object.keys(a.roles).length);
      if (s.adopted_static) next.adopted_static = s.adopted_static.filter((a) => a.role !== role);
      // внешний ingress допустим только рядом с принятой установкой (R4)
      if (s.ingress === EXTERNAL_INGRESS && !next.adopted?.length && !next.adopted_static?.length) delete next.ingress;
      return next;
    }),
  };
}

// Принятие существующих установок
export const adoptedProject = (s: TServer | undefined, role: string): string | undefined => s?.adopted?.find((a) => Object.hasOwn(a.roles, role))?.project ?? s?.adopted_static?.find((a) => a.role === role)?.root;
export const ownerOf = (modules: ModuleInfo[], role: string) => modules.find((m) => m.roles.some((r) => r.name === role));

export const domainKeysOf = (m: ModuleInfo | undefined, role: string): string[] => [m?.roles.find((r) => r.name === role)?.expose ?? []].flat().flatMap((e) => (e as { domain_key?: string }).domain_key ?? []);

/** Убирает роль; если она была принята, убирает её домены и выключает модуль без ролей и параметров: его обязательные параметры не дали бы сохранить черновик. */
export function removeRole(t: Topology, modules: ModuleInfo[], serverId: string, role: string): Topology {
  const was = adoptedProject(t.servers.find((s) => s.id === serverId), role) !== undefined;
  const next = setRole(t, serverId, role, false);
  const m = ownerOf(modules, role);
  if (!was || !m) return next;
  if (!next.servers.some((s) => s.roles.includes(role))) next.domains = domainKeysOf(m, role).reduce((d, k) => omit(d, k) as Record<string, string>, next.domains);
  if (next.servers.some((s) => m.roles.some((r) => s.roles.includes(r.name))) || Object.keys(next.modules[m.id]?.config ?? {}).length) return next;
  return { ...next, modules: omit(next.modules, m.id) as Record<string, TModule> };
}

/** Роль, которая уже стоит на сервере и этой установке не принадлежит: принять вторую значило бы вытеснить первую. */
export const roleTaken = (s: TServer | undefined, owner: string, roles: string[]): string | undefined => roles.find((r) => s?.roles.includes(r) && adoptedProject(s, r) !== owner);

/** Записывает принятые роли в черновик: сервер, роли, внешний ingress, модули (и бэкап), домен, если на сервере он найден один. */
export function adoptRoles(t: Topology, modules: ModuleInfo[], serverId: string, what: { entry: AdoptedEntry } | { static: { role: string; root: string } }, domains: Record<string, string[]>): Topology {
  const roles = 'entry' in what ? Object.keys(what.entry.roles) : [what.static.role];
  let next = t.servers.some((s) => s.id === serverId) ? t : { ...t, servers: [...t.servers, { id: serverId, roles: [] }] };
  for (const r of roles) next = setRole(next, serverId, r, true);
  const exposes = roles.flatMap((role) => domainKeysOf(ownerOf(modules, role), role).map((key) => ({ role, key })));
  next = {
    ...next,
    servers: next.servers.map((s) => {
      if (s.id !== serverId) return s;
      const x = { ...s };
      if ('entry' in what) x.adopted = [...(s.adopted ?? []).filter((a) => a.project !== what.entry.project), what.entry];
      else x.adopted_static = [...(s.adopted_static ?? []).filter((a) => a.role !== what.static.role), what.static];
      if (!s.ingress && exposes.length) x.ingress = EXTERNAL_INGRESS;
      return x;
    }),
  };
  const enable = modules.filter((m) => m.roles.some((r) => roles.includes(r.name) || r.placement === 'has-backup'));
  next.modules = { ...Object.fromEntries(enable.map((m) => [m.id, {}])), ...next.modules };
  for (const { role, key } of exposes) if (!next.domains[key] && domains[role]?.length === 1) next = setDomain(next, key, domains[role][0]);
  return next;
}
/** Расхождение принятой установки (GET /api/adoption/drift). */
export interface DriftItem { id: string; project: string | null; stack: string | null; text: string; accept: 'record' | 'draft' | 'repin' | null; restore: 'env' | 'pin' | 'plan' | null; entry?: AdoptedEntry; pin?: { module: string; image: string } }
export interface ServerDrift { server: string; at: string | null; error: { at: string; message: string } | null; items: DriftItem[]; risks: string[] }

/** «Принять» новый состав проекта: запись меняется в черновике, действует после плана. */
export const replaceAdopted = (t: Topology, serverId: string, entry: AdoptedEntry): Topology => ({
  ...t, servers: t.servers.map((s) => (s.id !== serverId ? s : { ...s, adopted: s.adopted?.map((a) => (a.project === entry.project ? { ...entry, level: a.level } : a)) })),
});

export const setLevel = (t: Topology, serverId: string, project: string, level: AdoptedEntry['level']): Topology => ({
  ...t, servers: t.servers.map((s) => (s.id === serverId ? { ...s, adopted: s.adopted?.map((a) => (a.project === project ? { ...a, level } : a)) } : s)),
});
/** Возвращает в черновик принятый проект, снятие которого ещё не применено: запись, параметры ролей и модулей, домены. */
export function restoreAdopted(t: Topology, applied: Topology, modules: ModuleInfo[], serverId: string, entry: AdoptedEntry): Topology {
  const next = adoptRoles(t, modules, serverId, { entry }, {});
  const was = applied.servers.find((s) => s.id === serverId);
  for (const role of Object.keys(entry.roles)) {
    const m = ownerOf(modules, role);
    if (m && !t.modules[m.id] && applied.modules[m.id]) next.modules[m.id] = applied.modules[m.id];
    for (const k of domainKeysOf(m, role)) if (!next.domains[k] && applied.domains[k]) next.domains = { ...next.domains, [k]: applied.domains[k] };
    const config = was?.role_config?.[role];
    if (config) next.servers = next.servers.map((s) => (s.id === serverId ? { ...s, role_config: { ...s.role_config, [role]: config } } : s));
  }
  return next;
}
export interface DiscoveredProject { name: string; status: 'recognized' | 'partial' | 'unrecognized'; notes: string[] }
/** Почему «Управление» недоступно; null: доступно. */
export function manageRefusal(a: AdoptedEntry, found: DiscoveredProject | undefined): string | null {
  if (Object.keys(a.roles).length > 1) return text.lib.manyRoles;
  if (!found) return text.lib.discoverFirst;
  return found.status !== 'recognized' ? text.lib.partial(found.notes.join('; ')) : null;
}

/** Ключи доменов, нужные размещённым ролям (domain_key из expose), плюс уже заданные. */
export function domainKeys(t: Topology, modules: ModuleInfo[]): string[] {
  const keys = new Set(Object.keys(t.domains));
  const placed = new Set(t.servers.flatMap((s) => s.roles));
  if (placed.has('controller')) keys.add('controller'); // встроенная роль ядра; домен komodo необязателен
  for (const m of modules)
    for (const r of m.roles) {
      if (!placed.has(r.name)) continue;
      for (const e of [r.expose].flat()) {
        const k = (e as { domain_key?: string } | undefined)?.domain_key;
        if (k) keys.add(k);
      }
    }
  return [...keys];
}

export interface StepLike { server: string; stack: string }
/** Шаги по серверам и стекам, порядок появления сохраняется. */
export function groupSteps<T extends StepLike>(steps: T[]): { server: string; stacks: { stack: string; steps: T[] }[] }[] {
  const out: { server: string; stacks: { stack: string; steps: T[] }[] }[] = [];
  for (const s of steps) {
    let srv = out.find((x) => x.server === s.server);
    if (!srv) out.push((srv = { server: s.server, stacks: [] }));
    let st = srv.stacks.find((x) => x.stack === s.stack);
    if (!st) srv.stacks.push((st = { stack: s.stack, steps: [] }));
    st.steps.push(s);
  }
  return out;
}

// Файрвол сервера: типы ответа GET /api/firewall и чистые функции показа.
export type FwPort = number | [number, number];
export interface FirewallRuleLine { port: FwPort; proto: 'tcp' | 'udp'; from: string | null; tag: string }
export interface ObservedRule { port: FwPort; proto: 'tcp' | 'udp' | 'any'; from: string | null; comment: string | null; v6: boolean | null; raw: string }
export interface FirewallState {
  installed: boolean; enabled: boolean; ipv6: boolean | null;
  defaults: { incoming: string; outgoing: string; routed: string } | null;
  sshd_ports: number[]; rollback_armed: boolean; rules: ObservedRule[];
  docker: {
    backend: string | null; ip_forward: boolean | null; published: { container: string; port: number; proto: 'tcp' | 'udp'; host_ip: string }[];
    user_chain?: { v4: string[] | null; v6: string[] | null };
    after?: { v4: { block: string[] | null }; v6: { block: string[] | null } };
  } | null;
}
export interface CheckResult { address: string; port: number; proto: 'tcp' | 'udp'; expect: 'open' | 'closed'; result: 'open' | 'closed' | 'filtered-pass' | 'unknown' }
export interface FirewallServer {
  id: string; address: string | null; manage: boolean;
  observed: FirewallState | null; observed_error: string | null;
  desired: FirewallRuleLine[]; warnings: string[];
  diff: { add: FirewallRuleLine[]; remove: ObservedRule[] } | null;
  foreign: ObservedRule[]; drift: string[];
  check: { at: string; from_server: string | null; status: 'done' | 'not-checked'; reason: string | null; results: CheckResult[] } | null;
}

export const fmtPort = (p: FwPort): string => (typeof p === 'number' ? String(p) : `${p[0]}:${p[1]}`);
export const fmtFrom = (from: string | null, all: string): string => from ?? all;
const sameLine = (a: FirewallRuleLine, b: FirewallRuleLine) => fmtPort(a.port) === fmtPort(b.port) && a.proto === b.proto && a.from === b.from && a.tag === b.tag;
/** Желаемое правило будет добавлено, если оно есть в diff.add. */
export const isPlannedAdd = (diff: FirewallServer['diff'], r: FirewallRuleLine): boolean => !!diff?.add.some((a) => sameLine(a, r));

/** Итог проверки снаружи: ok только при совпадении с ожиданием; unknown не выдаётся за ok. */
export function checkVerdict(c: CheckResult): 'ok' | 'mismatch' | 'unknown' {
  if (c.result === 'unknown') return 'unknown';
  // filtered-pass (порт пропущен файрволом, отказ в соединении) для expect closed значит «открыт правилом»
  if (c.expect === 'closed') return c.result === 'closed' ? 'ok' : 'mismatch';
  return c.result === 'open' || c.result === 'filtered-pass' ? 'ok' : 'mismatch';
}

export interface ClosePort { port: number; proto: 'tcp' | 'udp'; allow_from?: string[] }
export interface DockerPortRow {
  port: number; proto: 'tcp' | 'udp';
  publications: { container: string; host_ip: string }[];
  /** Наблюдаемое: closed, когда в живой DOCKER-USER есть DROP порта. */
  state: 'closed' | 'open' | 'unknown';
  /** Запись черновика close_published. */
  entry: ClosePort | undefined;
}
/** Порты Docker для экрана: опубликованные, отмеченные в черновике и оставшиеся в блоке Orbit на сервере. */
export function dockerPortRows(o: FirewallState, close: ClosePort[] = []): DockerPortRow[] {
  const d = o.docker;
  if (!d) return [];
  const drop = (lines: string[] | null | undefined) => (lines ?? []).flatMap((l) => {
    const m = / -p (tcp|udp) .*--ctorigdstport (\d+)( .*)? -j DROP$/.exec(l);
    return m ? [{ proto: m[1] as 'tcp' | 'udp', port: Number(m[2]) }] : [];
  });
  const key = (p: { port: number; proto: string }) => `${p.port}/${p.proto}`;
  const closed4 = new Set(drop(d.user_chain?.v4).map(key));
  const closed6 = new Set(drop(d.user_chain?.v6).map(key));
  const all = new Map([...d.published, ...close, ...drop(d.after?.v4.block), ...drop(d.after?.v6.block)].map((p) => [key(p), { port: p.port, proto: p.proto }]));
  return [...all].map(([k, p]) => ({
    ...p,
    publications: d.published.filter((x) => key(x) === k),
    state: !d.user_chain ? 'unknown' : d.backend === 'iptables' && closed4.has(k) && (o.ipv6 === false || d.user_chain.v6 === null || closed6.has(k)) ? 'closed' : 'open',
    entry: close.find((x) => key(x) === k),
  }));
}
/** Флажок порта: снятие убирает запись, установка добавляет без allow_from; чужие записи не меняются. */
export function toggleClose(list: ClosePort[] = [], port: number, proto: ClosePort['proto'], on: boolean): ClosePort[] {
  const has = list.some((c) => c.port === port && c.proto === proto);
  return on ? (has ? list : [...list, { port, proto }]) : list.filter((c) => c.port !== port || c.proto !== proto);
}

/** Кому порт остаётся открыт; пустой список: адреса администратора. */
export const setCloseAllow = (list: ClosePort[] = [], port: number, proto: ClosePort['proto'], allow: string[]): ClosePort[] =>
  list.map((c) => (c.port !== port || c.proto !== proto ? c : { port, proto, ...(allow.length ? { allow_from: allow } : {}) }));

type FwPerServer = { manage?: boolean; delete_foreign?: string[]; close_published?: ClosePort[]; [k: string]: unknown };
export const fwPerServer = (t: Topology, id: string): FwPerServer => ((t.firewall.per_server as Record<string, FwPerServer> | undefined)?.[id] ?? {});
/** Копия топологии с изменённым firewall.per_server.<id>. */
export function setFwPerServer(t: Topology, id: string, patch: FwPerServer): Topology {
  const per = (t.firewall.per_server as Record<string, FwPerServer> | undefined) ?? {};
  return { ...t, firewall: { ...t.firewall, per_server: { ...per, [id]: { ...per[id], ...patch } } } };
}
/** Откуда разрешён SSH сервера: выбор сервера, иначе общий, иначе адреса администратора. mode null: ещё не выбрано. */
export function sshChoice(t: Topology, id: string): { mode: 'list' | 'any' | null; list: string[]; inherited: boolean } {
  const own = (fwPerServer(t, id).ssh as { allow_from?: string[] } | undefined)?.allow_from;
  const list = own ?? (t.firewall.ssh as { allow_from?: string[] } | undefined)?.allow_from ?? t.firewall.admin_allow_from;
  const mode = list.some((a) => /\/0+$/.test(a)) ? 'any' : own || list.length ? 'list' : null;
  return { mode, list, inherited: !own && list.length > 0 };
}
export function setSshAllow(t: Topology, id: string, allow: string[]): Topology {
  return setFwPerServer(t, id, { ssh: { ...(fwPerServer(t, id).ssh as object | undefined), allow_from: allow } });
}
/** Связи, где сервер на одном из концов: они уходят вместе с ним. */
export const linksOfServer = (t: Topology, id: string): string[] => t.links.filter((l) => l.from === id || l.to === id).map((l) => l.id);
/** Следующий свободный id новой связи: link-1, link-2, ... без повторов с существующими. */
export function nextLinkId(links: { id: string }[]): string {
  const used = new Set(links.map((l) => l.id));
  let n = 1;
  while (used.has(`link-${n}`)) n++;
  return `link-${n}`;
}
/** Точки наблюдения для флажков: пустой список в топологии означает «все серверы с ролью monitoring». */
export const effectivePoints = (t: Topology, candidates: string[]): string[] => (t.monitoring?.points?.length ? t.monitoring.points : candidates);
const TG_TOKEN = /^[0-9]{3,20}:[A-Za-z0-9_-]{20,128}$/;
const TG_CHAT = /^(-?[0-9]{1,20}|@[A-Za-z0-9_]{3,64})$/;
/** Проверка полей Telegram до отправки (те же правила, что у сервера): текст ошибки по-русски или null. Пустой токен допустим: остаётся прежний. */
export function telegramFormError(token: string, chat: string, ...topics: string[]): string | null {
  if (token && !TG_TOKEN.test(token)) return text.lib.tgToken;
  if (!TG_CHAT.test(chat)) return text.lib.tgChat;
  if (topics.some((x) => x.trim() && !(Number.isInteger(Number(x)) && Number(x) >= 1))) return text.lib.tgTopic;
  return null;
}
/** Включает/снимает отметку «удалить» у чужого правила. */
export const toggleForeign = (list: string[] | undefined, raw: string, on: boolean): string[] => [...(list ?? []).filter((x) => x !== raw), ...(on ? [raw] : [])];

// ---- Инциденты, Каскады, Настройки

/** Длительность словами: «45 с», «5 мин», «2 ч 5 мин», «3 д 1 ч». Отрицательная и нечисловая даёт «—». */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const u = text.lib.units;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} ${u.s}`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} ${u.m}`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} ${u.h} ${m % 60} ${u.m}` : `${h} ${u.h}`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} ${u.d} ${h % 24} ${u.h}` : `${d} ${u.d}`;
}

export interface Incident { id: number; object: string; state: 'open' | 'closed' | 'absorbed'; cause_check: string; title: string; message: string; started_at: string; opened_at: string; closed_at: string | null; parent_id: number | null; reopen_count: number }
/** Длительность инцидента: для открытого и поглощённого до now, для закрытого до closed_at. */
export function incidentDuration(i: Pick<Incident, 'started_at' | 'closed_at'>, now: number): number {
  return (i.closed_at ? Date.parse(i.closed_at) : now) - Date.parse(i.started_at);
}

export interface MaintenanceWindow { id: number; title: string; starts_at: string; duration_minutes: number; repeat: 'none' | 'daily' | 'weekly'; scope: string[] }
export interface WindowForm { title: string; starts_at: string; duration: string; repeat: string; scope: string }
/** Форма окна в тело POST: starts_at из datetime-local (локальное время) в ISO; null, если поле не заполнено или значения вне допустимых. */
export function normalizeWindow(f: WindowForm): { title: string; starts_at: string; duration_minutes: number; repeat: 'none' | 'daily' | 'weekly'; scope: string[] } | null {
  const at = Date.parse(f.starts_at);
  const dur = Number(f.duration);
  if (!f.starts_at || Number.isNaN(at) || !Number.isInteger(dur) || dur < 1 || dur > 10080) return null;
  if (f.repeat !== 'none' && f.repeat !== 'daily' && f.repeat !== 'weekly') return null;
  const scope = f.scope.split(/[\s,]+/).filter(Boolean); // пусто = «всё»
  return { title: f.title.trim(), starts_at: new Date(at).toISOString(), duration_minutes: dur, repeat: f.repeat, scope };
}

export type LinkState = 'ok' | 'fail' | 'skipped' | 'unknown';
export interface LinkSummary { link: string; checks: { kind: 'c1' | 'c2' | 'c3'; check_id: string; title: string; points: { point: string; state: LinkState; message: string; at: string | null }[] }[] }

/** Топология без связи. Итоги связи исчезнут после применения плана (делает сервер). */
export const removeLink = (t: Topology, index: number): Topology => ({ ...t, links: t.links.filter((_, n) => n !== index) });

/** Копия связи с правкой; пустые необязательные поля убираются, а не остаются пустой строкой/объектом (иначе схема отвергнет черновик). */
export function patchLink(l: TLink, p: Partial<TLink>): TLink {
  const next = { ...l, ...p };
  if (!next.service_user) delete next.service_user;
  if (next.thresholds && !Object.values(next.thresholds).some((v) => v !== undefined)) delete next.thresholds;
  return next;
}

/** Число из поля ввода: пустое = undefined (ключ уберётся), иначе Number. */
export const numOrUndef = (v: string): number | undefined => (v.trim() === '' ? undefined : Number(v));

/** Копия топологии с правкой monitoring; пустые значения убирают ключи, пустой раздел исчезает. */
export function patchMonitoring(t: Topology, p: Partial<TMonitoring>): Topology {
  const m: Record<string, unknown> = { ...t.monitoring, ...p };
  for (const k of Object.keys(m)) if (m[k] === undefined || (Array.isArray(m[k]) && !(m[k] as unknown[]).length)) delete m[k];
  const th = m.thresholds as Thresholds | undefined;
  if (th && !Object.values(th).some((v) => v !== undefined)) delete m.thresholds;
  const rest = omit(t, 'monitoring') as unknown as Topology;
  return Object.keys(m).length ? { ...rest, monitoring: m as TMonitoring } : rest;
}

/** Копия топологии с deadman_url; пустая строка убирает ключ (и пустой раздел notifications). */
export function setDeadman(t: Topology, url: string): Topology {
  const rest = omit(t, 'notifications') as unknown as Topology;
  return url.trim() ? { ...rest, notifications: { deadman_url: url.trim() } } : rest;
}

/** Предупреждения R8 из валидации для блока на Обзоре. */
export const r8Issues = (issues: Issue[]): Issue[] => issues.filter((i) => i.rule === 'R8');

// --- Бэкапы и обновления ---
export interface BackupCopy {
  id: number; server: string; scope: 'service' | 'controller'; level: string; file: string; created_at: string; bytes: number | null;
  telegram_status: string | null; verify_detail?: string | null; verify: 'ok' | 'failed' | 'stale' | 'never'; unverified: boolean;
}
/** Таблицы, которых не было уже в копии (verify_detail успешной проверки хранит JSON checks); не сбой проверки. */
export function missingTables(detail: string | null | undefined): string[] {
  try {
    const v = JSON.parse(detail ?? '[]') as { missing_tables?: string[] }[];
    return Array.isArray(v) ? v.flatMap((c) => c.missing_tables ?? []) : [];
  } catch {
    return [];
  }
}
export interface BackupsDefaults { schedule: string; local_dir: string; telegram: boolean; retention: Required<NonNullable<TBackups["retention"]>> }
export interface BackupsData {
  defaults: BackupsDefaults;
  schedule: string; next_run: string | null; key_set: boolean; local_dir: string; telegram: boolean;
  servers: { server: string; running: boolean; controller: boolean; backups: BackupCopy[] }[]; orphans: BackupCopy[];
}
export interface TransferItem { id: number; file: string; source: string; bytes: number; created_at: string }
/** Принятая установка с этим образом. */
export interface AdoptedVersion { stack: string; server: string; project: string; level: 'observe' | 'manage'; pinned: boolean; /** Работает не та версия, которую закрепил Orbit. */ drifted: boolean; /** Когда версию видело обнаружение; null: она закреплена. */ seen_at: string | null; built: boolean; tag: string | null; digest: string | null; outdated: boolean }
export interface UpdateImage {
  adopted: AdoptedVersion[];
  image: string; role: string; current_tag: string | null; current_digest: string | null; pin_id: number | null;
  available_tag: string | null; available_digest: string | null; verified: boolean; checked_at: string | null; error: string | null;
  status: 'current' | 'update_available' | 'unknown' | 'unused';
}
export interface UpdateModule {
  module: string; auto_update: boolean; allow_latest: boolean; updating: boolean;
  roles: { role: string; migrates_on_start: boolean; auto_update_risk: boolean; images: UpdateImage[] }[];
  last_update: UpdateRow | null;
  /** Последний отказ автообновления (причина); null: отказов не было или автообновление потом запустилось. */
  auto_refusal?: { at: string; code: string; message: string; image: string; tag: string } | null;
  /** Все процедуры обновления модуля, ждущие решения (needs_restore), не только последняя. */
  pending: UpdateRow[];
}
export interface UpdateRow { id: number; status: string; error: string | null; details: { result?: string; needs_restore?: boolean; resolved_manually?: boolean; backup_id?: number | null }; rollback?: { procedure_id: number; status: string; error: string | null } | null }

/** Размер файла для человека: двоичные единицы, неизвестный размер показывается как «—», а не «0». */
export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return '—';
  const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(1)} ${u[i]}`;
}

export const shortDigest = (d: string | null | undefined): string => (d ? d.replace(/^sha256:/, '').slice(0, 12) : '—');

/** Итог последнего обновления для показа: снятый needs_restore это либо откат с восстановлением, либо отметка «решено вручную» (данные Orbit не восстанавливал). */
export function updateResultKey(d: UpdateRow['details']): string | undefined {
  if (d.result === 'needs_restore' && !d.needs_restore) return d.resolved_manually ? 'resolved_manually' : 'restored';
  return d.result;
}

/** Процедура ждёт решения администратора: сбой обновления с миграцией и записанная копия pre_update (backup_id может быть null). */
export const needsDecision = (m: UpdateModule): boolean => m.pending.length > 0;

/** Число образов, для которых известно, что есть обновление (ошибка проверки сюда не входит). */
export const countUpdates = (mods: UpdateModule[]): number => mods.reduce((n, m) => n + m.roles.reduce((k, r) => k + r.images.filter((i) => i.status === 'update_available').length, 0), 0);

/** Процент загрузки 0..100; неизвестный total даёт 0. */
export const pct = (loaded: number, total: number): number => (total > 0 ? Math.min(100, Math.floor((loaded / total) * 100)) : 0);

export interface TBackups { schedule?: string; retention?: { daily?: number; weekly?: number; monthly?: number; pre_update?: number }; local_dir?: string; telegram?: boolean }

/** Копия топологии с правкой backups; пустое (undefined, пустая строка) убирает ключ = значение по умолчанию сервера, пустой раздел исчезает. */
export function patchBackups(t: Topology, p: Partial<TBackups>): Topology {
  const b: Record<string, unknown> = { ...(t.backups as TBackups | undefined), ...p };
  for (const k of Object.keys(b)) if (b[k] === undefined || (typeof b[k] === 'string' && !(b[k] as string).trim())) delete b[k];
  const r = b.retention as TBackups['retention'];
  if (r && !Object.values(r).some((v) => v !== undefined)) delete b.retention;
  const rest = omit(t, 'backups') as unknown as Topology;
  return Object.keys(b).length ? { ...rest, backups: b as TBackups } : rest;
}

/** Копия топологии с maintenance.update_window_minutes; undefined убирает ключ и пустой раздел. */
export function patchMaintenance(t: Topology, minutes: number | undefined): Topology {
  const rest = omit(t, 'maintenance') as unknown as Topology;
  return minutes === undefined ? rest : { ...rest, maintenance: { update_window_minutes: minutes } };
}

/** Домен топологии; пустое значение удаляет ключ (пустую строку схема отвергает). */
export const setDomain = (t: Topology, key: string, value: string): Topology =>
  ({ ...t, domains: value.trim() ? { ...t.domains, [key]: value } : (omit(t.domains, key) as Topology['domains']) });

/** Непустые строки текста без пробелов по краям. */
export const parseLines = (s: string): string[] => s.split('\n').map((x) => x.trim()).filter(Boolean);

export interface RevisionDiffView {
  /** Unified diff (применение, параметры принятой установки). */
  diffs: string[];
  rows: { key: string; value: string | string[] }[];
  /** Неизвестная форма: показывается как есть. */
  raw?: string;
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string');
const fmtValue = (v: unknown): string =>
  v === null || v === '' || (Array.isArray(v) && !v.length) ? '—' : typeof v === 'boolean' ? (v ? text.lib.yes : text.lib.no) : isStrings(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);

/** Поле diff ревизии (строка JSON): unified diff отдельно, остальное строками «было → стало»; ничего не отбрасывается. */
export function revisionDiff(source: string): RevisionDiffView {
  const out: RevisionDiffView = { diffs: [], rows: [] };
  let data: unknown;
  try {
    data = JSON.parse(source);
  } catch {
    return { ...out, raw: source };
  }
  if (!isObj(data)) return { ...out, raw: source };
  // обновление модуля пишет from и to соседними полями
  const pair = 'from' in data && 'to' in data;
  for (const [key, v] of Object.entries(data)) {
    if (pair && (key === 'from' || key === 'to')) continue;
    if ((key === 'topology' || key === 'diff') && typeof v === 'string') {
      if (v) out.diffs.push(v);
    } else if (isObj(v) && Object.keys(v).length === 2 && 'from' in v && 'to' in v) out.rows.push({ key, value: `${fmtValue(v.from)} → ${fmtValue(v.to)}` });
    else out.rows.push({ key, value: isStrings(v) ? v : fmtValue(v) });
  }
  if (pair) out.rows.push({ key: 'version', value: `${fmtValue(data.from)} → ${fmtValue(data.to)}` });
  return out;
}

export interface CandidateSecret { module: string; path: string[]; name: string; /** Многострочное поле по схеме (PEM). */ multiline?: boolean }
type Version = { tag: string; digest: string };
/** Ответ POST /api/revisions/:id/candidate. */
export interface Candidate {
  topology: Topology;
  errors: Issue[];
  secrets: CandidateSecret[];
  versions: { module?: string; stack?: string; image: string; revision: Version | null; current: Version | null }[];
  warnings: string[];
}

// --- Экспорт в Git и импорт ---
export type ExportStatus = 'off' | 'no_key' | 'no_host_key' | 'not_confirmed' | 'hold' | 'occupied' | 'public' | 'error' | 'unknown' | 'waiting_apply' | 'pending' | 'ok';
export interface HostKey { type: string; fingerprint: string }
/** Ответ GET /api/export. */
export interface ExportView {
  status: ExportStatus; address: string; branch: string; private_confirmed: boolean;
  public_key: string | null; host_key: HostKey | null; host_key_pending: HostKey | null;
  visibility: 'public' | 'private' | 'unknown' | null;
  revision: number; sent: { revision: number; commit: string; at: string } | null;
  error: string | null; failing_since: string | null; next_retry_at: string | null; hold: boolean;
  warnings: { code: string; message: string }[];
}

/** Строка для «Обзора»: null, если экспорт не настроен или в порядке. Идущий импорт показывается своей строкой. */
export function exportProblem(v: ExportView, importing: boolean): string | null {
  if (!v.address || ['off', 'ok', 'pending', 'waiting_apply'].includes(v.status) || (v.status === 'hold' && importing)) return null;
  return text.export.status[v.status];
}

export interface Choices { cert_mode?: 'file' | 'current'; roles?: Record<string, Record<string, string | number | boolean>>; service_users?: Record<string, string> }
/** Ответ GET /api/import. */
export type ImportView = { active: false } | { active: true; source: ImportSource; started_at: string; has_settings: boolean; choices: Choices };
export interface Deferred { server?: string; role?: string; link?: string; reason: string; kept: boolean }
/** Ответ POST /api/import/candidate. */
export type ImportCandidate = Omit<Candidate, 'versions'> & {
  deferred: Deferred[];
  adopted: { server: string; project?: string; roles: string[] }[];
  choose: { cert_mode?: { file: string; current: string } };
};
/** Ответ GET и POST /api/import/settings. */
export interface SettingsDiff {
  changes: { key: string; from: unknown; to: unknown }[];
  versions: { module: string; image: string; from: Version | null; to: Version; verified: boolean; apply: boolean; reason: string | null }[];
  windows: { title: string; starts_at: string; duration_minutes: number; repeat: 'none' | 'daily' | 'weekly'; scope: string[] }[];
  windows_skipped: { title: string; reason: string }[];
  shown: { admin_allow: string[]; age_public: string | null };
  hash: string;
}

export type ImportSource = 'files' | 'export' | 'git';
/** Тело POST /api/import из выбранного источника; строка: чего не хватает. */
export function importBody(source: ImportSource, input: { topology?: string; settings?: string; exported?: string }): object | string {
  if (source === 'git') return { git: true };
  if (source === 'files') {
    if (input.topology === undefined) return text.import.needTopology;
    return { topology: input.topology, ...(input.settings === undefined ? {} : { settings: input.settings }) };
  }
  if (input.exported === undefined) return text.import.needExport;
  try {
    const parsed: unknown = JSON.parse(input.exported);
    // revision и прочее сервер не читает
    if (isObj(parsed)) return { export: { format: parsed.format, version: parsed.version, files: parsed.files } };
  } catch { /* не JSON */ }
  return text.import.badExport;
}

/** Текст ошибки импорта с подсказкой, что делать, по коду ответа. */
export function withHint(message: string, code: unknown): string {
  const hints: Record<string, string> = text.import.hints;
  return typeof code === 'string' && Object.hasOwn(hints, code) ? `${/[.!?]$/.test(message) ? message : `${message}.`} ${hints[code]}` : message;
}

export const when = (iso: string): string => new Date(iso).toLocaleString('ru-RU');

/** Черновик уже заменён этим экраном: предупреждение о потере его правок больше не к месту. */
export const dropLostEdits = (warnings: string[]): string[] => warnings.filter((w) => !w.includes('правки будут потеряны'));

/** Что можно выбрать или сменить: отложенное и уже выбранное, иначе ошибочный выбор не исправить. */
export function choiceTargets(deferred: Deferred[], choices: Choices, modules: ModuleInfo[]) {
  const roleKeys = new Set([...deferred.flatMap((d) => (d.server && d.role ? [`${d.server}/${d.role}`] : [])), ...Object.keys(choices.roles ?? {})]);
  const links = new Set([...deferred.flatMap((d) => (d.link ? [d.link] : [])), ...Object.keys(choices.service_users ?? {})]);
  return {
    roles: roleChoices([...roleKeys].map((key) => ({ server: key.slice(0, key.indexOf('/')), role: key.slice(key.indexOf('/') + 1), reason: '', kept: false })), modules)
      .map((r) => ({ ...r, saved: choices.roles?.[`${r.server}/${r.role}`] })),
    links: [...links].map((link) => ({ link, saved: choices.service_users?.[link] })),
  };
}

type Values = Record<string, string | number | boolean>;
/** Значения роли для отправки; null: заполнено не всё или ничего не изменилось. */
export function roleValues(fields: string[], saved: Values | undefined, picked: Values): Values | null {
  const next = { ...saved, ...picked };
  return fields.every((f) => f in next) && fields.some((f) => next[f] !== saved?.[f]) ? next : null;
}

/** stale: последний пересчёт не удался, на экране прежний кандидат. */
export function candidateLock(s: { calculating: boolean; stale: boolean; saving: boolean }) {
  const choose = s.calculating || s.saving;
  return { choose, place: choose || s.stale };
}

/** Текст, когда применять нечего; null: есть что применять. */
export function settingsNothing(d: SettingsDiff): string | null {
  if (d.changes.length || d.windows.length || d.versions.some((v) => v.apply)) return null;
  return d.versions.length || d.windows_skipped.length ? text.import.nothingHere : text.import.nothing;
}

/** Через сколько мс перечитать состояние: отправка и повторы идут в фоне; null: само оно не изменится. */
export const pollDelay = (v: ExportView | null): number | null => (v?.status === 'pending' ? 5000 : v?.status === 'error' || v?.status === 'unknown' ? 30_000 : null);

/** После отказа действия состояние на сервере могло измениться: перечитываем, сам отказ не теряется. */
export async function reloadOnError<T>(action: () => Promise<T>, reload: () => Promise<unknown>): Promise<T> {
  try {
    return await action();
  } catch (e) {
    await reload().catch(() => undefined);
    throw e;
  }
}

/** Предупреждения без тех, что уже сказаны строкой состояния или текстом ошибки. */
export const extraWarnings = (v: ExportView) => v.warnings.filter((w) => w.code !== v.status && !(w.code === 'failed' && v.error));

/**
 * «Как в файле» не сработает: свои сертификаты доменов контроллера из файла не берутся, и сервер ответит ошибкой.
 * Видно по развилке (в файле custom, здесь нет) или по ошибке после такого выбора.
 */
export function certFileBlocked(c: Pick<ImportCandidate, 'choose' | 'errors'>): boolean {
  const mode = c.choose.cert_mode;
  return (mode?.file === 'custom' && mode.current !== 'custom') || c.errors.some((e) => /^modules\.ingress-[^.]+\.config\.custom_certs$/.test(e.path));
}

/** Варианты из хука options: {const, title} или сами значения; исходный тип значения сохраняется. */
export function optionItems(list: unknown): { value: string | number | boolean; title: string }[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((o: unknown) => {
    const value = isObj(o) ? o.const : o;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return [];
    return [{ value, title: isObj(o) && typeof o.title === 'string' ? o.title : String(value) }];
  });
}

/** Отложенные роли, у которых есть обязательные поля из списков работающей службы: для них показывается выбор. */
export function roleChoices(deferred: Deferred[], modules: ModuleInfo[]): { server: string; role: string; module: string; fields: string[] }[] {
  return deferred.flatMap(({ server, role }) => {
    if (!server || !role) return [];
    const m = modules.find((x) => x.roles.some((r) => r.name === role && r.config_schema));
    const required = m?.roles.find((r) => r.name === role)?.config_schema?.required;
    return m && Array.isArray(required) && required.length ? [{ server, role, module: m.id, fields: required as string[] }] : [];
  });
}

/** Помечает секреты, для которых схема модуля задаёт textarea: в однострочном поле PEM теряет переводы строк. */
export function markMultiline(secrets: CandidateSecret[], modules: ModuleInfo[]): CandidateSecret[] {
  return secrets.map((s) => {
    let node: unknown = modules.find((m) => m.id === s.module)?.config_schema;
    for (const k of s.path) node = isObj(node) ? (isObj(node.properties) && Object.hasOwn(node.properties, k) ? node.properties[k] : node.additionalProperties) : undefined;
    return { ...s, multiline: isObj(node) && node['ui:widget'] === 'textarea' };
  });
}

/** Копия топологии с введёнными секретами в modules[module].config по path; исходная не меняется. */
export function withSecrets(t: Topology, secrets: CandidateSecret[], values: string[]): Topology {
  const out = structuredClone(t);
  secrets.forEach((s, i) => {
    // только по собственным ключам: path с __proto__ или constructor не дотянется до прототипов
    if (!Object.hasOwn(out.modules, s.module)) return;
    let node: unknown = (out.modules[s.module].config ??= {});
    for (const k of s.path.slice(0, -1)) node = isObj(node) && Object.hasOwn(node, k) ? node[k] : undefined;
    const last = s.path[s.path.length - 1];
    if (isObj(node) && last !== '__proto__' && last !== 'constructor') node[last] = values[i];
  });
  return out;
}

export interface SecretItem {
  id: string; title: string; what: string; used_by: string; method: 'button' | 'procedure';
  action?: { method: string; path: string; body: object };
  apply?: 'now' | 'plan';
  rotated_at: string | null; available: boolean; reason: string | null; pending: string | null;
}
export interface RotateOutcome { kind: 'done' | 'planned' | 'incomplete' | 'error' | 'unknown'; text: string }

/** Отказом считается только ясный ответ сервера: 4xx или rotate_failed. При outcome_unknown сервер объясняет сам, при обрыве связи, 500 и 504 показываем `lost`. */
export function rotateFailure(status: number | undefined, code: unknown, message: string, lost: string): RotateOutcome {
  if ((status !== undefined && status < 500) || code === 'rotate_failed') return { kind: 'error', text: message };
  return { kind: 'unknown', text: code === 'outcome_unknown' ? message : lost };
}

/** Ответ 200: пустое или оборванное тело и незнакомый status не считаются ни успехом, ни отказом. */
export function rotateSuccess(body: unknown, lost: string): RotateOutcome {
  const r = body as { status?: unknown; message?: unknown } | null;
  const kind = (['done', 'planned', 'incomplete'] as const).find((k) => k === r?.status);
  return kind && typeof r?.message === 'string' ? { kind, text: r.message } : { kind: 'unknown', text: lost };
}

/** Заголовок исхода перед сообщением, если сообщение само с него не начинается; в конце всегда точка. */
export const labelled = (label: string, message: string): string => (message.startsWith(label) ? message : `${label}. ${message}`).replace(/[^.!?]$/, '$&.');

// ---------------------------------------------------------------- обновление самого Orbit
export interface OrbitState {
  image: string | null; version: string; status: 'current' | 'update_available' | 'unknown'; checked_at: string | null; error: string | null;
  available: null | { version: string; prerelease: boolean; signed: boolean; commit: string | null; image: string | null; modules: string[]; url: string };
}
export type OrbitKind = 'never' | 'failed' | 'unsigned' | 'available' | 'current';

/** Что сказать о новой версии Orbit и можно ли её ставить: offer только у подписанного релиза после удачной проверки. */
export function orbitReleaseView(o: OrbitState): { kind: OrbitKind; text: string; offer: string | null } {
  const t = text.updates.ctl.release;
  const a = o.available;
  const no = (kind: OrbitKind, msg: string) => ({ kind, text: msg, offer: null });
  if (!o.checked_at) return no('never', t.never);
  // неподписанный релиз приходит вместе с ошибкой проверки: это отдельный случай, а не «не проверено»
  if (a && !a.signed) return no('unsigned', t.unsigned(a.version, o.error));
  if (o.status === 'unknown') return no('failed', t.failed(o.error, a?.version ?? null));
  if (o.status === 'update_available' && a) return { kind: 'available', text: t.available(a.version), offer: a.version };
  return no('current', t.current);
}

/** Образ из файла без подписи релиза ставится только с отдельным согласием. */
export const needsUnsignedOk = (img: { signed?: boolean } | undefined): boolean => !!img && img.signed !== true;

/** Можно ли строить план из выбранных Komodo и загруженного образа. */
export function canPlanController(f: { komodo: boolean; needUnverified: boolean; unverifiedOk: boolean; image: { signed?: boolean } | undefined; unsignedOk: boolean }): boolean {
  if (!f.komodo && !f.image) return false;
  return (!f.needUnverified || f.unverifiedOk) && (!needsUnsignedOk(f.image) || f.unsignedOk);
}

/**
 * Ошибка запуска обновления: ясный отказ сервера или неизвестный исход. Обрыв связи и ответ 5xx не от Orbit (без кода) не значат,
 * что обновление не началось. 502 с кодом Orbit (komodo_unavailable, launch_failed) это отказ до запуска.
 */
export const updateOutcome = (status: number | undefined, code: unknown): 'refused' | 'unknown' =>
  status !== undefined && (status < 500 || (status === 502 && typeof code === 'string')) ? 'refused' : 'unknown';

export const isImageFile = (name: string): boolean => /\.(tar|tar\.gz|tgz)$/i.test(name);

/** Адрес исходников этой версии (AGPL): у релиза есть тег v<версия>, у сборки -dev тега нет. */
export const sourceRef = (version: string): { code: string; license: string } => {
  const repo = 'https://github.com/RoyMan810/Orbit';
  const tag = version && !version.endsWith('-dev') ? `v${version}` : null;
  return { code: tag ? `${repo}/tree/${tag}` : repo, license: `${repo}/blob/${tag ?? 'main'}/LICENSE` };
};

/** Слежение за обновлением: номер процедуры неизвестен, пока делается копия контроллера; after это номер прошлого итога на тот момент. */
export interface UpdateWatch { procedureId: number | null; after: number }
export interface WatchState { running: boolean; procedure_id: number | null; last: { procedure_id: number } | null }
export type WatchStep = { next: 'wait'; watch: UpdateWatch; lost: boolean } | { next: 'done' } | { next: 'relogin' };

/** Один ответ опроса. 401: Orbit уже отвечает, но сессия пропала при перезапуске; прочие ошибки: связи нет, ждём. */
export function watchStep(watch: UpdateWatch, res: { state: WatchState } | { status: number | undefined }): WatchStep {
  if (!('state' in res)) return res.status === 401 ? { next: 'relogin' } : { next: 'wait', watch, lost: true };
  const { running, procedure_id, last } = res.state;
  const id = watch.procedureId ?? procedure_id;
  // >=: итог мог записать уже следующую процедуру; меньший номер значит, что наша ещё не записана
  if (!running && last && (id !== null ? last.procedure_id >= id : last.procedure_id > watch.after)) return { next: 'done' };
  return { next: 'wait', watch: { ...watch, procedureId: id }, lost: false };
}

const sameJson = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => sameJson(x[k], y[k]));
};
const NOTHING: Topology = { version: 1, servers: [], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
/** Черновик отличается от другой топологии: порядок ключей не важен, порядок в списках важен. null: ничего ещё не применялось. */
export const draftDiffers = (draft: Topology, applied: Topology | null): boolean => !sameJson(draft, applied ?? NOTHING);

/** Что изменено относительно применённого, по строке на изменение: названия из манифестов, без ключей и ролей из кода. */
export function changeSummary(applied: Topology | null, t: Topology, modules: ModuleInfo[]): string[] {
  if (!draftDiffers(t, applied)) return [];
  const was = applied ?? NOTHING;
  const c = text.changes;
  const title = roleTitles(modules);
  const named = (s: TServer, role: string) => title(role, role === 'ingress' && s.ingress ? `ingress-${s.ingress}` : undefined);
  const out: string[] = [];
  // модули и домены, о которых уже сказала строка о сервисе или сервере
  const told = new Set<string>();
  const tell = (s: TServer, roles: string[]) => roles.forEach((r) => {
    const m = r === 'ingress' ? modules.find((x) => x.id === `ingress-${s.ingress}`) : ownerOf(modules, r);
    if (m) told.add(`module:${m.id}`);
    domainKeysOf(m, r).forEach((k) => told.add(`domain:${k}`));
    if (r === 'controller') told.add('domain:controller').add('domain:komodo');
  });
  for (const s of was.servers) if (!t.servers.some((x) => x.id === s.id)) { out.push(c.serverGone(s.id)); tell(s, s.roles); }
  for (const s of t.servers) {
    const old = was.servers.find((x) => x.id === s.id);
    if (!old) out.push(c.serverNew(s.id));
    const added = s.roles.filter((r) => !old?.roles.includes(r));
    const gone = old?.roles.filter((r) => !s.roles.includes(r)) ?? [];
    out.push(...added.map((r) => c.serviceNew(named(s, r), s.id)), ...gone.map((r) => c.serviceGone(named(old!, r), s.id)));
    tell(s, added);
    if (!old) continue;
    tell(old, gone);
    if (s.address !== old.address) out.push(c.address(s.id));
    if (s.ingress !== old.ingress && ![...added, ...gone].includes('ingress')) { out.push(c.ingress(s.id)); tell(s, ['ingress']); tell(old, ['ingress']); }
    out.push(...s.roles.filter((r) => old.roles.includes(r) && !sameJson(s.role_config?.[r], old.role_config?.[r])).map((r) => c.service(named(s, r), s.id)));
    out.push(...(s.adopted ?? []).filter((a) => { const b = old.adopted?.find((x) => x.project === a.project); return b && !sameJson(a, b); }).map((a) => c.adopted(a.project, s.id)));
  }
  const keys = (a: object, b: object) => [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const id of keys(was.modules, t.modules)) {
    const [a, b] = [was.modules[id], t.modules[id]];
    if (sameJson(a, b) || ((!a || !b) && told.has(`module:${id}`))) continue;
    const name = modules.find((m) => m.id === id)?.title ?? id;
    out.push(!a ? c.moduleNew(name) : !b ? c.moduleGone(name) : c.module(name));
  }
  for (const k of keys(was.domains, t.domains)) {
    if (was.domains[k] === t.domains[k] || told.has(`domain:${k}`)) continue;
    const role = modules.flatMap((m) => m.roles.filter((r) => domainKeysOf(m, r.name).includes(k)))[0];
    out.push(c.domain(role?.title ?? (k === 'controller' ? text.lib.controller : k === 'komodo' ? 'Komodo' : k)));
  }
  for (const l of was.links) if (!t.links.some((x) => x.id === l.id)) out.push(c.linkGone(l.id));
  for (const l of t.links) {
    const old = was.links.find((x) => x.id === l.id);
    if (!sameJson(l, old)) out.push(old ? c.link(l.id) : c.linkNew(l.id));
  }
  if (!sameJson(t.firewall.admin_allow_from, was.firewall.admin_allow_from)) out.push(c.admin);
  out.push(...t.servers.filter((s) => !sameJson(fwPerServer(t, s.id), fwPerServer(was, s.id))).map((s) => c.firewall(s.id)));
  for (const k of ['monitoring', 'backups', 'maintenance', 'notifications'] as const) if (!sameJson(t[k], was[k])) out.push(c[k]);
  return out.length ? out : [c.other];
}

/** Сервер и роль, в карточке которых показаны общие параметры модуля: первая размещённая по порядку манифеста на первом её сервере. У веб-сервера и мониторинга они на своих экранах. */
export function configPlace(t: Topology, m: ModuleInfo): { server: string; role: string } | undefined {
  if (m.roles.some((r) => r.name === 'ingress' || r.name === 'monitoring')) return undefined;
  return m.roles.flatMap((r) => t.servers.filter((s) => s.roles.includes(r.name)).map((s) => ({ server: s.id, role: r.name })))[0];
}

/** Страница сервера и часть на ней: address, sites, firewall или service-<роль>. */
export const serverHref = (id: string, part?: string): string => `/servers/${encodeURIComponent(id)}${part ? `#${part}` : ''}`;

/** Где правят поле из ответа проверки; адреса из таблицы FIELD_HOME. shortcut: /topology и /modules для того, чего больше негде показать, до удаления этих экранов (задача 15). */
export function fieldHref(path: string, t: Topology, modules: ModuleInfo[]): string {
  const segs = path.split(/[.[\]]+/).filter(Boolean);
  const [section, key = ''] = segs;
  const card = (s: TServer, role: string) => serverHref(s.id, role === 'ingress' ? 'sites' : `service-${role}`);
  if (section === 'servers') {
    const [, n, rest] = /^servers\[(\d+)\]\.?(.*)$/.exec(path) ?? [];
    const s = t.servers[Number(n)];
    if (!s) return '/topology';
    const role = s.roles[Number(/^roles\[(\d+)\]/.exec(rest)?.[1] ?? -1)] ?? /^role_config\.([^.[]+)/.exec(rest)?.[1];
    return role ? card(s, role) : FIELD_HOME[`servers.*.${rest}`]?.replace(':server', encodeURIComponent(s.id)) ?? serverHref(s.id);
  }
  if (section === 'domains' || section === 'modules') {
    const m = modules.find((x) => x.id === key);
    if (section === 'modules') {
      // свой экран: автообновление и latest, «Делать бэкапы», сертификаты и мониторинг
      const home = segs[2] === 'auto_update' || segs[2] === 'allow_latest' ? FIELD_HOME[`modules.*.${segs[2]}`]
        : m?.roles.some((r) => r.placement === 'has-backup') ? FIELD_HOME['backups.schedule'] : m && moduleHome(m);
      if (home && home !== SERVICE) return home;
    }
    const role = section === 'modules' ? m && configPlace(t, m)?.role : ['controller', 'komodo'].includes(key) ? 'controller' : modules.flatMap((x) => x.roles).find((r) => domainKeysOf(ownerOf(modules, r.name), r.name).includes(key))?.name;
    const s = t.servers.find((x) => role && x.roles.includes(role));
    return s ? card(s, role!) : section === 'modules' ? '/modules' : '/topology';
  }
  const fw = /^firewall\.per_server\.([^.[]+)/.exec(path)?.[1];
  if (fw && t.servers.some((s) => s.id === fw)) return serverHref(fw, 'firewall');
  // путь может быть короче записи (backups.retention) или длиннее (элемент списка)
  const fits = (k: string) => k.split('.').every((p, i) => i >= segs.length || p === '*' || p === segs[i]);
  const home = section ? Object.entries(FIELD_HOME).find(([k, v]) => v.startsWith('/') && !v.includes(':') && fits(k))?.[1] : undefined;
  // поле без своей формы или незнакомое: экран раздела
  return home ?? Object.entries(FIELD_HOME).find(([k, v]) => k.startsWith(`${section}.`) && v.startsWith('/') && !v.includes(':'))?.[1] ?? '/topology';
}
