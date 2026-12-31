// Что показывает схема на «Обзоре»: применённое с состоянием проверок и поверх него черновик. Новое и уходящее отмечено, а не спрятано.
import { domainKeysOf, ownerOf, roleTitles, serverHref, type ModuleInfo, type TLink, type Topology } from './lib.ts';
import { layout, needsAddress, serviceLinks, type KServer, type MapLink, type MapServer, type MapService, type ServiceLink } from './overview.ts';
import { mergeServers, serverState, serviceState } from './server/state.ts';
import { text } from './text.ts';

const t = text.overview;

/** new: есть только в черновике. leaving: из черновика убрано, но ещё применено. */
export type Change = 'new' | 'leaving';
/** edited: сервис работает по-прежнему, а домен в черновике уже другой. domain: действующий, у нового из черновика. */
export interface ViewService extends MapService { domain?: string; href: string; change?: Change | 'edited' }
/** aux: веб-сервер и служебные роли, с которыми что-то не так. */
export interface ViewServer extends Omit<MapServer, 'services'> { services: ViewService[]; aux: MapService[]; change?: Change }
/** key: у каскада с прежним именем и новыми концами два места на схеме. */
export interface ViewCascade extends MapLink { key: string; change?: Change }
export interface ViewWire extends ServiceLink { change?: Change }
export interface Stage { kind: 'servers' | 'links'; title: string; ids: string[] }

const changeOf = (was: boolean, will: boolean): Change | undefined => (was && will ? undefined : will ? 'new' : 'leaving');
/** Уходящее со сбоем остаётся сбоем, но и об уходе сказано. */
const leaving = <T extends { status: MapService['status']; label: string }>(x: T): T => (x.status === 'fail' ? { ...x, label: `${x.label}, ${t.leaving}` } : { ...x, status: 'draft', label: t.leaving });

export function mapView({ applied, draft, rows, servers, links, modules }: { applied: Topology | null; draft: Topology; /** Ответ Komodo, null: не ответил */ rows: KServer[] | null; servers: MapServer[]; links: MapLink[]; modules: ModuleInfo[] }) {
  const title = roleTitles(modules);
  const find = (x: Topology | null, id: string) => x?.servers.find((s) => s.id === id);
  const cards = (x: Topology | null, id: string) => (find(x, id)?.roles ?? []).filter((r) => r !== 'ingress');

  const list = mergeServers(rows, draft, applied).map((row): ViewServer => {
    const id = row.name;
    const map = servers.find((s) => s.id === id);
    const [was, will] = [cards(applied, id), cards(draft, id)];
    const roles = [...new Set([...will, ...was])];
    const services = roles.map((role): ViewService => {
      const keys = role === 'controller' ? [role, 'komodo'] : domainKeysOf(ownerOf(modules, role), role);
      const change = changeOf(was.includes(role), will.includes(role)) ?? (keys.some((k) => applied!.domains[k] !== draft.domains[k]) ? 'edited' : undefined);
      // проверка с тем же именем могла остаться от прежней установки: к новому сервису она не относится
      const s = serviceState(role, change === 'new' ? undefined : map);
      const live = { role, title: title(role), status: s.kind, label: s.label };
      return { ...(change === 'leaving' ? leaving(live) : live), domain: (change === 'new' ? draft : applied)!.domains[keys[0]], href: serverHref(id, will.includes(role) ? `service-${role}` : undefined), change };
    });
    const own = serverState(row, map);
    const live = { status: own.kind, label: own.label };
    // уходящий без сбоя: у него своя подпись; сбой виден, кто бы о нём ни сказал
    const state = map && !row.leaving ? map : !row.leaving ? live : own.kind === 'fail' ? leaving(live) : map?.status === 'fail' ? leaving({ status: map.status, label: map.label }) : live;
    return {
      id, status: state.status, label: state.label, services, change: row.configured || row.leaving ? changeOf(!!find(applied, id), row.configured) : undefined,
      aux: (map?.services ?? []).filter((s) => !roles.includes(s.role) && (s.role === 'ingress' || (s.status !== 'ok' && s.status !== 'disabled'))),
    };
  });

  const same = (a: TLink | MapLink, b: TLink | MapLink) => a.id === b.id && a.from === b.from && a.to === b.to;
  const cascades = [
    ...links.map((l): ViewCascade => (draft.links.some((x) => same(x, l)) ? { ...l, key: l.id } : { ...leaving(l), key: l.id, change: 'leaving' })),
    ...draft.links.filter((l) => !links.some((x) => same(x, l))).map((l): ViewCascade => ({ key: `${l.id} new`, id: l.id, from: l.from, to: l.to, status: 'draft', label: text.server.notApplied, checks: [], change: 'new' })),
  ].filter((l) => [l.from, l.to].every((id) => list.some((s) => s.id === id)));

  const key = (l: ServiceLink) => JSON.stringify([l.from, l.to]);
  const [before, after] = [applied ? serviceLinks(applied, modules) : [], serviceLinks(draft, modules)];
  const wires: ViewWire[] = [
    ...before.map((l) => ({ ...l, change: changeOf(true, after.some((x) => key(x) === key(l))) })),
    ...after.filter((l) => !before.some((x) => key(x) === key(l))).map((l) => ({ ...l, change: 'new' as const })),
  ];

  const plan = layout({ servers: list.map((s) => ({ id: s.id, roles: [] })), links: cascades.map((l) => ({ ...l, id: l.key })) });
  const isNode = (id: string) => { const { services } = list.find((s) => s.id === id)!; return services.length > 0 && services.every((s) => needsAddress(modules, s.role)); };
  const last = plan.columns.length - 1;
  const stages: Stage[] = [
    { kind: 'servers', title: t.management, ids: plan.loose.filter((id) => !isNode(id)) },
    { kind: 'servers', title: last > 0 ? t.entry : t.nodes, ids: [...(plan.columns[0] ?? []), ...plan.loose.filter(isNode)] },
    ...plan.columns.slice(1).flatMap((ids, i): Stage[] => [
      { kind: 'links', title: t.links, ids: plan.lanes[i].map((l) => l.id) },
      { kind: 'servers', title: i + 1 === last ? t.exit : ids.every((id) => cascades.some((l) => l.from === id)) ? t.middle : t.middleExit, ids },
    ]),
  ];
  const shown = stages.filter((s) => s.ids.length > 0);
  // столбец один: серверы встают рядом, а не друг под другом у левого края
  const row = shown.length === 1 ? Array.from({ length: Math.min(3, shown[0].ids.length) }, (_, i, all = shown[0]): Stage => ({ ...all, title: i ? '' : all.title, ids: all.ids.filter((_id, n) => n % 3 === i) })) : shown;
  return { servers: list, cascades, wires, stages: row };
}
