// Проверка портов снаружи (ТЗ 11): с сервера мониторинга пробуем порты серверов с manage и сверяем с ожиданием.
import type { Db } from '../db/index.ts';
import { isIP } from 'node:net';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { canonAddr } from './desired.ts';
import { firewallProvider, providerScript, runScript, TERMINAL } from './host.ts';
import type { FirewallInfo } from './observe.ts';

export interface CheckResult { address: string; port: number; proto: 'tcp' | 'udp'; expect: 'open' | 'closed'; result: 'open' | 'closed' | 'filtered-pass' | 'unknown' }
export interface CheckSummary { at: string; from_server: string | null; status: 'done' | 'not-checked'; reason: string | null; results: CheckResult[] }

const ANY_HOST = new Set(['', '0.0.0.0', '::']);
const RESULTS = new Set(['open', 'closed', 'filtered-pass', 'unknown']);

/** Источник (адрес или CIDR в каноне ufw) содержит адрес: правило пускает адрес мониторинга. */
function coversAddr(from: string, addr: string): boolean {
  const [net, len] = from.split('/');
  if (isIP(net) !== isIP(addr)) return false;
  if (len === undefined) return net === addr;
  // сеть в каноне: биты хоста обнулены, значит адрес внутри, если его канон по длине сети равен сети
  return canonAddr(`${addr}/${len}`) === from;
}

/**
 * Ожидания по серверу: правило для всех = open; только для других источников = closed; публикация Docker в обход UFW = closed (риск обхода).
 * Одинаковые (порт, proto) схлопываются: open сильнее; порт, открытый адресу мониторинга, не проверяется. Диапазоны портов не проверяются.
 */
export function expectations(f: FirewallInfo, address: string, monitorAddress: string | null): Omit<CheckResult, 'result'>[] {
  const monitor = monitorAddress ? canonAddr(monitorAddress) : null;
  const byKey = new Map<string, Omit<CheckResult, 'result'>>();
  const skipped = new Set<string>();
  for (const r of f.desired) {
    if (typeof r.port !== 'number') continue;
    const key = `${r.port}/${r.proto}`;
    if (r.from === null) byKey.set(key, { address, port: r.port, proto: r.proto, expect: 'open' });
    else if (monitor && coversAddr(r.from, monitor)) skipped.add(key);
    else if (!byKey.has(key)) byKey.set(key, { address, port: r.port, proto: r.proto, expect: 'closed' });
  }
  for (const p of f.state?.docker?.published ?? []) {
    const key = `${p.port}/${p.proto}`;
    if (ANY_HOST.has(p.host_ip) && !byKey.has(key) && !skipped.has(key)) byKey.set(key, { address, port: p.port, proto: p.proto, expect: 'closed' });
  }
  for (const k of skipped) if (byKey.get(k)?.expect === 'closed') byKey.delete(k);
  return [...byKey.values()];
}

/** Строки `<адрес> <порт> <proto> <результат>`; цель без строки или с незнакомым результатом: unknown. */
export function parseCheck(lines: string[], targets: Omit<CheckResult, 'result'>[]): CheckResult[] {
  const got = new Map<string, string>();
  for (const l of lines) {
    const [a, p, pr, res] = l.trim().split(/\s+/);
    if (res !== undefined && RESULTS.has(res)) got.set(`${a} ${p} ${pr}`, res);
  }
  return targets.map((t) => ({ ...t, result: (got.get(`${t.address} ${t.port} ${t.proto}`) ?? 'unknown') as CheckResult['result'] }));
}

export const readChecks = (db: Db): Record<string, CheckSummary> =>
  Object.fromEntries((db.prepare('SELECT server, body FROM firewall_check').all() as { server: string; body: string }[]).map((r) => [r.server, JSON.parse(r.body) as CheckSummary]));

interface CheckDeps { db: Db; client: Pick<StackApi, 'executeTerminal'>; registry: ModuleRegistry; topology: Topology }

/** Проверяет серверы из `infos` одним запуском на сервере мониторинга и сохраняет последний результат. Сбой проверки не бросает исключений: он записывается как not-checked. */
export async function runCheck(d: CheckDeps, infos: Record<string, FirewallInfo>): Promise<void> {
  const monitor = d.topology.servers.find((s) => s.roles.includes('monitoring'));
  const at = new Date().toISOString();
  const save = (server: string, c: Omit<CheckSummary, 'at' | 'from_server'>) =>
    d.db.prepare('INSERT INTO firewall_check (server, body) VALUES (?, ?) ON CONFLICT(server) DO UPDATE SET body = excluded.body').run(server, JSON.stringify({ at, from_server: monitor?.id ?? null, ...c }));
  const skip = (server: string, reason: string) => save(server, { status: 'not-checked', reason, results: [] });

  const targets = new Map<string, Omit<CheckResult, 'result'>[]>();
  for (const [id, f] of Object.entries(infos)) {
    const address = d.topology.servers.find((s) => s.id === id)?.address;
    if (!monitor) skip(id, 'в топологии нет роли monitoring');
    else if (id === monitor.id) skip(id, 'мониторинг на этом же сервере');
    else if (!address || !isIP(address)) skip(id, 'у сервера нет IP-адреса в топологии');
    else if (!f.state) skip(id, 'состояние файрвола не прочитано');
    else targets.set(id, expectations(f, address, monitor.address ?? null));
  }
  const all = [...targets.values()].flat();
  if (!monitor || !all.length) {
    for (const id of targets.keys()) save(id, { status: 'done', reason: null, results: [] });
    return;
  }
  const mod = firewallProvider(d.registry);
  try {
    if (!mod) throw new Error('нет модуля-поставщика файрвола');
    const r = await runScript(d.client, d.topology, monitor.id, providerScript(d.registry, mod, 'check.sh.hbs', { targets: all.map((t) => ({ address: t.address, port: t.port, proto: t.proto })) }), TERMINAL.check);
    if (r.exitCode !== 0) throw new Error(`код ${r.exitCode ?? 'не получен'}: ${r.lines.slice(-3).join(' ')}`);
    for (const [id, list] of targets) save(id, { status: 'done', reason: null, results: parseCheck(r.lines, list) });
  } catch (e) {
    for (const id of targets.keys()) skip(id, `проверка не выполнена: ${e instanceof Error ? e.message : String(e)}`);
  }
}
