import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseObserved, parseRule } from '../../../modules/firewall-ufw/hooks/lib/parse.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { singleServer, twoServers } from '../../test/topology-fixtures.ts';
import { runApply } from '../apply/apply.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import type { FirewallState } from '../hooks/runner.ts';
import { loadModules } from '../modules/registry.ts';
import { appliedAfter, buildPlan, type Step } from '../plan/plan.ts';
import { withoutServer } from '../removal.ts';
import type { Topology, TopologyLink } from '../topology/types.ts';
import { collectFirewall } from './observe.ts';
import { expectations, parseCheck, readChecks, runCheck } from './check.ts';
import { desiredRules, type RuleLine } from './desired.ts';
import { firewallProvider, hostCommand, providerScript } from './host.ts';
import type { FirewallInfo } from './observe.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { textProblems } from '../../test/message-check.ts';

const root = resolve(import.meta.dirname, '../../..');
const fixture = (n: string) => readFileSync(join(root, 'modules/firewall-ufw/test/fixtures', `${n}.txt`), 'utf8');
/** Реестр: фикстурные модули (хуки рядом, как у других тестов) и настоящий firewall-ufw. */
function registry() {
  const tmp = mkdtempSync(join(tmpdir(), 'orbit-fw-core-'));
  cpSync(resolve(root, 'server/test/fixtures/modules'), join(tmp, 'mods'), { recursive: true });
  cpSync(resolve(root, 'server/test/fixtures/hooks'), join(tmp, 'hooks'), { recursive: true });
  cpSync(resolve(root, 'modules/firewall-ufw'), join(tmp, 'mods/firewall-ufw'), { recursive: true });
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}'); // хуки .ts как ESM, как в корне репозитория
  return { dir: join(tmp, 'mods'), registry: loadModules(join(tmp, 'mods')) };
}

const ssh: RuleLine = { port: 22, proto: 'tcp', from: '198.51.100.7', tag: 'ssh' };
const state = (over: Partial<FirewallState> = {}): FirewallState => {
  const s = { ...parseObserved(fixture('debian-13-mixed-rules')), ...over };
  return s;
};
const info = (over: Partial<FirewallInfo> = {}): FirewallInfo => ({ state: state(), error: null, desired: [ssh], warnings: [], drift: [], skip: null, ...over });
const topo = (manage = true, extra: Record<string, unknown> = {}): Topology => {
  const t = singleServer();
  t.firewall.per_server = { main: { manage, ...extra } };
  return t;
};
const plan = (firewall: Record<string, FirewallInfo>, t = topo()) => buildPlan({ topology: t, applied: null, registry: registry().registry, komodo: { stacks: {}, variables: [] }, firewall });
const fwStep = (p: ReturnType<typeof plan>) => p.steps.find((s) => s.kind === 'firewall.apply');

describe('шаг firewall.apply в плане', () => {
  const enabled = state({ rules: state().rules.filter((r) => r.comment === 'orbit:ssh' && !r.v6).map((r) => ({ ...r, from: '198.51.100.7' })) });
  it('UFW не включён: шаг опасный, перед первым wire/health сервера', () => {
    const p = plan({ main: info({ state: parseObserved(fixture('ubuntu-24.04-inactive')) }) });
    const s = fwStep(p)!;
    expect(s).toMatchObject({ id: 'main-firewall:firewall.apply', dangerous: true, restarts: [] });
    expect(s.summary).toContain('включение UFW');
    expect(s.data).toMatchObject({ install: false, ssh_port: 22, ssh_from: ['198.51.100.7'], add: [{ port: 22, proto: 'tcp', from: '198.51.100.7', comment: 'orbit:ssh' }], remove: [] });
    expect(s.diff).toBe('+ 22/tcp от 198.51.100.7 (orbit:ssh)');
    const i = p.steps.indexOf(s);
    expect(p.steps.findIndex((x) => x.kind === 'hook' && ['wire', 'health'].includes(x.data?.hook as string))).toBeGreaterThan(i);
  });
  it('пустой diff: шага нет', () => {
    expect(fwStep(plan({ main: info({ state: enabled }) }))).toBeUndefined();
  });
  it('добавление не ssh на включённом UFW не опасно; удаление orbit-правила попадает в remove', () => {
    const s = fwStep(plan({ main: info({ state: enabled, desired: [ssh, { port: 1234, proto: 'udp', from: null, tag: 'remnawave.node' }] }) }))!;
    expect(s.dangerous).toBe(false);
    expect(s.summary).toBe('Файрвол main: +1 правил, −0');
    const r = fwStep(plan({ main: info({ state: enabled, desired: [] }) }))!;
    expect(r.dangerous).toBe(true); // удаляется правило ssh
    expect((r.data!.remove as string[][])[0].slice(0, 4)).toEqual(['delete', 'allow', 'from', '192.168.56.1']);
  });
  it('порт из панели открывает всем SSH или порт ноды: опасно, причина в предупреждении', () => {
    const node: RuleLine = { port: 2222, proto: 'tcp', from: '198.51.100.8', tag: 'remnawave.node' };
    const at = (port: RuleLine['port'], proto: RuleLine['proto'] = 'tcp') => plan({ main: info({ state: enabled, desired: [ssh, node, { port, proto, from: null, tag: 'remnawave.node' }] }) });
    for (const port of [22, 2222, [2000, 3000]] as RuleLine['port'][]) {
      const p = at(port);
      expect(fwStep(p)!.dangerous).toBe(true);
      expect(p.warnings!.join()).toContain('доступный только с части адресов');
    }
    for (const p of [at(443), at([20000, 50000]), at(22, 'udp')]) expect(fwStep(p)!.dangerous).toBe(false);
    // правило «от всех» уже стоит, новое узкое на тот же порт ничего не ограничит
    const wide = { ...enabled.rules.find((r) => r.comment === 'orbit:ssh')!, port: 2222, from: null, comment: 'orbit:remnawave.node' };
    const late = plan({ main: info({ state: { ...enabled, rules: [...enabled.rules, wide] }, desired: [ssh, node, { port: 2222, proto: 'tcp', from: null, tag: 'remnawave.node' }] }) });
    expect(fwStep(late)!.data!.add).toHaveLength(1);
    expect(fwStep(late)!.dangerous).toBe(true);
  });
  it('чужое правило: удаляется только отмеченное и существующее, опасно', () => {
    const raw = "ufw allow 8099/tcp";
    const present = state().rules.find((r) => r.port === 8099)!;
    const t = topo(true, { delete_foreign: [present.raw, 'ufw allow 1/tcp'] });
    const s = fwStep(plan({ main: info({ state: { ...enabled, rules: [...enabled.rules, present] } }) }, t))!;
    expect(s.data!.remove).toEqual([present.delete_argv]);
    expect(s.dangerous).toBe(true);
    expect(present.raw).toBe(raw);
  });
  it('правило без delete_argv не удаляется, в плане замечание', () => {
    const p = plan({ main: info({ state: { ...enabled, rules: enabled.rules.map((r) => ({ ...r, delete_argv: null })) }, desired: [] }) });
    expect(fwStep(p)).toBeUndefined();
    expect(p.warnings![0]).toContain('не удалить автоматически');
  });
  it('rollback_armed: шага нет; skip при выключенном UFW: шага нет, замечание в плане', () => {
    const a = plan({ main: info({ state: state({ rollback_armed: true }) }) });
    expect(fwStep(a)).toBeUndefined();
    expect(a.warnings![0]).toContain('на сервере main взведён откат UFW');
    const b = plan({ main: info({ skip: 'хук упал', state: parseObserved(fixture('ubuntu-24.04-inactive')) }) });
    expect(fwStep(b)).toBeUndefined();
    expect(b.warnings).toEqual(['шаг файрвола сервера main пропущен: хук упал']);
  });
  // новая нода на сервере с включённым UFW: в панели её ещё нет, а порт управления нужен до health
  it('skip при включённом UFW: шаг только добавляет известные правила, удаления отложены', () => {
    const node: RuleLine = { port: 2222, proto: 'tcp', from: '10.10.0.11', tag: 'remnawave.node' };
    const own = { ...enabled.rules[0], port: 8443, raw: 'ufw allow 8443/tcp', comment: 'orbit:remnawave.node', delete_argv: ['allow', '8443/tcp'] };
    const foreign = { ...own, port: 9000, raw: 'ufw allow 9000/tcp', comment: null, delete_argv: ['allow', '9000/tcp'] };
    const st = { ...enabled, rules: [...enabled.rules, own, foreign] };
    const t = topo(true, { delete_foreign: [foreign.raw] });
    expect(fwStep(plan({ main: info({ state: st, desired: [ssh, node] }) }, t))!.data!.remove).toHaveLength(2);
    const p = plan({ main: info({ state: st, desired: [ssh, node], skip: 'хук упал' }) }, t);
    expect(fwStep(p)).toMatchObject({ dangerous: false, data: { add: [{ port: 2222, comment: 'orbit:remnawave.node' }], remove: [] } });
    expect(p.warnings!.join()).toMatch(/хук упал.*только добавить/);
    expect(fwStep(plan({ main: info({ state: st, desired: [ssh], skip: 'хук упал' }) }, t))).toBeUndefined();
  });
  it('ошибка чтения: шага нет, предупреждение, план строится; недопустимая метка: шага нет', () => {
    const p = plan({ main: info({ state: null, error: 'нет связи' }) });
    expect(fwStep(p)).toBeUndefined();
    expect(p.warnings).toContain('файрвол сервера main не прочитан, шаг пропущен: нет связи');
    const bad = plan({ main: info({ desired: [{ ...ssh, tag: "x'; reboot" }] }) });
    expect(fwStep(bad)).toBeUndefined();
    expect(bad.warnings!.join()).toMatch(/недопустимое значение/);
  });
  it('ssh_from в каноне ufw: /32 снимается, полный IPv6 сжимается, адреса без дублей', () => {
    const t = topo();
    t.firewall.admin_allow_from = ['203.0.113.7/32', '10.0.0.5/24', '2001:0db8:0000:0000:0000:0000:0000:0001', '203.0.113.7'];
    const s = fwStep(plan({ main: info({ state: parseObserved(fixture('ubuntu-24.04-inactive')) }) }, t))!;
    expect(s.data!.ssh_from).toEqual(['203.0.113.7', '10.0.0.0/24', '2001:db8::1']);
  });
  it('порт sshd не совпал или не прочитан, пустой ssh_from: предупреждение без шага, остальной план строится', () => {
    const inactive = parseObserved(fixture('ubuntu-24.04-inactive'));
    const why = (p: ReturnType<typeof plan>) => { expect(fwStep(p)).toBeUndefined(); expect(p.steps.length).toBeGreaterThan(0); return p.warnings!.join(); };
    expect(why(plan({ main: info({ state: { ...inactive, sshd_ports: [2222] } }) }))).toMatch(/в Orbit 22, а sshd слушает 2222\. UFW не изменён\. Другой порт задаётся только импортом файла конфигурации/);
    expect(why(plan({ main: info({ state: { ...inactive, sshd_ports: [] } }) }))).toMatch(/не прочитан/);
    expect(why(plan({ main: info({ state: inactive, desired: [{ ...ssh, from: 'x;y' }] }) }))).toMatch(/недопустимое значение \(источник x;y\)/);
    expect(fwStep(plan({ main: info({ state: { ...inactive, sshd_ports: [2222, 22] } }) }))).toBeDefined();
    const t = topo();
    t.firewall.admin_allow_from = [];
    expect(why(plan({ main: info({ state: inactive }) }, t))).toMatch(/не заданы источники SSH/);
  });
  it('чужой запрет раньше разрешения SSH: шага нет, правило названо', () => {
    const p = (raws: string[], over: Partial<FirewallInfo> = {}, t = topo()) => plan({ main: info({ state: { ...enabled, rules: raws.map(parseRule) }, ...over }) }, t);
    for (const raw of ['ufw deny 22/tcp', 'ufw reject 22', 'ufw deny 20:30/tcp', 'ufw deny from 198.51.100.0/24 to any port 22 proto tcp']) {
      expect(fwStep(p([raw])), raw).toBeUndefined();
      expect(p([raw]).warnings!.join(), raw).toContain(raw);
    }
    // запрет не мешает: другой адрес или порт, стоит после разрешения, удаляется этим же шагом
    const own = "ufw allow from 198.51.100.7 to any port 22 proto tcp comment 'orbit:ssh'";
    const web: RuleLine = { port: 443, proto: 'tcp', from: null, tag: 'ingress' };
    for (const raws of [['ufw deny from 192.0.2.9 to any port 22 proto tcp'], ['ufw deny 22/udp'], ['ufw deny 23/tcp'], [own, 'ufw deny 22/tcp']]) expect(fwStep(p(raws, { desired: [ssh, web] })), raws.join()).toBeDefined();
    expect(fwStep(p(['ufw deny 22/tcp'], {}, topo(true, { delete_foreign: ['ufw deny 22/tcp'] })))).toBeDefined();
    // тот же ключ: ufw заменит действие на месте
    const any = topo();
    any.firewall.admin_allow_from = ['0.0.0.0/0'];
    expect(fwStep(p(['ufw deny 22/tcp'], { desired: [{ ...ssh, from: null }] }, any))).toBeDefined();
  });
  it('ufw limit, который станет allow, назван в предупреждении', () => {
    const p = plan({ main: info({ state: { ...enabled, rules: [parseRule('ufw limit from 198.51.100.7 to any port 22 proto tcp')] } }) });
    expect(fwStep(p)).toBeDefined();
    expect(p.warnings!.join()).toMatch(/ufw limit from 198\.51\.100\.7.*ограничение частоты/);
  });
  it('источник 0.0.0.0/0: правило для всех, confirm ждёт форму без from', () => {
    const t = topo();
    t.firewall.admin_allow_from = ['0.0.0.0/0'];
    const { registry: reg } = registry();
    const desired = desiredRules(t, reg).main.rules;
    expect(desired[0]).toMatchObject({ port: 22, from: null, tag: 'ssh' });
    const s = fwStep(plan({ main: info({ state: parseObserved(fixture('ubuntu-24.04-inactive')), desired }) }, t))!;
    expect(s.data!.ssh_from).toEqual([null]);
    expect(providerScript(reg, firewallProvider(reg)!, 'confirm.sh.hbs', { apply_id: 'x', ssh_port: 22, ssh_from: [null] })).toContain(`"ufw allow 22/tcp comment 'orbit:ssh'"`);
  });
  it('чужое правило с ключом нужного не удаляется; IPV6=no: правила IPv6 пропущены', () => {
    const raw = 'ufw allow 443/tcp';
    const t = topo(true, { delete_foreign: [raw] });
    const foreign = parseRule(raw);
    const want: RuleLine = { port: 443, proto: 'tcp', from: null, tag: 'ingress' };
    const s = fwStep(plan({ main: info({ state: { ...enabled, rules: [...enabled.rules, foreign], ipv6: false }, desired: [ssh, want, { ...ssh, from: '2001:db8::1' }] }) }, t))!;
    expect(s.data!.remove).toEqual([]);
    expect((s.data!.add as { comment: string }[]).map((a) => a.comment)).toEqual(['orbit:ingress']);
  });
  it('внешний ingress: действующие правила 80 и 443 сохраняются, об отсутствующих предупреждение', () => {
    const t = topo();
    t.servers.find((x) => x.id === 'main')!.ingress = 'external';
    const run = (rules: string[], topology = t) => plan({ main: info({ state: { ...enabled, enabled: false, rules: rules.map((r) => parseRule(r)) } }) }, topology);
    expect(run(['ufw allow 443/tcp']).warnings!.join()).toContain('правила UFW для 80/tcp не найдены');
    const both = run(['ufw allow 80/tcp', 'ufw allow from 192.0.2.7 to any port 443 proto tcp']);
    expect(both.warnings?.join() ?? '').not.toContain('внешний ingress');
    expect(fwStep(both)!.data!.remove).toEqual([]);
    expect(run(['ufw allow 80/tcp', 'ufw deny 443/tcp']).warnings!.join()).toContain('443/tcp не найдены');
    expect(run([], topo()).warnings?.join() ?? '').not.toContain('внешний ingress');
  });
  it('UFW включён, но incoming не deny: шаг есть, опасный; IPv6 выключен: предупреждение', () => {
    const enabledAllow = { ...state(), rules: [], enabled: true, defaults: { incoming: 'allow', outgoing: 'allow', routed: 'deny' }, ipv6: false };
    const p = plan({ main: info({ state: enabledAllow, desired: [] }) });
    expect(fwStep(p)).toMatchObject({ dangerous: true, summary: expect.stringContaining('default deny incoming') });
    expect(p.warnings).toContain('IPv6 в UFW выключен (IPV6=no) на сервере main: v6 не фильтруется, правила с источником IPv6 пропущены');
  });
  it('исходящие не allow: шаг не опасный, в сводке; nftables: план отклонён', () => {
    const st = { ...state(), rules: [], enabled: true, defaults: { incoming: 'deny', outgoing: 'deny', routed: 'deny' }, docker: { backend: 'iptables', ip_forward: true, published: [] } };
    const p = plan({ main: info({ state: st, desired: [] }) });
    expect(fwStep(p)).toMatchObject({ dangerous: false, summary: expect.stringContaining('default allow outgoing') });
    expect(() => plan({ main: info({ state: { ...st, docker: { ...st.docker, backend: 'nftables' } }, desired: [] }) })).toThrow('бэкендом nftables');
  });
  it('хеш учитывает data шага', () => {
    const a = plan({ main: info({ desired: [{ ...ssh, from: '198.51.100.8' }] }) }).hash;
    expect(a).not.toBe(plan({ main: info() }).hash);
  });
});

describe('предупреждения плана: порт прежнего каскада', () => {
  const ENTRY = '203.0.113.21';
  const link = (over: Partial<TopologyLink> = {}): TopologyLink => ({ id: 'ru-de', kind: 'cascade', from: 'node-ru', to: 'node-de', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '203.0.113.22', ...over });
  const withLinks = (...links: TopologyLink[]): Topology => {
    const t = singleServer();
    t.servers.push({ id: 'node-ru', address: ENTRY, roles: ['test-node'] }, { id: 'node-fi', address: '203.0.113.23', roles: ['test-node'] }, { id: 'node-de', address: '203.0.113.22', roles: ['test-node'] });
    t.modules['test-node'] = {};
    t.firewall.per_server = { 'node-de': { manage: true } };
    t.links = links;
    return t;
  };
  const rule = (from: string | null, over: Partial<RuleLine> = {}): RuleLine => ({ port: 10443, proto: 'tcp', from, tag: 'test-node.test-node', ...over });
  const raw = (r: RuleLine) => (r.from ? `ufw allow from ${r.from} to any port ${[r.port].flat().join(':')} proto ${r.proto}` : `ufw allow ${[r.port].flat().join(':')}/${r.proto}`) + ` comment 'orbit:${r.tag}'`;
  /** На сервере стоят правила have (и чужие foreign), после плана нужны want. */
  const node = (have: RuleLine[], want: RuleLine[], foreign: string[] = [], over: Partial<FirewallInfo> = {}) =>
    info({ state: state({ rules: [...[ssh, ...have].map(raw), ...foreign].map(parseRule) }), desired: [ssh, ...want], ...over });
  const planOf = (applied: Topology | null, next: Topology, fw?: FirewallInfo) =>
    buildPlan({ topology: next, applied, registry: registry().registry, komodo: { stacks: {}, variables: [] }, firewall: fw ? { 'node-de': fw } : {} });
  const closing = (...a: Parameters<typeof planOf>) => (planOf(...a).warnings ?? []).filter((w) => /каскад/i.test(w));
  const OPENS = 'Порт 10443 на node-de откроется всем: каскад node-ru → node-de убран';
  const LATER = 'Каскад node-ru → node-de убран: порт 10443 может закрыться или открыться всем\nПравила файрвола node-de сейчас не проверить или не изменить. Порт может изменить один из следующих планов: посмотрите его шаг файрвола.';
  const gone = [withLinks(link()), withLinks()] as const;
  const without = (id: string, t = withLinks()): Topology => ({ ...t, servers: t.servers.filter((s) => s.id !== id) });
  const TEXT = 'Каскад node-ru → node-de может перестать работать: порт 10443 закроется';

  it('каскад убран, его правило уходит: предупреждение; повтор после применения пуст', () => {
    const fw = node([rule(ENTRY)], []);
    expect(closing(withLinks(link()), withLinks(), fw)).toEqual([TEXT]);
    expect(textProblems([{ message: TEXT }], [registry().registry])).toEqual([]);
    const again = planOf(withLinks(), withLinks(), node([], []));
    expect(again.steps.filter((s) => s.kind === 'firewall.apply' || s.kind === 'topology.save')).toEqual([]);
    expect(again.warnings ?? []).toEqual([]);
  });
  it('Hysteria 2 смотрит на udp', () => {
    const hy = link({ outbound: 'hysteria2' });
    expect(closing(withLinks(hy), withLinks(), node([rule(ENTRY, { proto: 'udp' })], [rule(null)]))).toEqual([TEXT]);
    expect(closing(withLinks(hy), withLinks(), node([rule(ENTRY, { proto: 'udp' })], [rule(null, { proto: 'udp' })]))).toEqual([OPENS]);
    // запрет только для tcp каскад на udp не закрывал
    expect(closing(withLinks(hy), withLinks(), node([], [], ['ufw deny 10443/tcp', `ufw allow from ${ENTRY} to any port 10443 proto udp`]))).toEqual([]);
    expect(closing(withLinks(hy), withLinks(), info({ state: state({ rules: ['ufw deny 10443/tcp', raw(ssh), raw(rule(ENTRY, { proto: 'udp' }))].map(parseRule) }), desired: [ssh] }))).toEqual([TEXT]);
  });
  it('управление включают этим же планом: UFW закроет порт и без прежнего правила', () => {
    expect(closing(withLinks(link()), withLinks(), info({ state: parseObserved(fixture('ubuntu-24.04-inactive')) }))).toEqual([TEXT]);
  });
  it('на тот же порт встал другой каскад: убранный доступ теряет', () => {
    expect(closing(withLinks(link()), withLinks(link({ id: 'fi-de', from: 'node-fi' })), node([rule(ENTRY)], [rule('203.0.113.23')]))).toEqual([TEXT]);
  });
  it('порт остаётся открытым входу: предупреждения нет', () => {
    expect(closing(...gone)).toEqual([]); // файрвол не под управлением
    expect(closing(withLinks(link()), withLinks(link({ id: 'other' })), node([rule(ENTRY)], [rule(ENTRY)]))).toEqual([]); // тот же путь у другого каскада
    expect(closing(...gone, node([rule(ENTRY)], [], ['ufw allow from 203.0.113.0/24 to any port 10443 proto tcp']))).toEqual([]); // чужое правило
  });
  it('порт и так был закрыт, каскад изменён, сервер убран целиком: о закрытии не предупреждаем', () => {
    expect(closing(...gone, node([], [rule(null, { port: 443 })]))).toEqual([]);
    expect(closing(withLinks(link()), withLinks(link({ bridge_port: 10444 })), node([rule(ENTRY)], [rule(ENTRY, { port: 10444 })]))).toEqual([]);
    expect(closing(withLinks(link()), without('node-ru'), node([rule(ENTRY)], []))).toEqual([]);
  });
  it('сервер входа убран, но на нём принятая установка: она работает дальше, предупреждаем', () => {
    const applied = withLinks(link());
    applied.servers.find((s) => s.id === 'node-ru')!.adopted_static = [{ role: 'test-node' }] as never;
    expect(closing(applied, without('node-ru'), node([rule(ENTRY)], []))).toEqual([TEXT]);
  });

  describe('правила не прочитаны или не меняются: предупреждает план, в котором каскад уходит', () => {
    const inactive = parseObserved(fixture('ubuntu-24.04-inactive'));
    it.each<[string, FirewallInfo]>([
      ['ошибка чтения', info({ state: null, error: 'нет связи' })],
      ['хук роли упал, UFW включён', node([rule(ENTRY)], [], [], { skip: 'хук упал' })],
      ['хук роли упал, есть что добавить', node([rule(ENTRY)], [rule(null, { port: 443 })], [], { skip: 'хук упал' })],
      ['хук роли упал, UFW выключен', info({ state: inactive, skip: 'хук упал' })],
      ['взведён откат', info({ state: state({ rollback_armed: true }) })],
      ['sshd слушает другой порт', (() => { const i = node([rule(ENTRY)], []); return { ...i, state: { ...i.state!, sshd_ports: [2022] } }; })()],
    ])('%s', (_n, fw) => {
      expect(closing(...gone, fw)).toEqual([LATER]);
      expect(closing(withLinks(link()), withLinks(link()), fw)).toEqual([]);
      expect(closing(withLinks(link()), withLinks(link({ id: 'other' })), fw)).toEqual([]);
    });
    it('правка каскада и убранный сервер входа: только об открытии; тексты по правилам', () => {
      const fw = info({ state: null, error: 'нет связи' });
      const edited = closing(withLinks(link()), withLinks(link({ bridge_port: 10444 })), fw);
      expect(edited).toEqual([expect.stringMatching(/^У каскада node-ru → node-de сменился порт: порт 10443 может открыться всем\n/)]);
      expect(closing(withLinks(link()), without('node-ru'), fw)).toEqual([expect.stringMatching(/^Каскад node-ru → node-de убран: порт 10443 может открыться всем\n/)]);
      expect(textProblems([...edited, LATER, OPENS].map((message) => ({ message })), [registry().registry])).toEqual([]);
    });
  });

  describe('порядок правил и запреты', () => {
    const allowEntry = raw(rule(ENTRY));
    const at = (rules: string[], want: RuleLine[]) => info({ state: state({ rules: [raw(ssh), ...rules].map(parseRule) }), desired: [ssh, ...want] });
    it('чужой запрет стоит раньше нового правила «от всех»: порт закроется', () => {
      expect(closing(...gone, at([allowEntry, 'ufw deny 10443'], [rule(null)]))).toEqual([TEXT]);
      expect(closing(...gone, at([allowEntry, `ufw reject from ${ENTRY} to any port 10443 proto tcp`], []))).toEqual([TEXT]);
    });
    it('запрет стоял выше правила входа: порт и так был закрыт', () => {
      expect(closing(...gone, at(['ufw deny 10443', allowEntry], []))).toEqual([]);
    });
    it('запрет с ключом нужного правила ufw заменит на месте', () => {
      expect(closing(...gone, at([allowEntry, 'ufw deny 10443/tcp'], [rule(null)]))).toEqual([OPENS]);
    });
  });

  describe('порт откроется всем', () => {
    const open = (next: Topology, fw = node([rule(ENTRY)], [rule(null)])) => planOf(withLinks(link()), next, fw);
    const about = (p: ReturnType<typeof open>) => (p.warnings ?? []).filter((w) => w.includes('10443'));
    it.each<[string, Topology, string]>([
      ['убран', withLinks(), OPENS],
      ['сменился порт', withLinks(link({ bridge_port: 10444 })), 'Порт 10443 на node-de откроется всем: у каскада node-ru → node-de сменился порт'],
      ['сменился протокол', withLinks(link({ outbound: 'hysteria2' })), 'Порт 10443 на node-de откроется всем: у каскада node-ru → node-de сменился протокол'],
      ['сменился вход', withLinks(link({ from: 'node-fi' })), 'Порт 10443 на node-de откроется всем: у каскада node-ru → node-de сменился вход'],
      ['сменился выход', withLinks(link({ to: 'node-fi' })), 'Порт 10443 на node-de откроется всем: у каскада node-ru → node-de сменился выход'],
      ['убран сервер входа', without('node-ru'), OPENS],
    ])('%s: предупреждение и опасный шаг', (_n, next, text) => {
      const p = open(next);
      expect(about(p)).toEqual([text]);
      expect(fwStep(p)!.dangerous).toBe(true);
    });
    it('диапазон «от всех»', () => {
      expect(about(open(withLinks(), node([rule(ENTRY)], [rule(null, { port: [10000, 11000] })])))).toEqual([OPENS]);
    });
    it('с узким правилом нового каскада на том же порту сообщение одно', () => {
      const p = open(withLinks(link({ id: 'fi-de', from: 'node-fi' })), node([rule(ENTRY)], [rule('203.0.113.23'), rule(null)]));
      expect(about(p)).toEqual([OPENS]);
    });
    it('хук упал, но известное правило открывает порт: сообщение одно', () => {
      const p = open(withLinks(), node([rule(ENTRY)], [rule(null)], [], { skip: 'хук упал' }));
      expect(about(p)).toEqual([OPENS]);
      expect(fwStep(p)!.dangerous).toBe(true);
    });
    it('порт был открыт всем и раньше: предупреждения нет', () => {
      expect(about(open(withLinks(), node([rule(ENTRY), rule(null, { port: [10000, 11000] })], [rule(null)])))).toEqual([]);
      const off = node([], [rule(null)]);
      expect(about(open(withLinks(), { ...off, state: { ...off.state!, enabled: false } }))).toEqual([]);
      expect(about(open(withLinks(), { ...off, state: { ...off.state!, defaults: { ...off.state!.defaults!, incoming: 'allow' } } }))).toEqual([]);
    });
  });

  describe('порт был только для части адресов и откроется всем, а каскада в применённых настройках уже нет', () => {
    const NOW = `Порт 10443 на node-de откроется всем: сейчас он открыт только для ${ENTRY}`;
    const forgotten = withoutServer(withLinks(link()), registry().registry, 'node-ru').next;
    const quiet = (p: ReturnType<typeof planOf>) => {
      expect(p.warnings ?? []).toEqual([]);
      expect(fwStep(p)?.dangerous ?? false).toBe(false);
    };
    const warned = (p: ReturnType<typeof planOf>, ...texts: string[]) => {
      expect((p.warnings ?? []).filter((w) => w.includes('откроется всем') || w.includes('открывает всем'))).toEqual(texts);
      expect(fwStep(p)!.dangerous).toBe(true);
      expect(textProblems(texts.map((message) => ({ message })), [registry().registry])).toEqual([]);
    };
    it('сервер входа забыт, правила известны полностью или нет', () => {
      warned(planOf(forgotten, forgotten, node([rule(ENTRY)], [rule(null)])), NOW);
      warned(planOf(forgotten, forgotten, node([rule(ENTRY)], [rule(null)], [], { skip: 'хук упал' })), NOW);
      warned(planOf(null, withLinks(), node([rule(ENTRY)], [rule(null)])), NOW);
    });
    it('файрвол прочитан, но сервер выхода недоступен: предупреждает и следующий план', () => {
      const [applied, next, fw] = [withLinks(link()), withLinks(), node([rule(ENTRY)], [rule(null)])];
      const input = { topology: next, registry: registry().registry, komodo: { stacks: {}, variables: [] }, firewall: { 'node-de': fw } };
      const first = buildPlan({ ...input, applied, unreachable: { 'node-de': 'NotOk' } });
      expect(fwStep(first)).toBeUndefined();
      const after = appliedAfter(next, applied, first.skipped_servers ?? [], input.registry);
      expect(after.links).toEqual([]);
      warned(buildPlan({ ...input, applied: after }), NOW);
    });
    it('порт уже открыт всем, UFW выключен или правило лишь уходит: тихо', () => {
      quiet(planOf(forgotten, forgotten, node([rule(ENTRY), rule(null, { port: [10000, 11000] })], [rule(null)])));
      quiet(planOf(forgotten, forgotten, node([rule(ENTRY)], [])));
      quiet(planOf(forgotten, forgotten, node([rule(ENTRY)], [rule('203.0.113.23')])));
      quiet(planOf(forgotten, forgotten, node([rule(ENTRY)], [rule(null, { proto: 'udp' })])));
      const off = node([rule(ENTRY)], [rule(null)]);
      expect((planOf(forgotten, forgotten, { ...off, state: { ...off.state!, enabled: false } }).warnings ?? []).join()).not.toContain('откроется всем');
    });
    it('несколько источников одного порта: одно сообщение, длинное с адресами во второй строке', () => {
      warned(planOf(forgotten, forgotten, node([rule(ENTRY), rule('203.0.113.23')], [rule(null)])),
        `Порт 10443 на node-de откроется всем: сейчас он открыт не всем\nДоступ есть у ${ENTRY}, 203.0.113.23`);
    });
    it('диапазон: открывается весь или один порт внутри', () => {
      const wide = `Порт 10000:11000 на node-de откроется всем: сейчас он открыт только для ${ENTRY}`;
      const had = [rule(ENTRY, { port: [10000, 11000] })];
      warned(planOf(forgotten, forgotten, node(had, [rule(null, { port: [10000, 11000] })])), wide);
      warned(planOf(forgotten, forgotten, node(had, [rule(null)])), wide);
    });
    it('чужой запрет стоял раньше: порт закрыт, а не открыт части адресов', () => {
      const fw = info({ state: state({ rules: [raw(ssh), 'ufw deny 10443/tcp', raw(rule(ENTRY))].map(parseRule) }), desired: [ssh, rule(null)] });
      warned(planOf(forgotten, forgotten, fw), 'Порт 10443 на node-de откроется всем: сейчас он закрыт');
    });
    it('о том же порте уже сказано: сообщение одно', () => {
      warned(planOf(withLinks(link()), withLinks(), node([rule(ENTRY)], [rule(null)])), OPENS);
      const p = planOf(forgotten, forgotten, node([rule(ENTRY)], [rule('203.0.113.23'), rule(null)]));
      expect((p.warnings ?? []).filter((w) => w.includes('10443'))).toEqual([expect.stringContaining('открывает всем порт 10443')]);
    });
  });

  it('адрес входа сменился тем же планом: правила сверяются с новым', () => {
    const next = withLinks();
    next.servers.find((s) => s.id === 'node-ru')!.address = '198.51.100.50';
    const foreign = 'ufw allow from 198.51.100.0/24 to any port 10443 proto tcp';
    expect(closing(withLinks(link()), next, node([rule(ENTRY)], [], [foreign]))).toEqual([]);
  });
  it('политика reject: порт и раньше был закрыт; IPv6 при IPV6=no не фильтруется', () => {
    const off = node([], []);
    expect(closing(...gone, { ...off, state: { ...off.state!, defaults: { ...off.state!.defaults!, incoming: 'reject' } } })).toEqual([]);
    const v6 = [withLinks(link()), withLinks()];
    for (const t of v6) t.servers.find((s) => s.id === 'node-ru')!.address = '2001:db8::21';
    const fw = node([], []);
    expect(closing(v6[0], v6[1], { ...fw, state: { ...fw.state!, ipv6: false, enabled: false } })).toEqual([]);
  });
});

describe('обёртка хоста', () => {
  it('nsenter только на контроллере', () => {
    expect(hostCommand('echo 1', true)).toContain('--entrypoint nsenter');
    expect(hostCommand('echo 1', true)).toContain(Buffer.from('echo 1').toString('base64'));
  });
  // значения секретов есть в тексте скрипта, а аргументы процессов видны всем пользователям сервера
  it.skipIf(spawnSync('bash', ['-c', '[ -r /proc/$$/cmdline ]']).status !== 0).each([false, true])('текст скрипта не виден в списке процессов, stdin его не съедает (контроллер: %s)', (controller) => {
    const script = 'TOKEN=orbit-secret-value\nread -r x\ntr "\\0" " " < /proc/$$/cmdline\ntr "\\0" " " < /proc/$PPID/cmdline\necho "конец"\nexit 7';
    const docker = 'docker() { if [ "$1" = inspect ]; then echo img; return; fi; while [ "$1" != -- ]; do shift; done; shift; "$@"; }\n';
    const r = spawnSync('bash', ['-s'], { input: `${docker}${hostCommand(script, controller)}\n`, encoding: 'utf8' });
    expect(r.stdout).toContain('bash');
    expect(r.stdout).toContain('конец');
    expect(r.stdout).not.toContain('orbit-secret-value');
    expect(r.status).toBe(7);
  });
});

/** Фейковый терминал: вид скрипта по содержимому base64. */
function terminal(k: ReturnType<typeof fakeKomodo>, answers: Partial<Record<'read' | 'apply' | 'confirm' | 'check', () => { lines: string[]; exitCode: number | null }>> = {}) {
  const log: { server: string; kind: string; command: string; terminal: string }[] = [];
  k.api.executeTerminal.mockImplementation((async (server: string, command: string, terminal: string) => {
    const script = Buffer.from(/echo (\S+) \|/.exec(command)![1], 'base64').toString();
    const kind = script.includes('### orbit:end') ? 'read' : script.includes('orbit-ufw-rollback.timer') && script.includes('default deny') ? 'apply' : script.includes('CONFIRMED') ? 'confirm' : 'check';
    log.push({ server, kind, command, terminal });
    const def = { read: { lines: fixture('ubuntu-24.04-inactive').split('\n'), exitCode: 0 }, apply: { lines: ['ok'], exitCode: 0 }, confirm: { lines: ['CONFIRMED'], exitCode: 0 }, check: { lines: [], exitCode: 0 } }[kind as 'read'];
    return answers[kind as 'read']?.() ?? def;
  }) as never);
  return log;
}

describe('применение firewall.apply', () => {
  const mainStep: Step = {
    id: 'main-firewall:firewall.apply', server: 'main', stack: 'main-firewall', kind: 'firewall.apply', summary: 'Файрвол main', restarts: [], dangerous: true,
    data: { install: false, add: [{ port: 22, proto: 'tcp', from: '198.51.100.7', comment: 'orbit:ssh' }], remove: [], ssh_port: 22, ssh_from: ['198.51.100.7'] },
  };
  let k: ReturnType<typeof fakeKomodo>;
  const run = async (answers: Parameters<typeof terminal>[1] = {}, t = topo(), step = mainStep) => {
    k = fakeKomodo();
    const log = terminal(k, answers);
    const events: unknown[] = [];
    const db = openDb(':memory:');
    const status = await runApply({ db, client: k.api as never, registry: registry().registry, topology: t, applied: null, plan: { steps: [step], hash: '' }, replan: async () => ({ steps: [step], hash: '' }), author: 'a', procedure: 1, emit: (e) => events.push(e), firewallConfirm: { waitMs: 30, intervalMs: 5 } });
    const error = (events.find((e) => (e as { type: string }).type === 'done') as { error?: string }).error;
    return { status, log, events, error, db };
  };
  it('успех: apply, подтверждение, событие хода, проверка записана', async () => {
    const r = await run();
    expect(r.error).toBeUndefined();
    expect(r.status).toBe('succeeded');
    expect(r.log.map((x) => x.kind).slice(0, 2)).toEqual(['apply', 'confirm']);
    expect(r.log[0].command).toContain('nsenter'); // main = контроллер
    expect(r.events).toContainEqual(expect.objectContaining({ state: 'start', message: 'UFW включён, подтверждаю связь…' }));
    expect(readChecks(r.db).main).toMatchObject({ status: 'not-checked', reason: 'ни на одном сервере нет мониторинга' });
  });
  it('начало действия правил для проверки снаружи пишется после применения с запасом 30 с', async () => {
    const before = Date.now();
    const r = await run();
    const at = Date.parse((r.db.prepare("SELECT started_at FROM firewall_apply WHERE server = 'main'").get() as { started_at: string }).started_at);
    expect(at).toBeGreaterThanOrEqual(before + 30_000);
    expect(at).toBeLessThan(Date.now() + 30_000 + 1);
  });
  it('apply код 3: ошибка шага, подтверждения нет', async () => {
    const r = await run({ apply: () => ({ lines: ['таймер не взведён'], exitCode: 3 }) });
    expect(r.status).toBe('failed');
    expect(r.error).toContain('правила не менялись (код 3): таймер не взведён');
    expect(r.log.map((x) => x.kind)).not.toContain('confirm');
  });
  it('терминалы: apply и confirm orbit-firewall, чтение и проверка отдельно; id применения один', async () => {
    const r = await run();
    const ids = r.log.slice(0, 2).map((x) => /^[0-9a-f-]{36}$/m.exec(Buffer.from(/echo (\S+) \|/.exec(x.command)![1], 'base64').toString().match(/'([0-9a-f-]{36})'/)![1])![0]);
    expect(ids[0]).toBe(ids[1]);
    expect(r.log.map((x) => [x.kind, x.terminal])).toEqual([['apply', 'orbit-firewall'], ['confirm', 'orbit-firewall'], ['read', 'orbit-firewall-read']]);
    const kk = fakeKomodo();
    const log = terminal(kk, { check: () => ({ lines: [], exitCode: 0 }) });
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    const db = openDb(':memory:');
    await runCheck({ db, client: kk.api as never, registry: registry().registry, topology: t }, { sub: info({ desired: [{ port: 443, proto: 'tcp', from: null, tag: 'i' }] }) });
    t.firewall.per_server = { sub: { manage: true } };
    await collectFirewall({ client: kk.api as never, registry: registry().registry, topology: t }, ['sub']).catch(() => {});
    expect(log.map((x) => [x.kind, x.terminal])).toEqual([['check', 'orbit-firewall-check'], ['read', 'orbit-firewall-read']]);
  });
  it('связь пропала посреди применения: исход неизвестен, сказано про таймер', async () => {
    const r = await run({ apply: () => { throw new TypeError('terminated'); } });
    expect(r.status).toBe('unknown');
    expect(r.error).toMatch(/сервер не ответил \(terminated\).*таймер отката/);
  });
  it('apply код 1: без метки правила не менялись (failed), с меткой исход неизвестен; код null: unknown', async () => {
    const a = await run({ apply: () => ({ lines: ['apt: нет сети'], exitCode: 1 }) });
    expect(a.status).toBe('failed');
    expect(a.error).toContain('правила не менялись (код 1): apt: нет сети');
    const b = await run({ apply: () => ({ lines: ['ORBIT-ROLLBACK-ARMED', 'ufw: ошибка'], exitCode: 1 }) });
    expect(b.status).toBe('unknown');
    expect(b.error).toContain('таймер отката вернёт');
    const c = await run({ apply: () => ({ lines: [], exitCode: null }) });
    expect(c.status).toBe('unknown');
    expect(c.error).toContain('если таймер отката успел взвестись');
    const d = await run({ apply: () => ({ lines: ['ORBIT-ROLLBACK-ARMED', 'ufw: ошибка', 'ORBIT-ROLLED-BACK'], exitCode: 1 }) });
    expect(d.status).toBe('failed');
    expect(d.error).toContain('прежние правила возвращены');
  });
  it('confirm код 3: связь не подтверждена, failed', async () => {
    const r = await run({ confirm: () => ({ lines: ['ufw не активен', 'NOT-CONFIRMED'], exitCode: 3 }) });
    expect(r.status).toBe('failed');
    expect(r.error).toContain('связь не подтверждена: ufw не активен NOT-CONFIRMED; таймер вернёт прежние правила в течение 2 минут');
  });
  it('терминал недоступен на подтверждении: unknown', async () => {
    const r = await run({ confirm: () => { throw new Error('Server is unreachable'); } });
    expect(r.status).toBe('unknown');
    expect(r.error).toContain('исход неизвестен: таймер отката вернёт прежние правила');
  });
  it('терминал вернулся на повторе подтверждения: успех', async () => {
    let n = 0;
    const r = await run({ confirm: () => { if (n++ < 2) throw new Error('unreachable'); return { lines: ['CONFIRMED'], exitCode: 0 }; } });
    expect(r.status).toBe('succeeded');
  });
  it('не контроллер: без nsenter', async () => {
    const t = twoServers();
    t.firewall.per_server = { sub: { manage: true } };
    const r = await run({}, t, { ...mainStep, server: 'sub' });
    expect(r.log[0]).toMatchObject({ server: 'sub', kind: 'apply' });
    expect(r.log[0].command).not.toContain('nsenter');
  });
});

describe('проверка снаружи', () => {
  it('ожидания: open для всех, closed для адресов, docker в обход, схлопывание', () => {
    const f = info({
      desired: [
        { port: 443, proto: 'tcp', from: null, tag: 'ingress' },
        { port: 443, proto: 'tcp', from: '10.0.0.1', tag: 'x' },
        { port: 2222, proto: 'tcp', from: '10.0.0.1', tag: 'node' },
        { port: 9100, proto: 'tcp', from: '10.0.0.9', tag: 'mon' },
        { port: [1000, 2000], proto: 'udp', from: null, tag: 'range' },
      ],
      state: state({ docker: { backend: 'iptables', ip_forward: true, published: [{ container: 'a', port: 8082, proto: 'tcp', host_ip: '0.0.0.0' }, { container: 'a', port: 443, proto: 'tcp', host_ip: '::' }, { container: 'b', port: 9000, proto: 'tcp', host_ip: '127.0.0.1' }] } }),
    });
    expect(expectations(f, '203.0.113.12', '10.0.0.9').map((x) => `${x.port}/${x.proto}:${x.expect}`)).toEqual(['443/tcp:open', '2222/tcp:closed', '8082/tcp:closed']);
    // порт Docker на одном адресе: снаружи проверяется, только если это адрес самого сервера
    const one = info({ desired: [], state: state({ docker: { backend: 'iptables', ip_forward: true, published: [{ container: 'db', port: 5432, proto: 'tcp', host_ip: '203.0.113.12' }, { container: 'db', port: 5433, proto: 'tcp', host_ip: '10.0.0.5' }] } }) });
    expect(expectations(one, '203.0.113.12', null).map((x) => x.port)).toEqual([5432]);
    // контейнер на частном адресе не отменяет службу, которую правило UFW открывает всем на том же порту
    const both = info({ desired: [{ port: 5433, proto: 'tcp', from: null, tag: 'x' }], close: [{ port: 5433, proto: 'tcp', allow_from: [] }], state: one.state });
    expect(expectations(both, '203.0.113.12', null).find((x) => x.port === 5433)?.expect).toBe('open');
    // чужой nginx в контейнере: вход сайтов открыт намеренно
    const own = info({ desired: [], state: state({ docker: { backend: 'iptables', ip_forward: true, published: [443, 8443].map((port) => ({ container: 'nginx', port, proto: 'tcp' as const, host_ip: '0.0.0.0' })) } }) });
    expect(expectations(own, '203.0.113.12', null).map((x) => x.port)).toEqual([8443]);
    // администратор открыл 443 одному адресу, а Docker открывает всем
    own.state!.rules = [{ port: 443, proto: 'tcp', from: '192.0.2.7', comment: null, v6: false, raw: 'ufw allow from 192.0.2.7 to any port 443 proto tcp', delete_argv: null }];
    expect(expectations(own, '203.0.113.12', null).map((x) => x.port)).toEqual([443, 8443]);
    own.state!.rules[0].raw = 'ufw deny from 192.0.2.7 to any port 443 proto tcp';
    expect(expectations(own, '203.0.113.12', null).map((x) => x.port)).toEqual([8443]);
  });
  it('адрес мониторинга в каноне и внутри CIDR источника: порт не проверяется как closed', () => {
    const f = info({ desired: [{ port: 9100, proto: 'tcp', from: '10.0.0.0/24', tag: 'mon' }, { port: 2222, proto: 'tcp', from: '10.1.0.0/24', tag: 'n' }] });
    expect(expectations(f, '203.0.113.12', '10.0.0.9/32').map((x) => `${x.port}:${x.expect}`)).toEqual(['2222:closed', '8082:closed']);
  });
  it('разбор строк: нет строки или чужой результат = unknown', () => {
    const t = [{ address: 'a', port: 1, proto: 'tcp' as const, expect: 'open' as const }, { address: 'a', port: 2, proto: 'tcp' as const, expect: 'closed' as const }, { address: 'a', port: 3, proto: 'udp' as const, expect: 'closed' as const }];
    expect(parseCheck(['a 1 tcp open', 'a 3 udp bogus', 'шум'], t).map((x) => x.result)).toEqual(['open', 'unknown', 'unknown']);
  });
  it('runCheck: выполняется на сервере мониторинга; сам мониторинг not-checked', async () => {
    const k = fakeKomodo();
    const log = terminal(k, { check: () => ({ lines: ['203.0.113.12 443 tcp open'], exitCode: 0 }) });
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    const db = openDb(':memory:');
    await runCheck({ db, client: k.api as never, registry: registry().registry, topology: t }, { main: info(), sub: info({ desired: [{ port: 443, proto: 'tcp', from: null, tag: 'ingress' }] }) });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ server: 'main', kind: 'check' });
    expect(readChecks(db).main).toMatchObject({ status: 'not-checked', reason: 'мониторинг на этом же сервере' });
    expect(readChecks(db).sub).toMatchObject({ status: 'done', from_server: 'main', results: [{ port: 443, expect: 'open', result: 'open' }, { port: 8082, expect: 'closed', result: 'unknown' }] });
  });
});

describe('GET /api/firewall', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = '';
  let k: ReturnType<typeof fakeKomodo>;
  beforeEach(async () => {
    k = fakeKomodo();
    terminal(k, { check: () => ({ lines: ['203.0.113.12 80 tcp open'], exitCode: 0 }) });
    const db = openDb(':memory:');
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    t.firewall.per_server = { sub: { manage: true } };
    db.prepare('INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?)').run('topology', JSON.stringify(t), 'a', '');
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir: registryDir() };
    const komodo = komodoStub();
    app = await buildApp(config, db, komodo as never, () => k.api as never);
    const login = await loginCookie(app);
    cookie = login;
  });
  afterEach(() => app.close());
  const registryDir = () => registry().dir;

  it('форма ответа: manage и нет, diff, foreign, check', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/firewall', headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    const { servers } = r.json() as { servers: Record<string, unknown>[] };
    expect(servers.map((s) => [s.id, s.manage])).toEqual([['main', false], ['sub', true]]);
    expect(servers[0]).toMatchObject({ desired: [], diff: null, observed: { installed: true, enabled: false }, observed_error: null, check: null });
    expect(servers[1]).toMatchObject({ address: '203.0.113.12', manage: true, diff: { add: [expect.objectContaining({ tag: 'ssh', port: 22 })], remove: [] }, foreign: [], drift: [] });
    expect(servers[1].desired).not.toHaveLength(0);
  });
  it('IPV6=no: правило IPv6 не показано как «будет добавлено», есть предупреждение', async () => {
    const get = async () => ((await app.inject({ method: 'GET', url: '/api/firewall', headers: { cookie } })).json() as { servers: { desired: { from: string | null }[]; diff: { add: unknown[] }; warnings: string[] }[] }).servers[1];
    const t = twoServers();
    t.firewall.per_server = { sub: { manage: true } };
    t.firewall.admin_allow_from = ['198.51.100.7', '2001:db8::7'];
    expect((await app.inject({ method: 'PUT', url: '/api/draft', payload: t, headers: { cookie } })).statusCode).toBe(200);
    expect((await get()).desired.some((r) => r.from?.includes(':'))).toBe(true);
    terminal(k, { read: () => ({ lines: fixture('ubuntu-24.04-inactive').replace(/^IPV6=.*$/m, 'IPV6=no').split('\n'), exitCode: 0 }) });
    const sub = await get();
    expect(sub.desired.some((r) => r.from?.includes(':'))).toBe(false);
    expect(sub.diff.add).toHaveLength(sub.desired.length);
    expect(sub.warnings.join()).toContain('IPV6=no');
  });
  it('ошибка агента одного сервера: observed null и текст, остальные в ответе', async () => {
    const base = k.api.executeTerminal.getMockImplementation()!;
    k.api.executeTerminal.mockImplementation(((server: string, ...rest: unknown[]) => (server === 'sub' ? Promise.reject(new Error('agent down')) : (base as (...a: unknown[]) => unknown)(server, ...rest))) as never);
    const r = await app.inject({ method: 'GET', url: '/api/firewall', headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    const { servers } = r.json() as { servers: Record<string, unknown>[] };
    expect(servers.map((s) => s.id)).toEqual(['main', 'sub']);
    expect(servers[1]).toMatchObject({ observed: null, observed_error: 'agent down' });
    expect(servers[0]).toMatchObject({ observed_error: null });
  });
  it('server: читается и проверяется только он, в том числе ещё не настроенный', async () => {
    const read = () => new Set(k.api.executeTerminal.mock.calls.map((c) => (c as unknown[])[0]));
    const get = async (server: string) => ((await app.inject({ method: 'GET', url: `/api/firewall?server=${server}`, headers: { cookie } })).json() as { servers: Record<string, unknown>[] }).servers;
    expect(await get('sub')).toMatchObject([{ id: 'sub', manage: true, diff: { add: [expect.objectContaining({ tag: 'ssh' })] } }]);
    expect(read()).toEqual(new Set(['sub']));
    expect(await get('fresh')).toMatchObject([{ id: 'fresh', address: null, manage: false, desired: [], observed: { installed: true } }]);
    const r = await app.inject({ method: 'POST', url: '/api/firewall/check', payload: { server: 'main' }, headers: { cookie } });
    expect((r.json() as { servers: Record<string, unknown>[] }).servers).toMatchObject([{ id: 'main', check: null }]);
    expect((await get('sub'))[0].check).toBeNull();
  });
  it('POST /api/firewall/check: результат в ответе', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/firewall/check', payload: {}, headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    const sub = (r.json() as { servers: { id: string; check: unknown }[] }).servers.find((s) => s.id === 'sub')!;
    expect(sub.check).toMatchObject({ status: 'done', from_server: 'main' });
  });
  it('без сессии 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/firewall' })).statusCode).toBe(401);
  });
});
