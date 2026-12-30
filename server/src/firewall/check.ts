// Проверка портов снаружи: с сервера мониторинга пробуем порты серверов с manage и сверяем с ожиданием.
import type { Db } from '../db/index.ts';
import { isIP } from 'node:net';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { canonAddr, ruleSource } from './desired.ts';
import { firewallProvider, providerScript, runScript, TERMINAL } from './host.ts';
import type { FirewallInfo } from './observe.ts';
import { allStatuses } from '../monitoring/statuses.ts';

export interface CheckResult { address: string; port: number; proto: 'tcp' | 'udp'; expect: 'open' | 'closed'; result: 'open' | 'closed' | 'filtered-pass' | 'unknown' }
export interface CheckSummary { at: string; from_server: string | null; status: 'done' | 'not-checked'; reason: string | null; results: CheckResult[] }

const ANY_HOST = new Set(['', '0.0.0.0', '::']);
const RESULTS = new Set(['open', 'closed', 'filtered-pass', 'unknown']);

/** Источник (адрес или CIDR в каноне ufw) содержит адрес: правило пускает адрес мониторинга. */
export function coversAddr(from: string, addr: string): boolean {
  const [net, len] = from.split('/');
  if (isIP(net) !== isIP(addr)) return false;
  if (len === undefined) return net === addr;
  // сеть в каноне: биты хоста обнулены, значит адрес внутри, если его канон по длине сети равен сети
  return canonAddr(`${addr}/${len}`) === from;
}

/**
 * Ожидания по серверу: правило для всех = open; только для других источников = closed; публикация Docker в обход UFW = closed (риск обхода),
 * кроме 80 и 443/tcp: это вход сайтов у чужого nginx в контейнере.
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
  // порт на другом адресе сервера (частная сеть) по этому адресу не отвечает: снаружи его не проверить
  const published = (f.state?.docker?.published ?? []).filter((p) => ANY_HOST.has(p.host_ip) || canonAddr(p.host_ip) === canonAddr(address));
  for (const p of published) {
    const key = `${p.port}/${p.proto}`;
    // чужой nginx или Caddy в контейнере; порт, который своё правило UFW открывает только части адресов, Docker открывает всем
    const allow = f.state!.rules.filter((r) => r.port === p.port && (r.proto === p.proto || r.proto === 'any') && /^ufw (allow|limit)\b/.test(r.raw));
    const limited = allow.length > 0 && allow.every((r) => r.from !== null);
    if (p.proto === 'tcp' && (p.port === 80 || p.port === 443) && !limited) continue;
    if (!byKey.has(key) && !skipped.has(key)) byKey.set(key, { address, port: p.port, proto: p.proto, expect: 'closed' });
  }
  // close_published: опубликованный порт закрыт DOCKER-USER, даже если правило UFW открывает его всем
  for (const c of f.close ?? []) {
    const key = `${c.port}/${c.proto}`;
    if (!published.some((p) => p.port === c.port && p.proto === c.proto) && (byKey.get(key)?.expect === 'open' || skipped.has(key))) continue;
    skipped.delete(key); // правило UFW для мониторинга на порт Docker не действует
    if (monitor && c.allow_from.some((a) => coversAddr(ruleSource(a) ?? monitor, monitor))) byKey.delete(key);
    else byKey.set(key, { address, port: c.port, proto: c.proto, expect: 'closed' });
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

interface CheckDeps { db: Db; client: Pick<StackApi, 'executeTerminal'>; registry: ModuleRegistry; topology: Topology; now?: () => Date }

/** Статусы старше этого не считаются результатом проверки: «устарело» не выдаётся за «закрыт». */
const OUTSIDE_MAX_AGE_MS = 10 * 60_000;

/**
 * Проверка снаружи из Gatus: endpoint `outside.<сервер>.<порт>-<proto>` точки, которая стоит не на этом сервере.
 * Условие `[CONNECTED] == false`: успех = порт закрыт. null: результата нет, нужен запасной путь (check.sh).
 * Несколько точек: открытым порт считается, если его видит хоть одна.
 */
function outsideFromGatus(db: Db, server: string, t: Omit<CheckResult, 'result'>, now: number): { result: CheckResult['result']; point: string; at: number } | null {
  const id = `outside.${server}.${t.port}-${t.proto}`;
  const key = (db.prepare('SELECT gatus_key FROM checks WHERE id = ?').get(id) as { gatus_key: string | null } | undefined)?.gatus_key;
  // годятся только результаты позже начала последнего firewall.apply сервера (правила уже другие) и не старше OUTSIDE_MAX_AGE_MS; время берётся из результата, а не из момента чтения
  const since = Date.parse((db.prepare('SELECT started_at FROM firewall_apply WHERE server = ?').get(server) as { started_at: string } | undefined)?.started_at ?? '') || 0;
  let found: { result: CheckResult['result']; point: string; at: number } | null = null;
  for (const [point, statuses] of allStatuses(server)) {
    const last = statuses.find((x) => (key ? x.key === key : x.name === id))?.results?.at(-1);
    const at = Date.parse(last?.timestamp ?? '');
    if (!last || !Number.isFinite(at) || at <= since || now - at > OUTSIDE_MAX_AGE_MS) continue;
    const result = last.success ? 'closed' : 'open';
    if (!found || result === 'open') found = { result, point, at };
  }
  return found;
}

/**
 * Проверяет серверы из `infos` и сохраняет последний результат. Порты, для которых Gatus точки дал результат, берутся из statuses;
 * остальные идут запасным путём: одним запуском check.sh на сервере мониторинга. Сбой проверки не бросает исключений: он записывается как not-checked.
 */
export async function runCheck(d: CheckDeps, infos: Record<string, FirewallInfo>): Promise<void> {
  const monitor = d.topology.servers.find((s) => s.roles.includes('monitoring'));
  const nowMs = (d.now?.() ?? new Date()).getTime();
  const save = (server: string, c: Omit<CheckSummary, 'at' | 'from_server'>, from = monitor?.id ?? null, at = nowMs) =>
    d.db.prepare('INSERT INTO firewall_check (server, body) VALUES (?, ?) ON CONFLICT(server) DO UPDATE SET body = excluded.body').run(server, JSON.stringify({ at: new Date(at).toISOString(), from_server: from, ...c }));
  const skip = (server: string, reason: string) => save(server, { status: 'not-checked', reason, results: [] });

  const targets = new Map<string, Omit<CheckResult, 'result'>[]>();
  for (const [id, f] of Object.entries(infos)) {
    const address = d.topology.servers.find((s) => s.id === id)?.address;
    if (!address || !isIP(address)) skip(id, 'у сервера нет IP-адреса в топологии');
    else if (!f.state) skip(id, 'состояние файрвола не прочитано');
    else targets.set(id, expectations(f, address, monitor?.address ?? null));
  }
  // порты с результатом Gatus; остальные цели идут в check.sh
  const viaGatus = new Map<string, { target: CheckResult; point: string; at: number }[]>();
  const rest = new Map<string, Omit<CheckResult, 'result'>[]>();
  for (const [id, list] of targets) {
    for (const t of list) {
      const g = outsideFromGatus(d.db, id, t, nowMs);
      if (g) viaGatus.set(id, [...(viaGatus.get(id) ?? []), { target: { ...t, result: g.result }, point: g.point, at: g.at }]);
      else rest.set(id, [...(rest.get(id) ?? []), t]);
    }
  }
  const scriptTargets = new Map<string, Omit<CheckResult, 'result'>[]>();
  const noScript = (id: string) => (!monitor ? 'в топологии нет роли monitoring' : id === monitor.id ? 'мониторинг на этом же сервере' : null);
  for (const [id, list] of rest) if (!noScript(id)) scriptTargets.set(id, list);
  const all = [...scriptTargets.values()].flat();
  let script: { lines: string[] } | { error: string } | null = null;
  if (monitor && all.length) {
    const mod = firewallProvider(d.registry);
    try {
      if (!mod) throw new Error('нет модуля-поставщика файрвола');
      const r = await runScript(d.client, d.topology, monitor.id, providerScript(d.registry, mod, 'check.sh.hbs', { targets: all.map((t) => ({ address: t.address, port: t.port, proto: t.proto })) }), TERMINAL.check);
      if (r.exitCode !== 0) throw new Error(`код ${r.exitCode ?? 'не получен'}: ${r.lines.slice(-3).join(' ')}`);
      script = { lines: r.lines };
    } catch (e) {
      script = { error: `проверка не выполнена: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  for (const [id, list] of targets) {
    const g = viaGatus.get(id) ?? [];
    const r = rest.get(id) ?? [];
    const reason = noScript(id) ?? (script && 'error' in script ? script.error : null);
    // всё без результата и путь запасной недоступен: как раньше, сервер не проверен
    const why = r.length ? reason : noScript(id);
    if (!g.length && why) { skip(id, why); continue; }
    const rows: CheckResult[] = g.map((x) => x.target);
    if (r.length) rows.push(...(script && 'lines' in script && !reason ? parseCheck(script.lines, r) : r.map((t) => ({ ...t, result: 'unknown' as const }))));
    save(id, { status: 'done', reason: null, results: list.map((t) => rows.find((x) => x.port === t.port && x.proto === t.proto)!) }, g[0]?.point ?? monitor?.id ?? null, // at: время самого старого результата Gatus (запасной путь отработал сейчас)
      Math.min(...g.map((x) => x.at), nowMs));
  }
}
