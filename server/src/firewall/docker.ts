// Закрытие опубликованных портов Docker (ТЗ 11, ADR 0008): блок DOCKER-USER в after.rules и after6.rules. Чистые функции.
// Почему правила такие: без `--ctstate DNAT` условие по порту резало бы и исходящие соединения контейнеров на такой же внешний порт;
// RETURN на каждый адрес вместо `! --ctorigsrc`, потому что адресов может быть несколько.
import { isIP } from 'node:net';
import type { FirewallState } from '../hooks/runner.ts';
import type { ClosePort, Topology } from '../topology/types.ts';
import { canonAddr } from './desired.ts';

/** Порт с разрешёнными адресами: allow_from записи, иначе адреса администратора. */
export type CloseEntry = Required<ClosePort>;
export const closeList = (t: Topology, server: string): CloseEntry[] =>
  (t.firewall.per_server?.[server]?.close_published ?? []).map((c) => ({ port: c.port, proto: c.proto, allow_from: [...new Set(c.allow_from ?? t.firewall.admin_allow_from)] }));

/** Значения идут в shell-скрипт и в iptables: ответ — недопустимое значение или null. */
export function invalidClose(list: CloseEntry[]): string | null {
  for (const c of list) {
    if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) return `порт ${c.port}`;
    if (c.proto !== 'tcp' && c.proto !== 'udp') return `протокол ${c.proto}`;
    for (const a of c.allow_from) {
      const canon = canonAddr(a);
      if (canon === null || canon.endsWith('/0')) return `адрес ${a}`;
    }
  }
  return null;
}

/** Строки блока без маркеров (их добавляет шаблон) для одного семейства; портов нет: блока нет. Список должен пройти invalidClose. */
export function blockLines(list: CloseEntry[], family: 4 | 6): string[] | null {
  if (!list.length) return null;
  return [
    '*filter',
    ':DOCKER-USER - [0:0]',
    '-A DOCKER-USER -i docker0 -j RETURN',
    '-A DOCKER-USER -i br-+ -j RETURN',
    ...list.flatMap(({ port, proto, allow_from }) => {
      const rule = `-A DOCKER-USER -p ${proto} -m conntrack --ctstate DNAT --ctorigdstport ${port}`;
      const addrs = [...new Set(allow_from.map((a) => canonAddr(a)!))].filter((a) => isIP(a.split('/')[0]) === family);
      return [...addrs.map((a) => `${rule} --ctorigsrc ${a} -j RETURN`), `${rule} -j DROP`];
    }),
    'COMMIT',
  ];
}

/** `iptables -S` переставляет условия и дописывает маски: сравниваем набор условий с каноном адреса. */
export const normRule = (line: string): string =>
  line.replace(/ -m (conntrack|tcp|udp)\b/g, '').trim().split(/\s+(?=-)/)
    .map((p) => p.replace(/^(--ctorigsrc) (\S+)$/, (_, f: string, a: string) => `${f} ${canonAddr(a) ?? a}`))
    .sort().join(' ');

const DOCKER_DEFAULT = normRule('-A DOCKER-USER -j RETURN'); // его создавал Docker до 28.2.2
const rules = (block: string[] | null | undefined) => (block ?? []).filter((l) => l.startsWith('-A '));
const ofPort = (block: string[] | null | undefined, p: { port: number; proto: string }) => rules(block).filter((l) => l.includes(` -p ${p.proto} `) && l.includes(`--ctorigdstport ${p.port} `));
const portsOf = (block: string[] | null | undefined) =>
  rules(block).flatMap((l) => {
    const m = / -p (tcp|udp) .*--ctorigdstport (\d+) .*-j DROP$/.exec(l);
    return m ? [{ proto: m[1], port: Number(m[2]) }] : [];
  });

/** Порты, которые сейчас закрывает живая цепочка: по ней, а не по топологии, судят о рисках. */
export function closedPorts(s: FirewallState): { port: number; proto: string }[] {
  const d = s.docker;
  if (d?.backend !== 'iptables') return []; // при nftables цепочка есть, но не действует
  const v6 = s.ipv6 === false || !d.user_chain?.v6 ? null : portsOf(d.user_chain.v6);
  return portsOf(d.user_chain?.v4).filter((p) => !v6 || v6.some((x) => x.port === p.port && x.proto === p.proto));
}

export interface DockerChange { v4: string[] | null; v6: string[] | null; ports: { port: number; proto: 'tcp' | 'udp' }[] }

/** Часть шага firewall.apply про порты Docker. change нет: менять нечего или нельзя (тогда причина в warnings и refused). */
export function dockerPlan(list: CloseEntry[], state: FirewallState, server: string): { change?: DockerChange; diff: string[]; warnings: string[]; refused?: string } {
  const d = state.docker;
  const after4 = d?.after?.v4.block;
  const after6 = d?.after?.v6.block;
  const none = (refused?: string) => ({ diff: [], warnings: refused ? [refused] : [], refused });
  if (!list.length && !after4 && !after6) return none();
  if (d?.backend?.startsWith('nftables')) return none(list.length ? `Docker на сервере ${server} с бэкендом nftables: порты из close_published не закрыты` : undefined);
  if (d?.backend !== 'iptables') return none(`бэкенд Docker на сервере ${server} не определён: порты Docker не меняются`);
  const bad = invalidClose(list);
  if (bad) return none(`порты Docker на сервере ${server} не меняются: недопустимое значение (${bad})`);
  const v4 = blockLines(list, 4);
  const v6 = blockLines(list, 6);
  const live4 = d.user_chain?.v4 ?? null;
  const live6 = d.user_chain?.v6 ?? null;
  const foreignLive = (live: string[] | null, ...ours: (string[] | null | undefined)[]) => {
    const known = new Set([DOCKER_DEFAULT, ...ours.flatMap(rules).map(normRule)]);
    return (live ?? []).some((l) => !known.has(normRule(l)));
  };
  if (!d.after || d.after.v4.foreign || d.after.v6.foreign || foreignLive(live4, after4, v4) || foreignLive(live6, after6, v6)) {
    return none(`в DOCKER-USER или after*.rules сервера ${server} есть чужие правила (или файлы не прочитаны): блок Orbit стёр бы их при каждом ufw reload, порты Docker не меняются`);
  }
  const warnings = list
    .filter((c) => !d.published.some((p) => p.port === c.port && p.proto === c.proto))
    .map((c) => `порт ${c.port}/${c.proto} на сервере ${server} сейчас не опубликован Docker (контейнер мог быть остановлен): правило всё равно ставится`);

  const have4 = new Set((live4 ?? []).map(normRule));
  const have6 = new Set((live6 ?? []).map(normRule));
  // IPV6=no: after6.rules не загружается; цепочки v6 нет (нет ip6tables): требовать нечего
  const missing = (want: string[], have: Set<string>) => want.some((l) => !have.has(normRule(l)));
  const missing4 = (l: string[]) => missing(l, have4);
  const missing6 = (l: string[]) => state.ipv6 !== false && live6 !== null && missing(l, have6);
  const same = (a: string[] | null | undefined, b: string[] | null) => JSON.stringify(a ?? null) === JSON.stringify(b);
  if (same(after4, v4) && same(after6, v6) && !missing4(rules(v4)) && !missing6(rules(v6))) return { diff: [], warnings };

  const diff = [
    ...list
      .filter((c) => !same(ofPort(after4, c), ofPort(v4, c)) || !same(ofPort(after6, c), ofPort(v6, c)) || missing4(ofPort(v4, c)) || missing6(ofPort(v6, c)))
      .map((c) => `+ Docker ${c.port}/${c.proto}: закрыт для всех${c.allow_from.length ? `, кроме ${c.allow_from.join(', ')}` : ''}`),
    ...[...new Set([...portsOf(after4), ...portsOf(after6)].filter((p) => !list.some((c) => c.port === p.port && c.proto === p.proto)).map((p) => `- Docker ${p.port}/${p.proto}: снова открыт`))],
  ];
  return { change: { v4, v6, ports: list.map(({ port, proto }) => ({ port, proto })) }, diff: diff.length ? diff : ['~ Docker: правила закрытия портов записываются заново'], warnings };
}
