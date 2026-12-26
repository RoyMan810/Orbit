import { describe, expect, it } from 'vitest';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import type { ObservedRule } from '../hooks/runner.ts';
import type { FirewallDecl } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { validateTopology } from '../topology/validate.ts';
import { canonAddr, desiredRules, diffRules, type RuleLine } from './desired.ts';

/** Реестр фикстур с правилами файрвола у ролей. */
function registryWith(fw: Record<string, FirewallDecl[]>) {
  const reg = fixtureRegistry();
  for (const [role, rules] of Object.entries(fw)) reg.roleOwner(role)!.role.firewall = rules;
  return reg;
}
const manage = (t: Topology, ...ids: string[]) => {
  t.firewall.per_server = Object.fromEntries(ids.map((id) => [id, { manage: true }]));
  return t;
};
/** ctl (controller, monitoring), main (панель, ingress), две ноды. */
function t2(): Topology {
  const t = singleServer();
  t.servers = [
    { id: 'ctl', address: '203.0.113.10', roles: ['controller', 'ingress', 'monitoring'], ingress: 'test' },
    { id: 'main', address: '203.0.113.11', roles: ['test-panel', 'ingress'], ingress: 'test' },
    { id: 'node1', address: '2001:db8::21', roles: ['test-node'] },
    { id: 'node2', address: '203.0.113.22', roles: ['test-node'], role_config: { 'test-node': { node_port: 2300 } } },
  ];
  t.modules = { 'test-panel': {}, 'test-node': {} };
  return t;
}
const line = (port: number, from: string | null, tag: string, proto: 'tcp' | 'udp' = 'tcp'): RuleLine => ({ port, proto, from, tag });

describe('desiredRules', () => {
  it('только серверы с manage; SSH по admin_allow_from', () => {
    const t = singleServer();
    expect(desiredRules(t, fixtureRegistry())).toEqual({});
    t.firewall.admin_allow_from = ['198.51.100.7', '2001:db8::/32'];
    expect(desiredRules(manage(t, 'main'), fixtureRegistry())).toEqual({
      main: { rules: [line(22, '198.51.100.7', 'ssh'), line(22, '2001:db8::/32', 'ssh')], warnings: [] },
    });
  });

  it('порт и источники SSH: per_server, затем общие', () => {
    const t = manage(singleServer(), 'main');
    t.firewall.ssh = { port: 2200, allow_from: ['192.0.2.1'] };
    expect(desiredRules(t, fixtureRegistry()).main.rules).toEqual([line(2200, '192.0.2.1', 'ssh')]);
    t.firewall.per_server!.main.ssh = { port: 2201, allow_from: ['192.0.2.2'] };
    expect(desiredRules(t, fixtureRegistry()).main.rules).toEqual([line(2201, '192.0.2.2', 'ssh')]);
  });

  it('any, admin, role:, managed, server:, config_key порта', () => {
    const reg = registryWith({
      'test-node': [
        { config_key: 'node_port', default: 2222, proto: 'tcp', from: 'role:test-panel' },
        { port: 443, proto: 'udp', from: 'any' },
        { port: 9100, proto: 'tcp', from: 'managed' },
        { port: 9200, proto: 'tcp', from: 'server:ctl' },
        { port: 9300, proto: 'tcp', from: 'admin' },
      ],
    });
    const r = desiredRules(manage(t2(), 'node1', 'node2'), reg);
    expect(Object.keys(r)).toEqual(['node1', 'node2']);
    expect(r.node1.rules).toEqual([
      line(22, '198.51.100.7', 'ssh'),
      line(2222, '203.0.113.11', 'test-node.test-node'),
      line(443, null, 'test-node.test-node', 'udp'),
      line(9100, '203.0.113.10', 'test-node.test-node'),
      line(9100, '203.0.113.11', 'test-node.test-node'),
      line(9100, '203.0.113.22', 'test-node.test-node'),
      line(9200, '203.0.113.10', 'test-node.test-node'),
      line(9300, '198.51.100.7', 'test-node.test-node'),
    ]);
    expect(r.node1.warnings).toEqual([]);
    // role_config.node_port и IPv6-адрес node1 в managed
    expect(r.node2.rules[1]).toEqual(line(2300, '203.0.113.11', 'test-node.test-node'));
    expect(r.node2.rules.map((x) => x.from)).toContain('2001:db8::21');
  });

  it('link-exit: адреса серверов, стоящих to связи; role: видит автоматические роли', () => {
    const reg = registryWith({ 'test-panel': [{ port: 9400, proto: 'tcp', from: 'link-exit' }, { port: 9500, proto: 'tcp', from: 'role:test-node' }] });
    reg.roleOwner('test-node')!.role.placement = 'link-from';
    const t = manage(t2(), 'main');
    t.servers[2].roles = [];
    t.servers[3].roles = [];
    t.links = [{ id: 'l', kind: 'cascade', from: 'node1', to: 'node2', outbound: 'vless', bridge_port: 9999, expected_exit_ip: '203.0.113.22' }];
    t.modules['test-node'] = {};
    const r = desiredRules(t, reg);
    expect(r.main.rules.filter((x) => x.port === 9400).map((x) => x.from)).toEqual(['203.0.113.22']);
    expect(r.main.rules.filter((x) => x.port === 9500).map((x) => x.from)).toEqual(['2001:db8::21']);
  });
  it('link-exit: expected_exit_ip важнее address сервера, пустой даёт address', () => {
    const reg = registryWith({ 'test-panel': [{ port: 9400, proto: 'tcp', from: 'link-exit' }] });
    const t = manage(t2(), 'main');
    t.links = [{ id: 'l', kind: 'cascade', from: 'node1', to: 'node2', outbound: 'vless', bridge_port: 9999, expected_exit_ip: '192.0.2.99' }];
    expect(desiredRules(t, reg).main.rules.filter((x) => x.port === 9400).map((x) => x.from)).toEqual(['192.0.2.99']);
    t.links[0].expected_exit_ip = '';
    expect(desiredRules(t, reg).main.rules.filter((x) => x.port === 9400).map((x) => x.from)).toEqual(['203.0.113.22']);
  });
  it('встроенная роль в role:, дубликаты схлопываются, первый tag выигрывает', () => {
    const reg = registryWith({ 'test-panel': [{ port: 8080, proto: 'tcp', from: 'role:monitoring' }], 'test-node': [{ port: 8080, proto: 'tcp', from: 'server:ctl' }] });
    const t = t2();
    t.servers[1].roles.push('test-node');
    t.modules['test-node'] = {};
    const r = desiredRules(manage(t, 'main'), reg).main.rules;
    expect(r.filter((x) => x.port === 8080)).toEqual([line(8080, '203.0.113.10', 'test-panel.test-panel')]);
  });

  it('хуки: правила добавляются; пустая роль-источник даёт warning', () => {
    const reg = registryWith({ 'test-node': [{ port: 2222, proto: 'tcp', from: 'role:ghost' }] });
    const r = desiredRules(manage(t2(), 'node1'), reg, { node1: { 'test-node.test-node': [{ port: [10000, 10100], proto: 'udp', from: 'any' }] } }).node1;
    expect(r.warnings).toEqual(['нет адресов источника (серверов с ролью ghost) для правила 2222/tcp']);
    expect(r.rules).toEqual([line(22, '198.51.100.7', 'ssh'), { port: [10000, 10100], proto: 'udp', from: null, tag: 'test-node.test-node' }]);
  });

  it('пустой admin и сервер без адреса дают warnings', () => {
    const t = manage(t2(), 'node1');
    t.firewall.admin_allow_from = [];
    t.servers[0].address = undefined;
    const reg = registryWith({ 'test-node': [{ port: 9300, proto: 'tcp', from: 'server:ctl' }] });
    expect(desiredRules(t, reg).node1.warnings).toEqual(['не заданы источники SSH', 'нет адресов источника (сервера "ctl") для правила 9300/tcp']);
  });
});

describe('diffRules', () => {
  const obs = (port: number, from: string | null, comment: string | null, proto: ObservedRule['proto'] = 'tcp'): ObservedRule => ({ port, proto, from, comment, v6: false, raw: `r${port}${from}${comment}`, delete_argv: null });
  const want = [line(22, '1.1.1.1', 'ssh'), line(80, null, 'x.y')];
  it('совпадение даёт пустой результат', () => {
    expect(diffRules(want, [obs(22, '1.1.1.1', 'orbit:ssh'), obs(80, null, 'orbit:x.y')])).toEqual({ add: [], remove: [] });
  });
  it('add и remove; чужие правила не попадают в remove', () => {
    const stale = obs(8080, null, 'orbit:x.y');
    expect(diffRules(want, [obs(22, '1.1.1.1', 'orbit:ssh'), stale, obs(25, null, null), obs(26, null, 'manual')])).toEqual({ add: [want[1]], remove: [stale] });
  });
  it('смена метки: только add (ufw перепишет метку), remove пуст', () => {
    expect(diffRules(want, [obs(22, '1.1.1.1', 'orbit:other'), obs(80, null, 'orbit:x.y')])).toEqual({ add: [want[0]], remove: [] });
  });
  it('смена источника: пересоздание; proto any не равен tcp', () => {
    const d = diffRules(want, [obs(22, '1.1.1.2', 'orbit:ssh'), obs(80, null, 'orbit:x.y', 'any')]);
    expect(d.add).toEqual(want);
    expect(d.remove).toHaveLength(2);
    expect(diffRules([line(22, '2001:db8::1', 'ssh')], [obs(22, '1.1.1.1', 'orbit:ssh')]).add).toHaveLength(1);
  });
});

describe('canonAddr', () => {
  it('канон ufw', () => {
    expect(canonAddr('192.168.56.1/32')).toBe('192.168.56.1');
    expect(canonAddr('10.10.0.5/24')).toBe('10.10.0.0/24');
    expect(canonAddr('10.1.2.3')).toBe('10.1.2.3');
    expect(canonAddr('FD17:625C:F037:0002:0000:0000:0000:0001')).toBe('fd17:625c:f037:2::1');
    expect(canonAddr('2001:db8::1/128')).toBe('2001:db8::1');
    expect(canonAddr('2001:DB8::5/32')).toBe('2001:db8::/32');
    expect(canonAddr('::1')).toBe('::1');
    expect(canonAddr('host.example')).toBeNull();
    expect(canonAddr('10.0.0.1/33')).toBeNull();
  });
  it('имя хоста сервера не попадает в правила, сервер без адреса даёт warning', () => {
    const t = manage(t2(), 'node1');
    t.servers[0].address = 'ctl.example.com';
    t.servers[1].address = undefined;
    const reg = registryWith({ 'test-node': [{ port: 9100, proto: 'tcp', from: 'managed' }] });
    const r = desiredRules(t, reg).node1;
    expect(r.rules.filter((x) => x.port === 9100).map((x) => x.from)).toEqual(['203.0.113.22']);
    expect(r.warnings).toEqual(['адрес сервера ctl не IP, правило 9100/tcp для него не создано', 'у сервера main нет адреса: он выпал из источников правила 9100/tcp, его агент может потерять доступ']);
  });
});

describe('skip_without_address (роль monitoring без адреса у ctl)', () => {
  const probe: FirewallDecl = { port: 8082, proto: 'tcp', from: 'role:monitoring', skip_without_address: true };
  const stand = (): Topology => {
    const t = t2();
    t.servers = [
      { id: 'ctl', roles: ['controller', 'ingress', 'monitoring'], ingress: 'test' },
      { id: 'mon', address: '192.168.56.30', roles: ['monitoring'] },
      ...t.servers.slice(1),
    ];
    return manage(t, 'node1');
  };
  const r6 = (t: Topology, reg = registryWith({ 'test-node': [probe] })) =>
    validateTopology(t, reg).filter((i) => i.rule === 'R6' && i.severity === 'error' && /IP-адрес/.test(i.message));

  it('точка без адреса пропускается: R6 молчит, правило только для mon', () => {
    const t = stand();
    expect(r6(t)).toEqual([]);
    expect(desiredRules(t, registryWith({ 'test-node': [probe] })).node1.rules.filter((r) => r.port === 8082)).toEqual([line(8082, '192.168.56.30', 'test-node.test-node')]);
  });
  it('без флага R6 по-прежнему требует адрес', () => {
    expect(r6(stand(), registryWith({ 'test-node': [{ ...probe, skip_without_address: undefined }] }))).toHaveLength(1);
  });
  it('ни у одной точки нет адреса: правила нет и предупреждения нет', () => {
    const t = stand();
    delete t.servers[1].address;
    const res = desiredRules(t, registryWith({ 'test-node': [probe] })).node1;
    expect(r6(t)).toEqual([]);
    expect(res.rules.filter((r) => r.port === 8082)).toEqual([]);
    expect(res.warnings).toEqual([]);
  });
});

describe('SSH с любого адреса', () => {
  it('0.0.0.0/0 даёт одно правило any, повторная сверка с ufw пуста', () => {
    const t = manage(singleServer(), 'main');
    t.firewall.per_server!.main.ssh = { allow_from: ['0.0.0.0/0'] };
    const { rules } = desiredRules(t, fixtureRegistry()).main;
    expect(rules).toEqual([line(22, null, 'ssh')]);
    expect(diffRules(rules, [{ port: 22, proto: 'tcp', from: null, comment: 'orbit:ssh', v6: false, raw: 'x', delete_argv: null }])).toEqual({ add: [], remove: [] });
  });
});
