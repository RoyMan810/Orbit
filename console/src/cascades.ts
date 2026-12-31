// Чистая логика экрана «Каскады»: сверка черновика с находками в панели и названия проверок.
import { patchLink, sameJson, type LinkSummary, type TLink, type Topology } from './lib.ts';
import { text } from './text.ts';

/** Каскад, найденный в профилях панели: GET /api/links/found. to: null, когда адрес выхода не совпал ни с одним сервером (домен). */
export interface FoundLink { from: string; to: string | null; address: string; outbound: TLink['outbound']; bridge_port: number; service_user?: string; exact: boolean }
export type PanelField = 'outbound' | 'bridge_port' | 'service_user';
export interface Pair { link: TLink; found: FoundLink }
export interface Compared {
  /** За ними ещё не следят. */
  fresh: FoundLink[];
  same: Pair[];
  /** Порт и протокол те же, а пользователя панель не назвала. */
  noUser: Pair[];
  changed: (Pair & { fields: PanelField[] })[];
  /** Адрес выхода задан доменом: сказать нечего. */
  unsure: Pair[];
  missing: TLink[];
}

const FIELDS: PanelField[] = ['outbound', 'bridge_port', 'service_user'];
/** Поля, где панель говорит другое. Чего она не назвала, то неизвестно. */
const differing = (l: TLink, f: FoundLink) => FIELDS.filter((k) => f[k] !== undefined && f[k] !== l[k]);

export function compareFound(links: TLink[], found: FoundLink[]): Compared {
  const left = new Set(links);
  const fresh = new Set(found);
  const pair = (fits: (l: TLink, f: FoundLink) => boolean): Pair[] => [...left].flatMap((link) => {
    const f = [...fresh].find((x) => x.from === link.from && fits(link, x));
    if (!f) return [];
    left.delete(link);
    fresh.delete(f);
    return [{ link, found: f }];
  });
  const bridge = (l: TLink, f: FoundLink) => l.outbound === f.outbound && l.bridge_port === f.bridge_port;
  const exit = (l: TLink, f: FoundLink) => l.to === f.to;
  // между двумя серверами бывает несколько каскадов: сначала самые похожие пары
  const exact = [
    ...pair((l, f) => exit(l, f) && !differing(l, f).length),
    ...pair((l, f) => exit(l, f) && bridge(l, f)),
    ...pair((l, f) => exit(l, f) && !!f.service_user && l.service_user === f.service_user),
    ...pair(exit),
  ].map((p) => ({ ...p, fields: differing(p.link, p.found) }));
  const unsure = pair((l, f) => f.to === null && bridge(l, f) && !(l.service_user && f.service_user && l.service_user !== f.service_user));
  // домен с того же входа может вести и на этот выход: пропавшим каскад не назвать
  for (const link of left) {
    const f = [...fresh].find((x) => x.from === link.from && x.to === null);
    if (f) { left.delete(link); unsure.push({ link, found: f }); }
  }
  const equal = exact.filter((p) => !p.fields.length).map(({ link, found: f }) => ({ link, found: f }));
  const nameless = (p: Pair) => !!p.link.service_user && !p.found.service_user;
  return { fresh: [...fresh], same: equal.filter((p) => !nameless(p)), noUser: equal.filter(nameless), changed: exact.filter((p) => p.fields.length), unsure, missing: [...left] };
}

/** Имя нового каскада: его видно в сбоях и сообщениях. */
export function linkId(links: { id: string }[], from: string, to: string): string {
  const base = `${from}-${to}`.slice(0, 58);
  let id = base;
  for (let n = 2; links.some((l) => l.id === id); n++) id = `${base}-${n}`;
  return id;
}

export const toLink = (links: TLink[], f: FoundLink, to: string, exitIp: string): TLink =>
  patchLink({ id: linkId(links, f.from, to), kind: 'cascade', from: f.from, to, outbound: f.outbound, bridge_port: f.bridge_port, expected_exit_ip: exitIp }, { service_user: f.service_user });

/** Каскад с данными из панели; остальное, введённое руками, остаётся. */
export const fillFrom = (l: TLink, f: FoundLink): TLink => patchLink(l, { outbound: f.outbound, bridge_port: f.bridge_port, ...(f.service_user ? { service_user: f.service_user } : {}) });

/** Применён тот же самый каскад: итоги проверок относятся к нему. Пороги на итоги не влияют. */
export function bridgeApplied(l: TLink, applied: Topology | null): boolean {
  const was = applied?.links.find((x) => x.id === l.id);
  return !!was && sameJson({ ...was, thresholds: undefined }, { ...l, thresholds: undefined });
}

/** Каким каскад применён. Переименованный в черновике узнаётся по входу, выходу и порту, если это не другой каскад черновика. */
export const appliedAs = (l: TLink, links: TLink[], applied: Topology | null): TLink | undefined =>
  applied?.links.find((x) => x.id === l.id)
  ?? applied?.links.find((x) => x.from === l.from && x.to === l.to && x.bridge_port === l.bridge_port && !links.some((y) => y.id === x.id));

/** Каскад, который уже занял этот порт на выходе. */
export const twinOf = (links: TLink[], f: FoundLink, to: string | null): TLink | undefined =>
  links.find((l) => l.from === f.from && l.to === to && l.outbound === f.outbound && l.bridge_port === f.bridge_port);

const t = text.cascades;
export type CheckKey = keyof typeof t.checks;
type Check = LinkSummary['checks'][number];
/** Какая это проверка. undefined: незнакомая. */
export function checkKey(k: Check): CheckKey | undefined {
  const key = k.kind === 'c3' ? k.check_id.slice(k.check_id.lastIndexOf('.') + 1) : k.kind;
  return Object.hasOwn(t.checks, key) ? (key as CheckKey) : undefined;
}
const ORDER = Object.keys(t.checks);
const rank = (k: Check) => { const key = checkKey(k); return key ? ORDER.indexOf(key) : ORDER.length; };
/** Сервер отдаёт проверки по алфавиту id. */
export const byImportance = (a: Check, b: Check): number => rank(a) - rank(b);
export function checkName(k: Check): string {
  const key = checkKey(k);
  if (key) return t.checks[key].name;
  const plain = k.title.replace(/^(C\d:? )?(связь [^:]+: )?/i, '');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}
