// Шаг плана firewall.apply одного сервера (ADR 0005): что добавить, что удалить, опасность, проверка значений до шаблона.
import { isIP } from 'node:net';
import type { PortOrRange } from '../hooks/runner.ts';
import { PlanError, type Step } from '../plan/plan.ts';
import type { Topology } from '../topology/types.ts';
import { sshPort, sshSources } from '../topology/validate.ts';
import { canonAddr, diffRules, ORBIT_PREFIX, type RuleLine } from './desired.ts';
import type { FirewallInfo } from './observe.ts';

export interface FirewallAddLine { port: PortOrRange; proto: 'tcp' | 'udp'; from: string | null; comment: string }

const portText = (p: PortOrRange) => (typeof p === 'number' ? String(p) : `${p[0]}:${p[1]}`);
const validPort = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535;
const validFrom = (f: string) => {
  const [a, mask, ...rest] = f.split('/');
  return !rest.length && isIP(a) !== 0 && (mask === undefined || (/^\d{1,3}$/.test(mask) && Number(mask) <= (isIP(a) === 4 ? 32 : 128)));
};

/** Значения идут в shell-скрипт: проверяются здесь, а не только экранируются шаблоном. */
function validate(server: string, add: FirewallAddLine[], remove: string[][], sshFrom: string[], port: number): void {
  const bad = (what: string) => { throw new PlanError(`файрвол сервера ${server}: недопустимое значение (${what})`); };
  for (const a of add) {
    if (!/^orbit:[a-z0-9.:-]+$/.test(a.comment)) bad(`метка ${a.comment}`);
    if (a.from !== null && !validFrom(a.from)) bad(`источник ${a.from}`);
    const ok = typeof a.port === 'number' ? validPort(a.port) : a.port.length === 2 && validPort(a.port[0]) && validPort(a.port[1]) && a.port[0] < a.port[1];
    if (!ok) bad(`порт ${portText(a.port)}`);
  }
  for (const argv of remove) if (!argv.length || argv.some((x) => typeof x !== 'string' || !x || /[\r\n\0]/.test(x))) bad(`правило для удаления ${JSON.stringify(argv)}`);
  for (const f of sshFrom) if (!validFrom(f)) bad(`источник SSH ${f}`);
  if (!validPort(port)) bad(`порт SSH ${port}`);
}

const lineText = (r: { port: PortOrRange; proto: string; from: string | null }, tag: string) => `${portText(r.port)}/${r.proto} от ${r.from ?? 'всех'} (${ORBIT_PREFIX}${tag})`;

/** Шаг файрвола сервера с manage или предупреждение, почему шага нет. Состояние не прочитано: шага нет, предупреждение (остальной план строится). */
export function firewallStep(t: Topology, server: string, f: FirewallInfo): { step?: Step; warnings: string[] } {
  // один недоступный сервер не должен останавливать план остальных; правила сервера при этом не меняются
  if (f.error || !f.state) return { warnings: [`файрвол сервера ${server} не прочитан, шаг пропущен: ${f.error ?? 'нет данных'}`] };
  if (f.skip) return { warnings: [`шаг файрвола сервера ${server} пропущен: ${f.skip}`] };
  const s = f.state;
  const warnings: string[] = [];
  if (s.rollback_armed) return { warnings: [`на сервере ${server} взведён откат UFW; дождитесь его (до 2 мин) и постройте план заново`] };

  if (s.docker?.backend === 'nftables') warnings.push(`Docker на сервере ${server} с бэкендом nftables: DOCKER-USER не действует, опубликованные порты подчиняются FORWARD UFW (ТЗ 11)`);
  if (s.ipv6 === false) warnings.push(`IPv6 в UFW выключен (IPV6=no) на сервере ${server}: v6 не фильтруется`);
  const diffed = diffRules(f.desired, s.rules);
  const { add } = diffed;
  // правило без разобранной формы удаления автоматически не удаляется
  const deletable = <T extends { raw: string; delete_argv?: string[] | null }>(list: T[]) =>
    list.filter((r) => r.delete_argv?.length || (warnings.push(`правило "${r.raw}" на сервере ${server} не удалить автоматически`), false));
  const remove = deletable(diffed.remove);
  const wantForeign = new Set(t.firewall.per_server?.[server]?.delete_foreign ?? []);
  // отмеченные чужие правила, которых на сервере уже нет, игнорируются
  const foreign = deletable(s.rules.filter((r) => !r.comment?.startsWith(ORBIT_PREFIX) && wantForeign.has(r.raw)));
  const enabling = !s.installed || !s.enabled;
  // apply.sh ставит default deny incoming и allow outgoing: расхождение само по себе требует шага
  const incomingChange = !enabling && s.defaults?.incoming !== 'deny';
  const outgoingChange = !!s.defaults && s.defaults.outgoing !== 'allow';
  const defaultsChange = incomingChange || outgoingChange;
  if (!enabling && !defaultsChange && !add.length && !remove.length && !foreign.length) return { warnings };

  const addLines: FirewallAddLine[] = add.map((a) => ({ port: a.port, proto: a.proto, from: a.from, comment: ORBIT_PREFIX + a.tag }));
  const removeArgv = [...remove, ...foreign].map((r) => r.delete_argv!);
  const ssh_port = sshPort(t, server);
  // канон ufw: иначе confirm.sh (grep по `ufw show added`) не найдёт правило; тот же список, что в desired.ts
  const ssh_from = [...new Set(sshSources(t, server).map((a) => canonAddr(a) ?? a))];
  if (!ssh_from.length) throw new PlanError(`файрвол сервера ${server}: не заданы источники SSH, после включения UFW доступ пропадёт`);
  if (s.sshd_port !== ssh_port) {
    throw new PlanError(`порт SSH сервера ${server} в топологии ${ssh_port}, а sshd ${s.sshd_port === null ? 'не прочитан (порт sshd не определён)' : `слушает ${s.sshd_port}`}; исправьте топологию`);
  }
  validate(server, addLines, removeArgv, ssh_from, ssh_port);

  const tagOf = (c: string | null) => c!.slice(ORBIT_PREFIX.length);
  const diff = [
    ...add.map((a: RuleLine) => `+ ${lineText(a, a.tag)}`),
    ...remove.map((r) => `- ${r.raw}`),
    ...foreign.map((r) => `- ${r.raw} (чужое правило)`),
  ].join('\n');
  const parts = [`+${add.length} правил`, `−${remove.length + foreign.length}`, ...(!s.installed ? ['установка UFW'] : []), ...(enabling ? ['включение UFW'] : []), ...(incomingChange ? ['default deny incoming'] : []), ...(outgoingChange ? ['default allow outgoing'] : [])];
  return {
    step: {
      id: `${server}-firewall:firewall.apply`,
      server,
      stack: `${server}-firewall`,
      kind: 'firewall.apply',
      summary: `Файрвол ${server}: ${parts.join(', ')}`,
      diff,
      restarts: [],
      dangerous: enabling || incomingChange || foreign.length > 0 || add.some((a) => a.tag === 'ssh') || remove.some((r) => tagOf(r.comment) === 'ssh'),
      data: { install: !s.installed, add: addLines, remove: removeArgv, ssh_port, ssh_from },
    },
    warnings,
  };
}
