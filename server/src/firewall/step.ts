// Шаг плана firewall.apply одного сервера: что добавить, что удалить, опасность, проверка значений до шаблона.
import { isIP } from 'node:net';
import type { ObservedRule, PortOrRange } from '../hooks/runner.ts';
import type { Step } from '../plan/plan.ts';
import { EXTERNAL_INGRESS, type Topology } from '../topology/types.ts';
import { sshPort, sshSources } from '../topology/validate.ts';
import { coversAddr } from './check.ts';
import { closeList, dockerPlan } from './docker.ts';
import { canonAddr, diffRules, ORBIT_PREFIX, ruleKey, ruleSource, v6Off, v6OffWarning, type RuleLine } from './desired.ts';
import type { FirewallInfo } from './observe.ts';

export interface FirewallAddLine { port: PortOrRange; proto: 'tcp' | 'udp'; from: string | null; comment: string }

const portText = (p: PortOrRange) => (typeof p === 'number' ? String(p) : `${p[0]}:${p[1]}`);
const validPort = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535;
const validFrom = (f: string) => {
  const [a, mask, ...rest] = f.split('/');
  return !rest.length && isIP(a) !== 0 && (mask === undefined || (/^\d{1,3}$/.test(mask) && Number(mask) <= (isIP(a) === 4 ? 32 : 128)));
};

/** Значения идут в shell-скрипт: проверяются здесь, а не только экранируются шаблоном. Ответ: недопустимое значение или null. */
function invalid(add: FirewallAddLine[], remove: string[][], sshFrom: (string | null)[], port: number): string | null {
  for (const a of add) {
    if (!/^orbit:[a-z0-9.:-]+$/.test(a.comment)) return `метка ${a.comment}`;
    if (a.from !== null && !validFrom(a.from)) return `источник ${a.from}`;
    const ok = typeof a.port === 'number' ? validPort(a.port) : a.port.length === 2 && validPort(a.port[0]) && validPort(a.port[1]) && a.port[0] < a.port[1];
    if (!ok) return `порт ${portText(a.port)}`;
  }
  for (const argv of remove) if (!argv.length || argv.some((x) => typeof x !== 'string' || !x || /[\r\n\0]/.test(x))) return `правило для удаления ${JSON.stringify(argv)}`;
  for (const f of sshFrom) if (f !== null && !validFrom(f)) return `источник SSH ${f}`;
  return validPort(port) ? null : `порт SSH ${port}`;
}

/** Правило «от всех», которое открывает порт, доступный другому правилу Orbit только с части адресов (SSH, порт ноды). Порты приходят из панели. told: порты, о которых уже сказано. */
const range = (p: PortOrRange) => (typeof p === 'number' ? [p, p] : p);
const opensRestricted = (add: RuleLine[], desired: RuleLine[], told: Set<string>) => desired.flatMap((a) => (a.from !== null ? [] : desired
  .filter((d) => d.from !== null && !told.has(`${portText(d.port)}/${d.proto}`) && (add.includes(a) || add.includes(d)) && d.proto === a.proto && range(a.port)[0] <= range(d.port)[1] && range(d.port)[0] <= range(a.port)[1])
  .map((d) => ({ a, d, text: `${portText(a.port)}/${a.proto} (${a.tag}) открывает всем порт ${portText(d.port)}, доступный только с части адресов (${d.tag})` }))));

/** Правило UFW относится к соединению с адреса `from` (null: с любого адреса) на порт: для запрета это «закрывает целиком», а не часть адресов. */
function matches(r: Pick<ObservedRule, 'port' | 'proto' | 'from'>, port: number, proto: 'tcp' | 'udp', from: string | null): boolean {
  if ((r.proto !== 'any' && r.proto !== proto) || range(r.port)[0] > port || port > range(r.port)[1]) return false;
  if (r.from === null || from === null) return r.from === null;
  const [addr, len] = from.split('/');
  const own = r.from.split('/')[1];
  return coversAddr(r.from, addr) && (len === undefined || (own !== undefined && Number(own) <= Number(len)));
}

const RULE = /^ufw (allow|limit|deny|reject) /;
const DENY = /^ufw (deny|reject) /;

type PortProto = Pick<LostPath, 'port' | 'proto'>;

/** Путь каскада из прежних настроек, которого в новых нет: правило его порта на сервере выхода уходит. */
interface LostPath {
  port: number;
  proto: 'tcp' | 'udp';
  route: string;
  why: string;
  /** Закрытие порта важно: каскад убран, а не изменён, и сервер входа продолжает работать. */
  closing: boolean;
  /** Адрес входа по прежним и по новым настройкам. */
  was: string | null;
  now: string | null;
}

function lostPaths(t: Topology, applied: Topology | null, server: string): LostPath[] {
  const fields = [['bridge_port', 'порт'], ['outbound', 'протокол'], ['from', 'вход'], ['to', 'выход']] as const;
  return (applied?.links ?? []).filter((l) => l.to === server && !t.links.some((x) => fields.every(([k]) => x[k] === l[k]))).map((l) => {
    const next = t.links.find((x) => x.id === l.id);
    const changed = next ? fields.filter(([k]) => next[k] !== l[k]).map(([, name]) => name) : [];
    const was = applied!.servers.find((x) => x.id === l.from);
    const now = t.servers.find((x) => x.id === l.from);
    const route = `${l.from} → ${l.to}`;
    return {
      port: l.bridge_port,
      proto: l.outbound === 'hysteria2' ? 'udp' : 'tcp',
      route,
      why: next ? `у каскада ${route} ${changed.length > 1 ? 'сменились' : 'сменился'} ${changed.join(', ')}` : `каскад ${route} убран`,
      // принятая установка работает и после того, как сервер убран; сервисы, которые ставил Orbit, план остановит
      closing: !next && (!!now || !!was?.adopted?.length || !!was?.adopted_static?.length),
      was: canonAddr(was?.address ?? ''),
      now: canonAddr((now ?? was)?.address ?? ''),
    };
  });
}

/** Правила этим планом не проверить или не изменить, а прежний путь из применённых настроек уже уйдёт: предупредить можно только сейчас. */
const laterText = (p: LostPath, server: string) =>
  `${p.why[0].toUpperCase()}${p.why.slice(1)}: порт ${p.port} может ${p.closing ? 'закрыться или ' : ''}открыться всем\nПравила файрвола ${server} сейчас не проверить или не изменить. Порт может изменить один из следующих планов: посмотрите его шаг файрвола.`;

/** Порт закрыт для всех и откроется, а причину план не знает: каскада или сервера уже нет и в прежних настройках. from: кому порт открыт сейчас. */
function widenText(port: string, server: string, from: string[]): string {
  const head = `Порт ${port} на ${server} откроется всем: сейчас он `;
  if (!from.length) return `${head}закрыт`;
  const line = `${head}открыт только для ${from.join(', ')}`;
  return line.length <= 90 ? line : `${head}открыт не всем\nДоступ есть у ${from.join(', ')}`;
}

const lineText = (r: { port: PortOrRange; proto: string; from: string | null }, tag: string) => `${portText(r.port)}/${r.proto} от ${r.from ?? 'всех'} (${ORBIT_PREFIX}${tag})`;

/** Шаг файрвола сервера с manage или предупреждение, почему шага нет. Состояние не прочитано: шага нет, предупреждение (остальной план строится). applied: прежние настройки, по ним видно убранные каскады. */
export function firewallStep(t: Topology, server: string, f: FirewallInfo, keep: Set<string> = new Set(), applied: Topology | null = null): { step?: Step; warnings: string[]; refused?: string } {
  // один недоступный сервер не должен останавливать план остальных; правила сервера при этом не меняются
  const lost = lostPaths(t, applied, server);
  if (f.error || !f.state) return { warnings: [`файрвол сервера ${server} не прочитан, шаг пропущен: ${f.error ?? 'нет данных'}`, ...lost.map((p) => laterText(p, server))] };
  const s = f.state;
  // UFW с IPV6=no не фильтрует IPv6: такому входу порт не закроется
  for (const p of lost) if (v6Off(s, p.now)) p.closing = false;
  const later = lost.map((p) => laterText(p, server));
  // хук роли не ok, правила неполны: включать UFW или удалять по ним нельзя, а добавить известные безопасно (иначе порт новой ноды
  // закрыт для панели, и её health не проходит никогда)
  const partial = !!f.skip;
  if (partial && !(s.enabled && s.defaults?.incoming === 'deny')) return { warnings: [`шаг файрвола сервера ${server} пропущен: ${f.skip}`, ...later] };
  const warnings: string[] = partial ? [`файрвол сервера ${server}: ${f.skip}. Известны не все правила: план может только добавить их, ничего не удаляя; после применения постройте план ещё раз`] : [];
  // с FORWARD DROP от UFW контейнеры теряют выход в сеть
  // Docker дописывает суффикс (nftables+firewalld)
  if (s.docker?.backend?.startsWith('nftables')) return { warnings, refused: `Docker на сервере ${server} работает с бэкендом nftables: при включённом UFW контейнеры теряют выход в сеть. Уберите "firewall-backend": "nftables" из /etc/docker/daemon.json, перезагрузите сервер и постройте план заново, либо выключите управление файрволом этого сервера` };
  if (s.rollback_armed) return { warnings: [`на сервере ${server} взведён откат UFW; дождитесь его (до 2 мин) и постройте план заново`, ...later] };
  if (s.ipv6 === false) warnings.push(v6OffWarning(server));
  const diffed = diffRules(f.desired, s.rules, keep);
  const add = diffed.add.filter((r) => !v6Off(s, r.from));
  // правило без разобранной формы удаления автоматически не удаляется
  const deletable = <T extends { raw: string; delete_argv?: string[] | null }>(list: T[]) =>
    list.filter((r) => r.delete_argv?.length || (warnings.push(`правило "${r.raw}" на сервере ${server} не удалить автоматически`), false));
  const remove = partial ? [] : deletable(diffed.remove.filter((r) => !v6Off(s, r.from)));
  const wantForeign = new Set(t.firewall.per_server?.[server]?.delete_foreign ?? []);
  // отмеченные чужие правила, которых на сервере уже нет, игнорируются; совпавшее с нужным ufw лишь перепишет меткой Orbit, удаление закрыло бы порт
  const wanted = new Set(f.desired.map(ruleKey));
  const foreign = partial ? [] : deletable(s.rules.filter((r) => !r.comment?.startsWith(ORBIT_PREFIX) && wantForeign.has(r.raw) && !wanted.has(ruleKey(r))));
  const enabling = !s.installed || !s.enabled;
  // apply.sh ставит default deny incoming и allow outgoing: расхождение само по себе требует шага
  const incomingChange = !enabling && s.defaults?.incoming !== 'deny';
  const outgoingChange = !!s.defaults && s.defaults.outgoing !== 'allow';
  const defaultsChange = incomingChange || outgoingChange;
  const close = partial ? [] : closeList(t, server);
  const docker = partial ? { warnings: [], diff: [] } : dockerPlan(close, s, server);
  warnings.push(...docker.warnings);
  // порт Docker идёт мимо UFW: правило Orbit для панели, мониторинга или всех его не откроет
  for (const c of close) {
    if (!s.docker?.published.some((p) => p.port === c.port && p.proto === c.proto)) continue;
    const allowed = c.allow_from.map(ruleSource);
    const lost = f.desired.filter((r) => r.proto === c.proto && (typeof r.port === 'number' ? r.port === c.port : r.port[0] <= c.port && c.port <= r.port[1]))
      .filter((r) => r.from === null || !allowed.some((a) => a !== null && (a === r.from || coversAddr(a, r.from!))));
    if (lost.length) warnings.push(`порт Docker ${c.port}/${c.proto} на сервере ${server} закроется и для тех, кому он нужен по правилам Orbit: ${[...new Set(lost.map((r) => `${r.from ?? 'всем'} (${r.tag})`))].join(', ')}. Добавьте их адреса к этому порту на экране Файрвол или не закрывайте его`);
  }
  if (!enabling && !defaultsChange && !add.length && !remove.length && !foreign.length && !docker.change) return { warnings: partial ? [...warnings, ...later] : warnings };

  // кому открыт чужой ingress, Orbit не знает: действующие правила остаются, а их отсутствие видно до применения
  if (t.servers.find((x) => x.id === server)?.ingress === EXTERNAL_INGRESS) {
    const covers = (r: { port: PortOrRange; proto: string }, p: number) => r.proto !== 'udp' && (typeof r.port === 'number' ? r.port === p : r.port[0] <= p && p <= r.port[1]);
    const closed = [80, 443].filter((p) => ![...f.desired, ...s.rules.filter((r) => /^ufw (allow|limit) /.test(r.raw) && ![...foreign, ...remove].some((x) => x.raw === r.raw))].some((r) => covers(r, p)));
    if (closed.length) warnings.push(`на сервере ${server} внешний ingress, а правила UFW для ${closed.join(' и ')}/tcp не найдены (правила по имени приложения, например «Nginx Full», и списки портов не разбираются): если сайты или сертификаты используют эти порты, после применения они закроются. Добавьте правила на сервере сами`);
  }

  const addLines: FirewallAddLine[] = add.map((a) => ({ port: a.port, proto: a.proto, from: a.from, comment: ORBIT_PREFIX + a.tag }));
  const removeArgv = [...remove, ...foreign].map((r) => r.delete_argv!);
  const ssh_port = sshPort(t, server);
  // канон ufw: иначе confirm.sh (grep по `ufw show added`) не найдёт правило; тот же список, что в desired.ts
  const ssh_from = [...new Set(sshSources(t, server).map(ruleSource))].filter((a) => !v6Off(s, a));
  // ошибка одного сервера не останавливает план остальных
  const skip = (why: string) => ({ warnings: [...warnings, `шаг файрвола сервера ${server} пропущен: ${why}`, ...later] });
  if (!ssh_from.length) return skip('не заданы источники SSH, после включения UFW доступ пропадёт');
  if (!s.sshd_ports.includes(ssh_port)) {
    return skip(s.sshd_ports.length
      ? `порт SSH в Orbit ${ssh_port}, а sshd слушает ${s.sshd_ports.join(', ')}. UFW не изменён. Другой порт задаётся только импортом файла конфигурации`
      : `порт sshd на сервере не прочитан, а в Orbit указан ${ssh_port}. UFW не изменён`);
  }
  // в ufw действует первое совпавшее правило, а новые встают в конец: наше разрешение после чужого запрета не сработает.
  // Запрет с ключом нужного правила не помеха: ufw заменит его действие на месте
  const kept = s.rules.filter((r) => !remove.includes(r) && !foreign.includes(r));
  const denied = ssh_from.map((from) => kept.find((r) => RULE.test(r.raw) && matches(r, ssh_port, 'tcp', from)))
    .find((r) => r && DENY.test(r.raw) && !wanted.has(ruleKey(r)));
  if (denied) return skip(`правило "${denied.raw}" стоит раньше разрешения SSH и закроет порт ${ssh_port}. Удалите его на сервере или отметьте для удаления`);
  for (const r of s.rules) if (r.raw.startsWith('ufw limit ') && add.some((a) => ruleKey(a) === ruleKey(r))) warnings.push(`правило "${r.raw}" на сервере ${server} станет обычным разрешением: ограничение частоты подключений снимется`);
  const bad = invalid(addLines, removeArgv, ssh_from, ssh_port);
  if (bad) return skip(`недопустимое значение (${bad})`);

  const tagOf = (c: string | null) => c!.slice(ORBIT_PREFIX.length);
  const diff = [
    ...add.map((a: RuleLine) => `+ ${lineText(a, a.tag)}`),
    ...remove.map((r) => `- ${r.raw}`),
    ...foreign.map((r) => `- ${r.raw} (чужое правило)`),
    ...docker.diff,
  ].join('\n');
  // что решает первое совпавшее правило; null: ни одно не подошло, действует политика
  const verdict = (rules: ObservedRule[], p: PortProto, from: string | null): boolean | null => {
    const r = rules.find((x) => RULE.test(x.raw) && matches(x, p.port, p.proto, from));
    return r ? !DENY.test(r.raw) : null;
  };
  const inactive = !s.installed || !s.enabled;
  const before = (p: PortProto, from: string | null) => inactive || (verdict(s.rules, p, from) ?? s.defaults?.incoming === 'allow');
  // запрет с ключом нужного правила ufw заменит на месте
  const replaced = kept.map((r) => (wanted.has(ruleKey(r)) ? { ...r, raw: r.raw.replace(DENY, 'ufw allow ') } : r));
  const after = (p: PortProto, from: string | null) => verdict(replaced, p, from) ?? add.some((r) => matches(r, p.port, p.proto, from));
  const exposed = lost.filter((p) => !before(p, null) && after(p, null));
  const pairs = opensRestricted(add, f.desired, new Set(exposed.map((p) => `${p.port}/${p.proto}`)));
  const opened = [...new Set(pairs.map((x) => x.text))];
  // правила Orbit «только для части адресов», чей порт откроется всем; ключ: порт, значение: кому он открыт сейчас
  const covers = (r: { port: PortOrRange; proto: string }, p: PortProto) => (r.proto === 'any' || r.proto === p.proto) && range(r.port)[0] <= p.port && p.port <= range(r.port)[1];
  const told = (p: PortProto) => exposed.some((x) => x.port === p.port && x.proto === p.proto) || pairs.some(({ a, d }) => covers(a, p) && covers(d, p));
  const widened = new Map<string, Set<string>>();
  for (const r of s.rules) {
    if (!r.comment?.startsWith(ORBIT_PREFIX) || r.from === null) continue;
    const [lo, hi] = range(r.port);
    // внутри диапазона итог меняется только на границах других правил
    const ports = [lo, ...[...s.rules, ...add].flatMap((x) => [range(x.port)[0], range(x.port)[1] + 1]).filter((n) => n > lo && n <= hi)];
    const opening = ports.flatMap((port) => (r.proto === 'any' ? ['tcp', 'udp'] as const : [r.proto]).map((proto) => ({ port, proto }))).filter((p) => !before(p, null) && after(p, null) && !told(p));
    if (!opening.length) continue;
    const from = widened.get(portText(r.port)) ?? new Set();
    widened.set(portText(r.port), from);
    for (const p of opening) for (const x of s.rules) if (x.from !== null && covers(x, p) && before(p, x.from)) from.add(x.from);
  }
  for (const o of opened) warnings.push(`файрвол сервера ${server}: правило ${o}`);
  for (const p of lost) {
    if (exposed.includes(p)) warnings.push(`Порт ${p.port} на ${server} откроется всем: ${p.why}`);
    else if (partial) warnings.push(laterText(p, server));
    else if (p.closing && before(p, p.was) && !after(p, p.now)) warnings.push(`Каскад ${p.route} может перестать работать: порт ${p.port} закроется`);
  }
  for (const [port, from] of widened) warnings.push(widenText(port, server, [...from]));
  const parts = [`+${add.length} правил`, `−${remove.length + foreign.length}`, ...(!s.installed ? ['установка UFW'] : []), ...(enabling ? ['включение UFW'] : []), ...(incomingChange ? ['default deny incoming'] : []), ...(outgoingChange ? ['default allow outgoing'] : []), ...(docker.change ? ['порты Docker'] : [])];
  return {
    step: {
      id: `${server}-firewall:firewall.apply`,
      server,
      stack: `${server}-firewall`,
      kind: 'firewall.apply',
      summary: `Файрвол ${server}: ${parts.join(', ')}`,
      diff,
      restarts: [],
      dangerous: !!docker.change || enabling || incomingChange || foreign.length > 0 || opened.length > 0 || exposed.length > 0 || widened.size > 0 || add.some((a) => a.tag === 'ssh') || remove.some((r) => tagOf(r.comment) === 'ssh'),
      data: { install: !s.installed, add: addLines, remove: removeArgv, ssh_port, ssh_from, ...(docker.change ? { docker: docker.change } : {}) },
    },
    warnings,
  };
}
