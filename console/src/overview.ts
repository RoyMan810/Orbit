// Чистая логика Обзора: сводка состояния и раскладка схемы. Источник только применённая топология и ответы проверок; черновик добавляет mapView.ts.
import { ownerOf, type Incident, type LinkState, type LinkSummary, type ModuleInfo, type RoleTitle, type TLink, type Topology } from './lib.ts';
import { text } from './text.ts';
import type { StatusKind } from './ui/ui.tsx';

const t = text.overview;

export interface KServer { id: string; name: string; status: 'online' | 'offline' | 'disabled' | 'unknown' }
export interface Check { id: string; object: string; title: string; state: 'ok' | 'fail' | 'unknown'; observation_warning: boolean; signals: { point: string; state: string }[] }

/** Почему проверка связи не прошла: тексты точек с отказом без повторов. У остальных проверок текста нет. */
export const failReasons = (links: LinkSummary[] | undefined, checkId: string): string =>
  [...new Set((links ?? []).flatMap((l) => l.checks).find((k) => k.check_id === checkId)?.points.filter((p) => p.state === 'fail' && p.message).map((p) => p.message))].join(' ');

/** Названия не загрузились: остаются технические имена. */
const plain: RoleTitle = (role) => role;

export interface MapService { role: string; title: string; status: StatusKind; label: string }
export interface MapServer { id: string; status: StatusKind; label: string; services: MapService[] }
export interface MapLink { id: string; from: string; to: string; status: StatusKind; label: string; checks: { kind: 'c1' | 'c2' | 'c3'; status: StatusKind; label: string }[] }

const WORST: StatusKind[] = ['fail', 'warn', 'skipped', 'unknown', 'ok'];
const worst = (list: StatusKind[]): StatusKind => WORST.find((k) => list.includes(k)) ?? 'unknown';
const checkStatus = (c: Check): StatusKind => (c.state === 'fail' ? 'fail' : c.observation_warning ? 'warn' : c.state);

/** Серверы применённой топологии с их сервисами. servers null: Komodo не ответил, состояние неизвестно. */
export function mapServers(applied: Topology, servers: KServer[] | null, checks: Check[] | null, incidents: Incident[], title: RoleTitle = plain): MapServer[] {
  const open = new Set(incidents.filter((i) => i.state === 'open').map((i) => i.object));
  return applied.servers.map((s) => {
    const live = servers?.find((x) => x.name === s.id)?.status ?? 'unknown';
    const status: StatusKind = open.has(`server:${s.id}`) || live === 'offline' ? 'fail' : live === 'online' ? 'ok' : live;
    const own = (checks ?? []).filter((c) => c.object.startsWith(`service:${s.id}:`));
    const roleOf = (object: string) => object.slice(object.lastIndexOf('.') + 1);
    // роли, которые ядро ставит само (бэкап, проба), в топологии не записаны: берутся из проверок
    const roles = [...new Set([...s.roles, ...own.map((c) => roleOf(c.object))])];
    return {
      id: s.id, status, label: status === 'fail' ? t.server.offline : t.server[live],
      services: roles.map((role) => {
        const list = own.filter((c) => roleOf(c.object) === role);
        let k: StatusKind = checks === null ? 'unknown' : list.length === 0 ? 'disabled' : worst(list.map(checkStatus));
        if (list.some((c) => open.has(c.object))) k = 'fail';
        // сервер недоступен: отказ его сервисов это следствие, а не отдельная беда
        if (status === 'fail' && k !== 'ok' && k !== 'disabled') k = 'skipped';
        const object = list[0]?.object.split(':')[2];
        const module = object?.slice(0, object.lastIndexOf('.')) ?? (role === 'ingress' && s.ingress ? `ingress-${s.ingress}` : undefined);
        return { role, title: title(role, module), status: k, label: t.service[k as keyof typeof t.service] };
      }),
    };
  });
}

export function mapLinks(applied: Topology, links: LinkSummary[] | null, checks: Check[] | null, incidents: Incident[]): MapLink[] {
  const open = new Set(incidents.filter((i) => i.state === 'open').map((i) => i.object));
  return applied.links.map((l) => {
    const own = (links?.find((x) => x.link === l.id)?.checks ?? []).map((c) => {
      const points: LinkState[] = c.points.map((p) => p.state);
      const total = checks?.find((x) => x.id === c.check_id);
      const status: StatusKind = total?.state !== 'ok' && points.includes('skipped') ? 'skipped' : total ? checkStatus(total) : worst(points);
      return { kind: c.kind, status, label: t.service[status as keyof typeof t.service] };
    });
    const status = open.has(`link:${l.id}`) ? 'fail' : worst(own.map((c) => c.status));
    return { id: l.id, from: l.from, to: l.to, status, label: t.service[status as keyof typeof t.service], checks: own };
  });
}

type Edge = Pick<TLink, 'id' | 'from' | 'to'>;
/** Столбцы схемы: loose без каскадов, columns по длине пути от входа, lanes каскады между столбцами. */
export function layout(applied: { servers: { id: string }[]; links: Edge[] }): { loose: string[]; columns: string[][]; lanes: Edge[][] } {
  const ids = applied.servers.map((s) => s.id);
  const links = applied.links.filter((l) => ids.includes(l.from) && ids.includes(l.to));
  const used: Edge[] = [];
  const reaches = (a: string, b: string): boolean => a === b || used.some((l) => l.from === a && reaches(l.to, b));
  for (const l of links) if (!reaches(l.to, l.from)) used.push(l); // замыкающая цикл связь на столбцы не влияет
  const depth = (id: string): number => Math.max(-1, ...used.filter((l) => l.to === id).map((l) => depth(l.from))) + 1;
  const linked = ids.filter((id) => links.some((l) => l.from === id || l.to === id));
  const columns: string[][] = [];
  for (const id of linked) (columns[depth(id)] ??= []).push(id);
  const lanes: Edge[][] = Array.from({ length: Math.max(0, columns.length - 1) }, () => []);
  for (const l of links) lanes[Math.min(Math.max(depth(l.to) - 1, 0), lanes.length - 1)]?.push(l);
  // порядок сверху вниз по входу, затем по выходу: меньше пересечений
  const at = (id: string) => columns[depth(id)].indexOf(id);
  lanes.forEach((lane) => lane.sort((a, b) => at(a.from) - at(b.from) || at(a.to) - at(b.to)));
  return { loose: ids.filter((id) => !linked.includes(id)), columns, lanes };
}

const roleOf = (modules: ModuleInfo[], role: string) => ownerOf(modules, role)?.roles.find((r) => r.name === role);
/** Роль, которой по манифесту нужен адрес сервера: к ней подключаются снаружи, как к ноде. */
export const needsAddress = (modules: ModuleInfo[], role: string): boolean => !!roleOf(modules, role)?.requires_address;

/** manages: from управляет to. uses: from работает через to. */
export interface ServiceLink { from: { server: string; role: string }; to: { server: string; role: string }; kind: 'manages' | 'uses' }
/** Связи сервисов по requires и provides манифестов. Поставщик на том же сервере важнее, как при применении. */
export function serviceLinks(t: Topology, modules: ModuleInfo[]): ServiceLink[] {
  const all = t.servers.flatMap((s) => s.roles.map((role) => ({ server: s.id, role, info: roleOf(modules, role) })));
  return t.servers.flatMap((s) => {
    // сервер каскада без ролей с requires_address: манифест о ноде молчит, но это она
    const cascade = t.links.some((l) => l.from === s.id || l.to === s.id) && !s.roles.some((r) => needsAddress(modules, r));
    return s.roles.flatMap((role) => {
      const me = { server: s.id, role };
      const found = (roleOf(modules, role)?.requires ?? []).flatMap((need) => {
        const able = all.filter((p) => p.info?.provides?.includes(need));
        return able.find((p) => p.server === s.id) ?? able[0] ?? [];
      });
      return [...new Set(found)].map(({ server, role: by }): ServiceLink =>
        (cascade || needsAddress(modules, role) ? { from: { server, role: by }, to: me, kind: 'manages' } : { from: me, to: { server, role: by }, kind: 'uses' }));
    });
  });
}

/** Высокая нагрузка это «внимание», а не отказ. */
export const isLoad = (object: string): boolean => object.startsWith('resource:');

/** Открытые инциденты о нагрузке, «Срочно» первыми. */
export const loadsOf = (incidents: Incident[]): Incident[] => incidents.filter((i) => i.state === 'open' && isLoad(i.object))
  .sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'));

/** Процент и точка монтирования из сообщения о нагрузке: «занято 91% на /data». */
const readLoad = (i: Pick<Incident, 'message'>) => /^занято (\d+)%(?: на (.+))?$/.exec(i.message ?? '');
/** Сообщение о нагрузке, которое не удалось разобрать: его показывают как есть. */
export const unreadLoad = (i: Pick<Incident, 'object' | 'message'>): string => (isLoad(i.object) && !readLoad(i) ? i.message : '');

/** Что проверял сигнал. Сбой один на все диски сервера, а проверка у каждого своя: точка монтирования берётся из неё. */
export function signalName(s: { check_id: string; title: string | null }, object: string, title: RoleTitle = plain): string {
  if (!isLoad(object)) return s.title ?? s.check_id;
  const mount = /\.disk:(.+)$/.exec(s.check_id)?.[1];
  return mount ? t.object.mount(mount, object.split(':')[1]) : objectName(object, title);
}

/** Что случилось. У нагрузки вместо названия проверки значение из её сообщения: «занято 91% на /data». */
export function incidentText(i: Pick<Incident, 'object' | 'title' | 'message'>): string {
  if (!isLoad(i.object)) return i.title;
  const [, server, kind] = i.object.split(':');
  const [, percent, mount] = readLoad(i) ?? [];
  if (percent && kind in t.load) return t.load[kind as 'cpu' | 'mem' | 'disk'](server, percent, mount === '/' ? undefined : mount);
  const name = objectName(i.object);
  return t.load.high(name[0].toUpperCase() + name.slice(1));
}

export function openState(i: Pick<Incident, 'object' | 'level'>): { kind: StatusKind; label: string } {
  if (!isLoad(i.object)) return { kind: 'fail', label: text.monitoring.stillOpen };
  return { kind: 'warn', label: i.level === 'critical' ? text.monitoring.urgent : text.monitoring.attention };
}

/** Пометка пункта меню: считает всё открытое, красная только при отказе. */
export function menuMark(incidents: Incident[]): { fails: number; loads: number } {
  const loads = loadsOf(incidents).length;
  return { fails: incidents.filter((i) => i.state === 'open').length - loads, loads };
}

/** Объект инцидента словами. */
export function objectName(object: string, title: RoleTitle = plain): string {
  const [kind, a = '', b = ''] = object.split(':');
  if (kind === 'server') return t.object.server(a);
  if (kind === 'link') return t.object.link(a);
  if (kind === 'service') return t.object.service(title(b.slice(b.lastIndexOf('.') + 1), b.slice(0, b.lastIndexOf('.'))), a);
  if (kind === 'monitoring') return t.object.monitoring(a);
  if (kind === 'resource' && b in t.object.resource) return t.object.resource[b as 'cpu' | 'mem' | 'disk'](a);
  return object;
}

export interface Verdict { kind: 'fail' | 'warn' | 'unknown' | 'ok' | 'none'; title: string; detail: string }

/** Отказы: объекты открытых инцидентов и то, что уже падает, а инцидента ещё нет (orphan). */
export function failures(servers: MapServer[], links: MapLink[], incidents: Incident[], title: RoleTitle = plain): { object: string; name: string; orphan: boolean }[] {
  const open = [...new Set(incidents.filter((i) => i.state === 'open' && !isLoad(i.object)).map((i) => i.object))];
  const down = [...servers.filter((x) => x.status === 'fail').map((x) => `server:${x.id}`), ...links.filter((x) => x.status === 'fail').map((x) => `link:${x.id}`)].filter((o) => !open.includes(o));
  // у инцидента сервиса объект с именем модуля, на схеме только роль
  const services = servers.flatMap((x) => x.services.filter((r) => r.status === 'fail' && !open.some((o) => o.startsWith(`service:${x.id}:`) && o.endsWith(`.${r.role}`))).map((r) => ({ object: `service:${x.id}:${r.role}`, name: t.object.service(r.title, x.id), orphan: true })));
  return [...open.map((o) => ({ object: o, name: objectName(o, title), orphan: false })), ...down.map((o) => ({ object: o, name: objectName(o, title), orphan: true })), ...services];
}

/** Главный вывод Обзора. «Всё работает» только если всё загрузилось и обо всём есть данные. */
export function verdict(s: { applied: Topology | null; servers: MapServer[]; links: MapLink[]; checks: Check[] | null; incidents: Incident[] | null; failed: boolean; title?: RoleTitle }): Verdict {
  const open = (s.incidents ?? []).filter((i) => i.state === 'open');
  const names = failures(s.servers, s.links, open, s.title).map((x) => x.name);
  const states = [...s.servers.map((x) => x.status), ...s.servers.flatMap((x) => x.services.map((r) => r.status)), ...s.links.map((x) => x.status)];
  // выключенный в Komodo сервер не проверяется; у проверок самого сервера и точки наблюдения нет своего значка на схеме
  const dim = s.servers.filter((x) => x.status === 'unknown' || x.status === 'skipped' || x.status === 'disabled').map((x) => `server:${x.id}`);
  const blind = new Set((s.checks ?? []).filter((c) => c.state === 'unknown' && /^(server|monitoring):/.test(c.object) && !dim.includes(c.object)).map((c) => c.object));
  const dark = states.filter((k) => k === 'unknown' || k === 'skipped').length + s.servers.filter((x) => x.status === 'disabled').length + blind.size;
  if (names.length) return { kind: 'fail', title: names.length > 3 ? t.manyProblems(names.length) : t.problems(names.join(', ')), detail: [t.openIncidents(menuMark(open).fails), ...(dark ? [t.noDataFor(dark)] : []), ...(s.failed ? [t.partial] : [])].join('. ') };
  if (s.failed) return { kind: 'unknown', title: t.unknownTitle, detail: t.partial };
  if (!s.applied) return { kind: 'none', title: t.nothingTitle, detail: t.nothingDetail };
  if (!s.checks?.length) return { kind: 'unknown', title: t.noChecksTitle, detail: t.noChecksDetail };
  if (dark) return { kind: 'unknown', title: t.darkTitle, detail: t.noDataFor(dark) };
  if (states.some((k) => k === 'warn')) return { kind: 'unknown', title: t.splitTitle, detail: t.splitDetail };
  const loads = loadsOf(open).length;
  if (loads) return { kind: 'warn', title: t.warnTitle, detail: t.warnDetail(loads) };
  return { kind: 'ok', title: t.okTitle, detail: t.okDetail(s.servers.length, s.servers.flatMap((x) => x.services.filter((r) => r.status === 'ok')).length, s.links.length) };
}
