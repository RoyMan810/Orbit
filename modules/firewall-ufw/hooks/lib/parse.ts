// Разбор вывода read.sh в FirewallState (чистые функции, без ввода-вывода).
import type { FirewallState, ObservedRule } from '../../../../server/src/hooks/runner.ts';

/** Секции `### orbit:<имя>`; без `### orbit:end` вывод считается битым. */
export function splitSections(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let cur: string[] | null = null;
  let ended = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^### orbit:(\S+)$/.exec(line);
    if (m) {
      if (m[1] === 'end') {
        ended = true;
        break;
      }
      cur = out[m[1]] = [];
    } else cur?.push(line);
  }
  if (!ended) throw new Error('Ответ сервера пришёл не полностью, прочитайте ещё раз\nнет «### orbit:end»');
  return out;
}

const PORT = String.raw`(\d+)(?::(\d+))?`;
const FROM_FORM = new RegExp(String.raw`^from (\S+) to any port ${PORT}(?: proto (tcp|udp))?$`);
const SHORT_FORM = new RegExp(String.raw`^${PORT}(?:/(tcp|udp))?$`);

const portOf = (a: string, b?: string): number | [number, number] => (b ? [Number(a), Number(b)] : Number(a));

/** Строка `ufw <действие> ...` из `ufw show added`. Неизвестная форма: port 0, proto any (ядро сочтёт правило чужим), raw сохранён. */
export function parseRule(raw: string): ObservedRule {
  const unknown: ObservedRule = { port: 0, proto: 'any', from: null, comment: null, v6: null, raw, delete_argv: null };
  const head = /^ufw (allow|deny|limit|reject) (.*)$/.exec(raw);
  if (!head) return unknown;
  const cm = / comment '([^']*)'$/.exec(head[2]);
  const spec = cm ? head[2].slice(0, cm.index) : head[2];
  // не allow: правило чужое, метку не принимаем
  const comment = head[1] === 'allow' ? (cm?.[1] ?? null) : null;
  const argv = (spec: string) => ['delete', head[1], ...spec.split(' '), ...(cm ? ['comment', cm[1]] : [])];
  let m = FROM_FORM.exec(spec);
  if (m) return { port: portOf(m[2], m[3]), proto: (m[4] as 'tcp' | 'udp' | undefined) ?? 'any', from: m[1], comment, v6: m[1].includes(':'), raw, delete_argv: argv(spec) };
  m = SHORT_FORM.exec(spec);
  if (m) return { port: portOf(m[1], m[2]), proto: (m[3] as 'tcp' | 'udp' | undefined) ?? 'any', from: null, comment, v6: null, raw, delete_argv: argv(spec) };
  return unknown;
}

const kv = (lines: string[] = []) => Object.fromEntries(lines.flatMap((l) => { const m = /^(\w+)=(.*)$/.exec(l.trim()); return m ? [[m[1], m[2]]] : []; }));

function parseDocker(s: Record<string, string[]>): FirewallState['docker'] {
  // публикации разбираются независимо от бэкенда: `docker info` мог отдать null или ошибку, а контейнеры при этом есть
  let backend: string | null = null;
  let backendOk = true;
  try {
    backend = (JSON.parse((s['docker-backend'] ?? []).join('\n')) as { Driver?: string } | null)?.Driver ?? null;
  } catch {
    backendOk = false;
  }
  const fwd = (s['ip-forward'] ?? []).join('').trim();
  const published: NonNullable<FirewallState['docker']>['published'] = [];
  for (const line of s['docker-published'] ?? []) {
    const [name, mode, json] = line.split('|');
    if (!json || mode === 'host') continue;
    let ports: Record<string, { HostIp: string; HostPort: string }[] | null>;
    try {
      ports = JSON.parse(json);
    } catch {
      continue;
    }
    for (const [key, binds] of Object.entries(ports ?? {})) {
      const proto = key.split('/')[1];
      if (proto !== 'tcp' && proto !== 'udp') continue;
      for (const b of binds ?? []) if (!/^(127\.|::1$)/.test(b.HostIp)) published.push({ container: name.replace(/^\//, ''), port: Number(b.HostPort), proto, host_ip: b.HostIp });
    }
  }
  if (!backendOk && published.length === 0) return null; // docker не установлен или не отвечает
  const chain = (lines: string[] = []) => {
    const l = lines.map((x) => x.trim()).filter(Boolean);
    return !l.length || l.includes('none') ? null : l.filter((x) => x.startsWith('-A '));
  };
  return {
    backend, ip_forward: fwd === '' ? null : fwd === '1', published,
    user_chain: { v4: chain(s['docker-user']), v6: chain(s['docker-user6']) },
    after: { v4: parseAfter(s['after-rules']), v6: parseAfter(s['after6-rules']) },
  };
}

/** Блок Orbit и чужие строки DOCKER-USER в after*.rules. Блок без конца считается чужим: замена стёрла бы остаток файла. */
function parseAfter(lines: string[] = []): { block: string[] | null; foreign: boolean } {
  let block: string[] | null = null;
  let inside = false;
  let foreign = false;
  for (const line of lines.map((x) => x.trim())) {
    if (line === '# orbit-docker-begin') {
      inside = true;
      block ??= [];
    } else if (line === '# orbit-docker-end') inside = false;
    else if (inside) {
      if (line) block!.push(line);
    } else if (!line.startsWith('#') && line.includes('DOCKER-USER')) foreign = true;
  }
  return { block, foreign: foreign || inside };
}

export function parseObserved(text: string): FirewallState {
  const s = splitSections(text);
  const installed = (s['ufw-version'] ?? []).join('').trim() !== 'none' && (s['ufw-version'] ?? []).join('').trim() !== '';
  const conf = kv(s['ufw-conf']);
  const status = (s.status ?? []).find((l) => l.startsWith('Status:'));
  // ошибка ufw вместо ответа: «правил нет» было бы ложью, по ней сверка сочла бы правила удалёнными
  if (installed && !status) throw new Error(`ufw status не прочитан: ${(s.status ?? []).join(' ').trim() || 'пустой ответ'}`);
  if (installed && !s.added?.some((l) => l.startsWith('Added user rules'))) throw new Error(`ufw show added не прочитан: ${(s.added ?? []).join(' ').trim() || 'пустой ответ'}`);
  const d = /^Default: (\w+) \(incoming\), (\w+) \(outgoing\), (\w+) \(routed\)$/m.exec((s.status ?? []).join('\n'));
  const timer = kv(s['rollback-timer']);
  return {
    installed,
    enabled: status === 'Status: active',
    ipv6: conf.IPV6 ? conf.IPV6 === 'yes' : null,
    defaults: d ? { incoming: d[1], outgoing: d[2], routed: d[3] } : null,
    sshd_ports: (s['sshd-port'] ?? []).filter((l) => l.trim()).map(Number).filter((n) => Number.isInteger(n) && n > 0),
    rollback_armed: !!timer.NextElapseUSecMonotonic && timer.NextElapseUSecMonotonic !== 'infinity',
    rules: (s.added ?? []).filter((l) => l.startsWith('ufw ')).map(parseRule),
    docker: parseDocker(s),
  };
}
