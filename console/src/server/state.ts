// Чистая логика страницы сервера: список серверов, состояния, подсказки об адресе и домене.
import type { AddressReply } from '../api.ts';
import { draftDiffers, type ModuleRole, type Topology } from '../lib.ts';
import type { KServer, MapServer } from '../overview.ts';
import { primaryFields } from '../services.ts';
import { text } from '../text.ts';
import type { StatusKind } from '../ui/ui.tsx';

const t = text.server;

/** Строка GET /api/servers. */
export interface ServerRow extends KServer { version: string | null; err: string | null }
export interface ListedServer { name: string; configured: boolean; link: ServerRow['status'] }
export interface State { kind: StatusKind; label: string }

/** Подключённые серверы и серверы черновика одним списком. komodo null: Komodo не ответил, связь неизвестна. */
export function mergeServers(komodo: ServerRow[] | null, topology: Topology): ListedServer[] {
  return [
    ...topology.servers.map((s) => ({ name: s.id, configured: true, link: komodo?.find((k) => k.name === s.id)?.status ?? 'unknown' as const })),
    ...(komodo ?? []).filter((k) => !topology.servers.some((s) => s.id === k.name)).map((k) => ({ name: k.name, configured: false, link: k.status })),
  ];
}

/** Komodo не ответил: имена последнего ответа остаются, связь и версия уже неизвестны. */
export const unreachable = (rows: ServerRow[] | null | undefined): ServerRow[] | null => rows?.map((r) => ({ ...r, status: 'unknown', version: null, err: null })) ?? null;

/** Какой сервер открыть сразу: со сбоем, затем ненастроенный, затем первый. */
export const pickServer = (rows: (ListedServer & { attention?: boolean })[]): string | null =>
  (rows.find((r) => r.attention || r.link === 'offline') ?? rows.find((r) => !r.configured) ?? rows[0])?.name ?? null;

/** Имя сервера из адреса /servers/<имя>. */
export function serverAt(path: string): string | undefined {
  const raw = /^\/servers\/(.+)$/.exec(path)?.[1];
  try {
    return raw && decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Состояние сервера в списке. map: он же на Обзоре; нет его там: сервер ещё не применён. */
export function serverState(row: ListedServer, map: MapServer | undefined): State {
  const link = text.overview.server[row.link];
  if (row.link === 'offline') return { kind: 'fail', label: link };
  if (!row.configured) return { kind: 'disabled', label: t.notConfigured };
  if (row.link !== 'online') return { kind: row.link, label: link };
  if (!map) return { kind: 'draft', label: t.notApplied };
  const kinds = map.services.map((s) => s.status);
  if (map.status === 'fail' || kinds.includes('fail')) return { kind: 'fail', label: text.overview.service.fail };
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
