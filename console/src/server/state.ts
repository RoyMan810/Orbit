// Чистая логика страницы сервера: список серверов, состояния, подсказки об адресе и домене.
import type { AddressReply } from '../api.ts';
import { draftDiffers, fmtDuration, fwPerServer, incidentDuration, sshChoice, type BackupCopy, type Incident, type Issue, type ModuleInfo, type ModuleRole, type RoleTitle, type Topology } from '../lib.ts';
import { incidentText, isLoad, loadsOf, objectName, openState, type KServer, type MapServer } from '../overview.ts';
import { primaryFields, removedServer } from '../services.ts';
import { text } from '../text.ts';
import type { StatusKind } from '../ui/ui.tsx';

const t = text.server;

/** Строка GET /api/servers. */
export interface ServerRow extends KServer { version: string | null; err: string | null }
/** leaving: из черновика сервер уже убран, но в применённом ещё есть. */
export interface ListedServer { name: string; configured: boolean; link: ServerRow['status']; leaving?: boolean }
export interface State { kind: StatusKind; label: string }

/** Подключённые серверы и серверы черновика одним списком. komodo null: Komodo не ответил, связь неизвестна. */
export function mergeServers(komodo: KServer[] | null, topology: Topology, applied?: Topology | null): ListedServer[] {
  const link = (id: string) => komodo?.find((k) => k.name === id)?.status ?? 'unknown' as const;
  const leaving = (applied?.servers ?? []).filter((a) => !topology.servers.some((s) => s.id === a.id));
  return [
    ...topology.servers.map((s) => ({ name: s.id, configured: true, link: link(s.id) })),
    ...leaving.map((s) => ({ name: s.id, configured: false, leaving: true, link: link(s.id) })),
    ...(komodo ?? []).filter((k) => ![...topology.servers, ...leaving].some((s) => s.id === k.name)).map((k) => ({ name: k.name, configured: false, link: k.status })),
  ];
}

/** Komodo не ответил: имена последнего ответа остаются, связь и версия уже неизвестны. */
export const unreachable = (rows: ServerRow[] | null | undefined): ServerRow[] | null => rows?.map((r) => ({ ...r, status: 'unknown', version: null, err: null })) ?? null;

/** Какой сервер открыть сразу: со сбоем, затем ненастроенный, затем первый. */
export const pickServer = (rows: (ListedServer & { attention?: boolean })[]): string | null =>
  (rows.find((r) => r.attention || r.link === 'offline') ?? rows.find((r) => !r.configured) ?? rows[0])?.name ?? null;

/** Имя сервера или каскада из адреса /servers/<имя>, /cascades/<имя>. */
export function nameAt(path: string): string | undefined {
  const raw = /^\/(?:servers|cascades)\/(.+)$/.exec(path)?.[1];
  try {
    return raw && decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Состояние сервера в списке. map: он же на Обзоре; нет его там: сервер ещё не применён. incidents: по ним видна высокая нагрузка. */
export function serverState(row: ListedServer, map: MapServer | undefined, incidents: Incident[] = []): State {
  const link = text.overview.server[row.link];
  if (row.link === 'offline') return { kind: 'fail', label: link };
  if (row.leaving) return { kind: 'draft', label: t.leaving };
  if (!row.configured) return { kind: 'disabled', label: t.notConfigured };
  if (row.link !== 'online') return { kind: row.link, label: link };
  if (!map) return { kind: 'draft', label: t.notApplied };
  const kinds = map.services.map((s) => s.status);
  if (map.status === 'fail' || kinds.includes('fail')) return { kind: 'fail', label: text.overview.service.fail };
  if (loadsOf(incidents).some((i) => i.object.split(':')[1] === row.name)) return { kind: 'warn', label: text.monitoring.attention };
  if (kinds.includes('warn')) return { kind: 'warn', label: t.attention };
  if (kinds.includes('unknown') || kinds.includes('skipped')) return { kind: 'unknown', label: text.overview.service.unknown };
  return { kind: 'ok', label: kinds.includes('ok') ? t.fine : link };
}

/** Состояние сервиса из данных Обзора. Нет его там: ещё не применён. */
export function serviceState(role: string, map: MapServer | undefined): State {
  const s = map?.services.find((x) => x.role === role);
  return s ? { kind: s.status, label: s.label } : { kind: 'draft', label: t.notApplied };
}

/** Откуда адрес. fill: прочитанный публичный адрес, который можно подставить. */
export function addressNote(value: string, read: AddressReply): { text: string; fill?: string } {
  const a = t.address;
  if (!read.address) return { text: value ? a.unchecked : read.reason ?? a.failed };
  if (value === read.address) return { text: a.same };
  if (read.public) return { text: value ? `${a.manual}. ${a.read(read.address)}` : a.read(read.address), fill: read.address };
  return { text: value ? `${a.manual}. ${a.private(read.address)}` : `${a.private(read.address)}. ${a.enter}` };
}

/** Адрес пришёл позже, чем добавили сервисы (wanted). null: подставлять нечего или уже незачем: сервисы убрали, черновик отменили, адрес ввели. */
export function lateAddress(t: Topology, applied: Topology | null, id: string, wanted: string[], read: AddressReply): string | null {
  const s = t.servers.find((x) => x.id === id);
  if (!s || s.address || !read.public || !s.roles.some((r) => wanted.includes(r)) || (applied && !draftDiffers(t, applied))) return null;
  return read.address;
}

/** Сколько первых карточек идёт в левый столбец, чтобы высокий из двух был пониже. По весам, а не по высоте на экране: карточка не перескакивает во время ввода. */
export function splitCards(weights: number[]): number {
  const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
  const tall = (k: number) => Math.max(sum(weights.slice(0, k)), sum(weights.slice(k)));
  return weights.reduce((best, _, i) => (tall(i + 1) < tall(best) ? i + 1 : best), Math.min(1, weights.length));
}

/** Похоже на IP: с доменным именем вместо адреса сверить домен сайта нельзя. */
export const isIp = (s: string | undefined): s is string => !!s && (/^\d+(\.\d+){3}$/.test(s) || s.includes(':'));

export interface DomainReply { state: 'ok' | 'other' | 'missing' | 'unknown'; found: string[] }
/** Предупреждение, не запрет: домен может стоять за CDN. */
export function domainNote(r: DomainReply, hasAddress: boolean): { kind: StatusKind; text: string } {
  const d = t.domain;
  if (r.state === 'ok') return { kind: 'ok', text: d.ok };
  if (r.state === 'other') return { kind: 'warn', text: d.other(r.found.join(', ')) };
  if (r.state === 'missing') return { kind: 'warn', text: d.missing };
  return { kind: 'unknown', text: !hasAddress && r.found.length ? d.noAddress(r.found.join(', ')) : d.unknown };
}

/** Обязательное поле, для которого хук options не дал ни одного значения: добавлять сервис рано. */
export function emptyChoice(role: ModuleRole, reply: { options: Record<string, unknown>; message?: string }): string | null {
  const props = (role.config_schema?.properties ?? {}) as Record<string, { title?: string }>;
  for (const f of primaryFields(role.config_schema ?? null)) {
    const list = reply.options[f];
    if (Array.isArray(list) ? list.length === 0 : list === undefined && reply.message) return reply.message ? reply.message.replace(/[^.!?]$/, '$&.') : t.add.empty(props[f]?.title ?? f);
  }
  return null;
}

/** draft: сервер есть только в черновике. disconnect: подключён, но не применён. plan: сервисы останавливает план. forget: недоступен, остановить нечем. */
export type Removal = { how: 'draft' | 'disconnect' | 'plan' | 'forget' } | { why: string };
/** Как убрать сервер или почему сейчас нельзя. inKomodo null: список серверов не прочитан. */
export function removalOf(p: { id: string; link: ServerRow['status']; inKomodo: boolean | null; topology: Topology; applied: Topology | null; modules: ModuleInfo[]; phase?: string; changed?: boolean }): Removal {
  const x = t.drop.why;
  if (p.phase === 'running') return { why: x.running };
  if (p.phase === 'lost') return { why: x.lost };
  if (p.changed) return { why: text.bar.changed };
  const live = p.applied?.servers.some((s) => s.id === p.id) ? p.applied : null;
  // черновик, где убран только этот сервер, это прошлая незаконченная попытка
  if (live && draftDiffers(p.topology, live) && !removedServer(p.topology, live, p.modules, [p.id])) return { why: x.others };
  if (p.inKomodo === null || (p.inKomodo && p.link === 'unknown')) return { why: x.unknown };
  if (!live) return { how: p.inKomodo ? 'disconnect' : 'draft' };
  return { how: p.inKomodo && p.link !== 'online' ? 'forget' : 'plan' };
}

/** То же замечание о SSH, что даст проверка черновика, но сразу при выборе. */
export function sshIssue(topology: Topology, id: string): Issue | null {
  const { mode, list } = sshChoice(topology, id);
  if (!fwPerServer(topology, id).manage || (mode === 'list' && list.length)) return null;
  return { rule: 'R6', path: `firewall.per_server.${id}.ssh.allow_from`, ...(mode === 'any' ? { severity: 'warning', ...text.firewall.sshAnyIssue } : { severity: 'error', ...text.firewall.sshNoneIssue }) };
}

export interface ServerEvent { key: string; at: string; status: State; text: string; href?: string }
export interface EventSources { incidents: Incident[]; backups: (Pick<BackupCopy, 'id' | 'created_at' | 'verify'> & { server?: string })[]; revisions: { id: number; created_at: string; summary: string; diff: string }[] }
/** События одного сервера, без id всех; новые сверху. У процедур журнала сервер не указан, поэтому их здесь нет. */
export function serverEvents(id: string | undefined, s: EventSources, title: RoleTitle): ServerEvent[] {
  const e = t.events;
  const mine = (diff: string) => { if (id === undefined) return true; try { return (JSON.parse(diff) as { server?: unknown } | null)?.server === id; } catch { return false; } };
  return [
    ...s.incidents.filter((i) => id === undefined || i.object.split(':')[1] === id).map((i): ServerEvent => ({
      key: `i${i.id}`, at: i.started_at, href: `/incidents/${i.id}`,
      status: i.state === 'open' ? openState(i) : i.state === 'absorbed' ? { kind: 'skipped', label: text.monitoring.isAbsorbed } : { kind: 'disabled', label: text.monitoring.isClosed },
      text: `${isLoad(i.object) ? incidentText(i) : `${objectName(i.object, title)}: ${i.title}`}${i.closed_at ? `, ${e.lasted(fmtDuration(incidentDuration(i, 0)))}` : ''}`,
    })),
    ...s.backups.map((b): ServerEvent => ({ key: `b${b.id}`, at: b.created_at, status: { kind: ({ ok: 'ok', failed: 'fail', stale: 'stale', never: 'unknown' } as const)[b.verify], label: e.verify[b.verify] }, text: id === undefined && b.server ? e.copyOf(b.server) : e.copy })),
    ...s.revisions.filter((r) => mine(r.diff)).map((r): ServerEvent => ({ key: `r${r.id}`, at: r.created_at, status: { kind: 'disabled', label: e.journal }, text: r.summary })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
