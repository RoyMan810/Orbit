import { describe, expect, it } from 'vitest';
import { singleServer } from '../../test/topology-fixtures.ts';
import type { FirewallState } from '../hooks/runner.ts';
import { loadModules } from '../modules/registry.ts';
import { validateTopology } from '../topology/validate.ts';
import { expectations } from './check.ts';
import { closedPorts, blockLines, closeList, dockerPlan, invalidClose, normRule, type CloseEntry } from './docker.ts';
import { firewallStep } from './step.ts';
import type { FirewallInfo } from './observe.ts';

const list: CloseEntry[] = [{ port: 8080, proto: 'tcp', allow_from: ['198.51.100.7', '10.0.0.5/24', '2001:db8::1'] }];
const v4 = blockLines(list, 4)!;
const v6 = blockLines(list, 6)!;
const chain = (b: string[] | null) => (b ?? []).filter((l) => l.startsWith('-A '));
type Docker = NonNullable<FirewallState['docker']>;
const docker = (over: Partial<Docker> = {}): Docker => ({
  backend: 'iptables', ip_forward: true, published: [{ container: 'a', port: 8080, proto: 'tcp', host_ip: '0.0.0.0' }],
  user_chain: { v4: [], v6: [] }, after: { v4: { block: null, foreign: false }, v6: { block: null, foreign: false } }, ...over,
});
const applied = (over: Partial<Docker> = {}) => docker({ user_chain: { v4: chain(v4), v6: chain(v6) }, after: { v4: { block: v4, foreign: false }, v6: { block: v6, foreign: false } }, ...over });
const state = (d: Docker | null, over: Partial<FirewallState> = {}): FirewallState => ({
  installed: true, enabled: true, ipv6: true, defaults: { incoming: 'deny', outgoing: 'allow', routed: 'deny' }, sshd_ports: [22], rollback_armed: false, rules: [], docker: d, ...over,
});
const plan = (d: Docker | null, l = list, over: Partial<FirewallState> = {}) => dockerPlan(l, state(d, over), 'main');

describe('блок DOCKER-USER', () => {
  it('RETURN на адреса своего семейства, затем DROP; пустой список: блока нет', () => {
    const rule = '-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080';
    expect(v4).toEqual(['*filter', ':DOCKER-USER - [0:0]', '-A DOCKER-USER -i docker0 -j RETURN', '-A DOCKER-USER -i br-+ -j RETURN', `${rule} --ctorigsrc 198.51.100.7 -j RETURN`, `${rule} --ctorigsrc 10.0.0.0/24 -j RETURN`, `${rule} -j DROP`, 'COMMIT']);
    expect(v6.slice(4)).toEqual([`${rule} --ctorigsrc 2001:db8::1 -j RETURN`, `${rule} -j DROP`, 'COMMIT']);
    expect(blockLines([], 4)).toBeNull();
  });
  it('недопустимые значения', () => {
    for (const bad of [{ port: 0 }, { port: 70000 }, { proto: 'sctp' as 'tcp' }, { allow_from: ['x; reboot'] }, { allow_from: ['0.0.0.0/0'] }, { allow_from: ['::/0'] }]) {
      expect(invalidClose([{ ...list[0], ...bad }])).not.toBeNull();
    }
    expect(invalidClose(list)).toBeNull();
  });
  it('вывод iptables -S с другим порядком и масками это те же правила', () => {
    expect(normRule('-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigsrc 198.51.100.7/32 --ctorigdstport 8080 -j RETURN'))
      .toBe(normRule('-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080 --ctorigsrc 198.51.100.7 -j RETURN'));
  });
  it('closeList: allow_from записи, иначе адреса администратора', () => {
    const t = singleServer();
    t.firewall.admin_allow_from = ['198.51.100.7'];
    t.firewall.per_server = { main: { manage: true, close_published: [{ port: 1, proto: 'tcp' }, { port: 2, proto: 'udp', allow_from: ['10.0.0.1'] }] } };
    expect(closeList(t, 'main').map((c) => c.allow_from)).toEqual([['198.51.100.7'], ['10.0.0.1']]);
  });
});

describe('dockerPlan', () => {
  it('блока нет: изменение с различиями по портам', () => {
    const p = plan(docker());
    expect(p.change).toEqual({ v4, v6, ports: [{ port: 8080, proto: 'tcp' }] });
    expect(p.diff).toEqual(['+ Docker 8080/tcp: закрыт для всех, кроме 198.51.100.7, 10.0.0.5/24, 2001:db8::1']);
    expect(p.warnings).toEqual([]);
  });
  it('идемпотентность: блок и цепочка на месте; старый RETURN Docker не чужой', () => {
    expect(plan(applied())).toEqual({ diff: [], warnings: [] });
    expect(plan(applied({ user_chain: { v4: [...chain(v4), '-A DOCKER-USER -j RETURN'], v6: chain(v6) } }))).toEqual({ diff: [], warnings: [] });
  });
  it('блок есть, а цепочка пуста: применить заново; IPV6=no и нет ip6tables: v6 не требуется', () => {
    expect(plan(applied({ user_chain: { v4: [], v6: chain(v6) } })).diff).toEqual([expect.stringContaining('+ Docker 8080/tcp')]);
    expect(plan(applied({ user_chain: { v4: chain(v4), v6: [] } })).change).toBeDefined();
    expect(plan(applied({ user_chain: { v4: chain(v4), v6: [] } }), list, { ipv6: false }).change).toBeUndefined();
    expect(plan(applied({ user_chain: { v4: chain(v4), v6: null } })).change).toBeUndefined();
  });
  it('пустой список при блоке: снятие', () => {
    const p = plan(applied(), []);
    expect(p.change).toEqual({ v4: null, v6: null, ports: [] });
    expect(p.diff).toEqual(['- Docker 8080/tcp: снова открыт']);
    expect(plan(docker(), [])).toEqual({ diff: [], warnings: [] });
    expect(plan(null, [])).toEqual({ diff: [], warnings: [] });
  });
  it.each([
    ['nftables', docker({ backend: 'nftables' }), 'не закрыты'],
    ['бэкенд неизвестен', docker({ backend: null }), 'не определён'],
    ['нет docker', null, 'не определён'],
    ['чужое в цепочке v4', docker({ user_chain: { v4: ['-A DOCKER-USER -s 1.2.3.4 -j DROP'], v6: [] } }), 'чужие правила'],
    ['чужое в цепочке v6', docker({ user_chain: { v4: [], v6: ['-A DOCKER-USER -s ::1 -j DROP'] } }), 'чужие правила'],
    ['чужое в after.rules', docker({ after: { v4: { block: null, foreign: true }, v6: { block: null, foreign: false } } }), 'чужие правила'],
    ['файлы не прочитаны', docker({ after: undefined }), 'чужие правила'],
  ])('отказ: %s', (_, d, why) => {
    const p = plan(d);
    expect(p.change).toBeUndefined();
    expect(p.warnings.join()).toContain(why);
  });
  it('порта нет среди публикаций: применяется с предупреждением', () => {
    const p = plan(docker({ published: [] }));
    expect(p.change).toBeDefined();
    expect(p.warnings.join()).toContain('не опубликован');
  });
});

describe('шаг плана и проверка снаружи', () => {
  const t = singleServer();
  t.firewall.admin_allow_from = ['198.51.100.7'];
  t.firewall.per_server = { main: { manage: true, close_published: [{ port: 8080, proto: 'tcp' }] } };
  const rules = [{ port: 22, proto: 'tcp' as const, from: '198.51.100.7', comment: 'orbit:ssh', v6: false, raw: 'x', delete_argv: ['delete'] }];
  const info = (d: Docker): FirewallInfo => ({ state: state(d, { rules }), error: null, desired: [{ port: 22, proto: 'tcp', from: '198.51.100.7', tag: 'ssh' }], warnings: [], drift: [], skip: null });

  it('только порты Docker: опасный шаг; повтор после применения шага не даёт', () => {
    const s = firewallStep(t, 'main', info(docker())).step!;
    expect(s).toMatchObject({ dangerous: true, summary: 'Файрвол main: +0 правил, −0, порты Docker', diff: '+ Docker 8080/tcp: закрыт для всех, кроме 198.51.100.7' });
    expect(s.data!.docker).toBeDefined();
    const block = blockLines(closeList(t, 'main'), 4)!;
    const after = applied({ user_chain: { v4: chain(block), v6: chain(blockLines(closeList(t, 'main'), 6)) }, after: { v4: { block, foreign: false }, v6: { block: blockLines(closeList(t, 'main'), 6), foreign: false } } });
    expect(firewallStep(t, 'main', info(after)).step).toBeUndefined();
  });
  it('порт нужен панели, а разрешён только администратору: предупреждение; адрес добавлен: его нет', () => {
    const i = (): FirewallInfo => ({ ...info(docker()), desired: [{ port: 8080, proto: 'tcp', from: '203.0.113.50', tag: 'remnawave.node' }] });
    expect(firewallStep(t, 'main', i()).warnings.join()).toContain('203.0.113.50 (remnawave.node)');
    const t2 = structuredClone(t);
    t2.firewall.per_server!.main.close_published![0].allow_from = ['203.0.113.0/24'];
    expect(firewallStep(t2, 'main', i()).warnings.join()).not.toContain('закроется и для тех');
  });
  it('закрытым порт считается только при бэкенде iptables', () => {
    const chain4 = ['-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080 -j DROP'];
    const s = (backend: string) => ({ ...info(docker()).state!, docker: { ...docker()!, backend, user_chain: { v4: chain4, v6: null } } });
    expect(closedPorts(s('iptables'))).toEqual([{ port: 8080, proto: 'tcp' }]);
    expect(closedPorts(s('nftables'))).toEqual([]);
  });
  it('отказ не мешает остальным правилам', () => {
    const r = firewallStep(t, 'main', { ...info(docker({ backend: null })), desired: [{ port: 443, proto: 'tcp', from: null, tag: 'i' }] });
    expect(r.step!.data).not.toHaveProperty('docker');
    expect(r.warnings.join()).toContain('не определён');
  });
  it('nftables с суффиксом драйвера тоже отклоняется', () => {
    expect(firewallStep(t, 'main', info(docker({ backend: 'nftables+firewalld' }))).refused).toContain('nftables');
  });
  it('nftables: шага нет, отказ с причиной (CR-52)', () => {
    const r = firewallStep(t, 'main', info(docker({ backend: 'nftables' })));
    expect(r.step).toBeUndefined();
    expect(r.refused).toContain('daemon.json');
  });
  it('закрытый порт ожидается закрытым, даже если правило UFW открывает его всем; адрес мониторинга из разрешённых не проверяется', () => {
    const f: FirewallInfo = { ...info(docker()), desired: [{ port: 8080, proto: 'tcp', from: null, tag: 'i' }], close: closeList(t, 'main') };
    expect(expectations(f, '203.0.113.12', '10.0.0.9')).toEqual([{ address: '203.0.113.12', port: 8080, proto: 'tcp', expect: 'closed' }]);
    expect(expectations(f, '203.0.113.12', '198.51.100.7')).toEqual([]);
  });
});

describe('валидатор close_published', () => {
  const run = (manage: boolean, close: unknown[]) => {
    const t = singleServer();
    t.firewall.admin_allow_from = ['198.51.100.7'];
    t.firewall.per_server = { main: { manage, close_published: close as CloseEntry[] } };
    return validateTopology(t, loadModules('modules')).filter((i) => i.path.includes('close_published')).map((i) => `${i.severity}:${i.message}`).join('\n');
  };
  it('без manage предупреждение, дубль и /0 ошибки, 80/443 предупреждение', () => {
    expect(run(true, [{ port: 8080, proto: 'tcp' }, { port: 8080, proto: 'udp' }])).toBe('');
    expect(run(false, [{ port: 8080, proto: 'tcp' }])).toContain('warning:Закрытие портов Docker');
    expect(run(true, [{ port: 8080, proto: 'tcp' }, { port: 8080, proto: 'tcp' }])).toContain('дважды');
    expect(run(true, [{ port: 8080, proto: 'tcp', allow_from: ['0.0.0.0/0'] }])).toContain('error:');
    expect(run(true, [{ port: 443, proto: 'tcp' }])).toContain('warning:Порт 443/tcp');
  });
});
