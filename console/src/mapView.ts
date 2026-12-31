// Что показывает схема на «Обзоре»: применённое с состоянием проверок и поверх него черновик. Новое и уходящее отмечено, а не спрятано.
import { domainKeysOf, ownerOf, roleTitles, serverHref, type ModuleInfo, type Topology } from './lib.ts';
import { layout, needsAddress, serviceLinks, type KServer, type MapLink, type MapServer, type MapService, type ServiceLink } from './overview.ts';
import { mergeServers, serverState, serviceState } from './server/state.ts';
import { text } from './text.ts';

const t = text.overview;

/** new: есть только в черновике. leaving: из черновика убрано, но ещё применено. */
export type Change = 'new' | 'leaving';
export interface ViewService extends MapService { domain?: string; href: string; change?: Change }
/** aux: веб-сервер и служебные роли, с которыми что-то не так. */
export interface ViewServer extends Omit<MapServer, 'services'> { services: ViewService[]; aux: MapService[]; change?: Change }
export interface ViewCascade extends MapLink { change?: Change }
export interface ViewWire extends ServiceLink { change?: Change }
export interface Stage { kind: 'servers' | 'links'; title: string; ids: string[] }

const changeOf = (was: boolean, will: boolean): Change | undefined => (was && will ? undefined : will ? 'new' : 'leaving');
/** Уходящее со сбоем остаётся сбоем. */
const leaving = <T extends { status: MapService['status']; label: string }>(x: T): T => (x.status === 'fail' ? x : { ...x, status: 'draft', label: t.leaving });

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
      const change = changeOf(was.includes(role), will.includes(role));
      const s = serviceState(role, map);
      const live = { role, title: title(role), status: s.kind, label: s.label };
      const key = domainKeysOf(ownerOf(modules, role), role)[0] ?? role;
      return { ...(change === 'leaving' ? leaving(live) : live), domain: (will.includes(role) ? draft : applied)!.domains[key], href: serverHref(id, will.includes(role) ? `service-${role}` : undefined), change };
    });
    const state = map && !row.leaving ? map : { status: serverState(row, map).kind, label: serverState(row, map).label };
    return {
      id, status: state.status, label: state.label, services, change: row.configured || row.leaving ? changeOf(!!find(applied, id), row.configured) : undefined,
      aux: (map?.services ?? []).filter((s) => !roles.includes(s.role) && (s.role === 'ingress' || (s.status !== 'ok' && s.status !== 'disabled'))),
    };
  });

  // shortcut: у каскада с прежним именем и новыми концами видны прежние концы, пока план не применён; понадобится, когда концы станут править чаще, чем создавать каскад заново
  const cascades: ViewCascade[] = [
    ...links.map((l) => (draft.links.some((x) => x.id === l.id) ? l : { ...leaving(l), change: 'leaving' as const })),
    ...draft.links.filter((l) => !links.some((x) => x.id === l.id)).map((l): ViewCascade => ({ id: l.id, from: l.from, to: l.to, status: 'draft', label: text.server.notApplied, checks: [], change: 'new' })),
  ];

  const key = (l: ServiceLink) => JSON.stringify([l.from, l.to]);
  const [before, after] = [applied ? serviceLinks(applied, modules) : [], serviceLinks(draft, modules)];
  const wires: ViewWire[] = [
    ...before.map((l) => ({ ...l, change: changeOf(true, after.some((x) => key(x) === key(l))) })),
    ...after.filter((l) => !before.some((x) => key(x) === key(l))).map((l) => ({ ...l, change: 'new' as const })),
  ];

  const plan = layout({ servers: list.map((s) => ({ id: s.id, roles: [] })), links: cascades as unknown as Topology['links'] });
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
