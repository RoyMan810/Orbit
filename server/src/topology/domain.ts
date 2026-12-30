// Указывает ли домен на сервер: DNS-запрос с контроллера.
import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export type Resolve = (domain: string) => Promise<string[]>;
type Lookup = { resolve4: Resolve; resolve6: Resolve; cancel: () => void };
export interface DomainCheck {
  state: 'ok' | 'other' | 'missing' | 'unknown';
  found: string[];
}

const ABSENT = ['ENOTFOUND', 'ENODATA'];
const DNS_TIMEOUT_MS = 5000;

/** A и AAAA вместе. Отсутствие одной из записей не ошибка; другой сбой бросается с тем, что найти удалось (`found`). */
export async function resolveAll(domain: string, resolver: Lookup = new Resolver()): Promise<string[]> {
  const timer = setTimeout(() => resolver.cancel(), DNS_TIMEOUT_MS);
  const results = await Promise.allSettled([resolver.resolve4(domain), resolver.resolve6(domain)]);
  clearTimeout(timer);
  const found = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  const failed = results.find((r) => r.status === 'rejected' && !ABSENT.includes((r.reason as NodeJS.ErrnoException).code ?? ''));
  if (failed) throw Object.assign(new Error('DNS не ответил'), { found });
  return found;
}

/** BlockList сравнивает адреса, а не строки: разные записи одного IPv6 совпадают. */
function includes(found: string[], address: string): boolean {
  const list = new BlockList();
  const type = (a: string) => (isIP(a) === 6 ? 'ipv6' : 'ipv4');
  list.addAddress(address, type(address));
  return found.some((a) => list.check(a, type(a)));
}

export async function checkDomain(domain: string, address: string | undefined, resolve: Resolve): Promise<DomainCheck> {
  let found: string[];
  let failed = false;
  try {
    found = await resolve(domain);
  } catch (e) {
    const err = e as { code?: string; found?: string[] };
    found = err.found ?? [];
    failed = !ABSENT.includes(err.code ?? '');
  }
  if (address && includes(found, address)) return { state: 'ok', found };
  if (failed) return { state: 'unknown', found };
  if (!found.length) return { state: 'missing', found };
  return { state: address ? 'other' : 'unknown', found };
}
