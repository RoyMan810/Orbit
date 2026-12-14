import { describe, expect, it } from 'vitest';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import type { Topology } from './types.ts';
import { validateTopology } from './validate.ts';

const reg = fixtureRegistry();
const check = (t: Topology) => validateTopology(t, reg);

function twoServers(): Topology {
  return {
    ...singleServer(),
    servers: [
      { id: 'ctl', address: '203.0.113.10', roles: ['controller', 'ingress', 'monitoring'], ingress: 'test' },
      { id: 'main', address: '203.0.113.11', roles: ['test-panel', 'test-sub', 'ingress'], ingress: 'test' },
      { id: 'ru1', roles: ['test-node'] },
      { id: 'de1', roles: ['test-node'] },
    ],
    modules: { 'test-panel': {}, 'test-sub': {}, 'test-node': {} },
    links: [{ id: 'ru1-de1', kind: 'cascade', from: 'ru1', to: 'de1', outbound: 'vless', bridge_port: 9999, expected_exit_ip: '203.0.113.22' }],
  };
}

describe('validateTopology: допустимые топологии', () => {
  it('T1: всё на одном сервере', () => expect(check(singleServer())).toEqual([]));
  it('T2: контроллер отдельно, main с panel+sub+ingress, две ноды', () => expect(check(twoServers())).toEqual([]));
  it('10 серверов по тем же правилам', () => {
    const t = twoServers();
    for (let i = 0; i < 6; i++) t.servers.push({ id: `n${i}`, roles: ['test-node'] });
    expect(t.servers).toHaveLength(10);
    expect(check(t)).toEqual([]);
  });
  it('нода на другом порту уживается с ingress', () => {
    const t = singleServer();
    t.servers[0].roles.push('test-node');
    t.modules['test-node'] = { config: { node_port: 2223 } };
    expect(check(t)).toEqual([]);
  });
});

describe('validateTopology: сценарии A15', () => {
  it('дубль домена', () => {
    const t = singleServer();
    t.domains.subscription = 'PANEL.example.com';
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R6');
    expect(i.message).toBe('Домен panel.example.com задан сразу для ключей "panel" и "subscription".');
  });

  it('конфликт портов: нода на 443 и ingress на одном сервере', () => {
    const t = singleServer();
    t.servers[0].roles.push('test-node');
    t.modules['test-node'] = { config: { node_port: 443 } };
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R5');
    expect(i.message).toContain('Порт 443/tcp на сервере "main" занимают сразу роли "ingress" и "test-node"');
    expect(i.hint).toContain('Смените порт роли "test-node" (параметр test-node.config.node_port) или вынесите одну из ролей на другой сервер');
  });

  it('цепочка из трёх серверов', () => {
    const t = twoServers();
    t.servers.push({ id: 'fi1', roles: ['test-node'] });
    t.links.push({ id: 'de1-fi1', kind: 'cascade', from: 'de1', to: 'fi1', outbound: 'vless', bridge_port: 9998, expected_exit_ip: '203.0.113.23' });
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R7');
    expect(i.message).toContain('образует цепочку');
    expect(i.hint).toContain('Цепочки из трёх и более серверов не поддерживаются');
  });

  it('test-sub без test-panel: отсутствующая зависимость', () => {
    const t = singleServer();
    t.servers[0].roles = t.servers[0].roles.filter((r) => r !== 'test-panel');
    delete t.modules['test-panel'];
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R6');
    expect(i.message).toBe('Для роли "test-sub" нужна возможность "test.api", но её никто не предоставляет.');
    expect(i.path).toBe('servers[0].roles[2]');
  });
});

describe('validateTopology: прочие правила', () => {
  it('форма: лишнее поле, остальные правила не запускаются', () => {
    const t = { ...singleServer(), zzz: 1 } as unknown as Topology;
    const issues = check(t);
    expect(issues).toHaveLength(1);
    expect(issues[0].rule).toBe('schema');
  });
  it('R1: неизвестная роль и выключенный модуль', () => {
    const t = singleServer();
    t.servers[0].roles.push('ghost');
    delete t.modules['test-sub'];
    const rules = check(t).map((i) => `${i.rule}:${i.path}`);
    expect(rules).toContain('R1:servers[0].roles[4]');
    expect(rules).toContain('R1:servers[0].roles[3]');
  });
  it('R4: expose без ingress и неизвестный тип ingress', () => {
    const t = singleServer();
    t.servers[0].roles = ['controller'];
    expect(check(t).map((i) => i.rule)).toEqual(['R4']);
    const u = singleServer();
    u.servers[0].ingress = 'caddy';
    expect(check(u)[0]).toMatchObject({ rule: 'R4', path: 'servers[0].ingress' });
  });
  it('R5: нода на 443 без ingress тоже отклоняется', () => {
    const t = twoServers();
    t.modules['test-node'] = { config: { node_port: 443 } };
    expect(check(t)).toMatchObject([{ rule: 'R5' }, { rule: 'R5' }]);
  });
  it('R6: нет домена, дубль id сервера, несуществующий конец связи', () => {
    const t = twoServers();
    delete t.domains.subscription;
    t.servers[3].id = 'ru1';
    const msgs = check(t).map((i) => i.rule + ' ' + i.message);
    expect(msgs.some((m) => m.includes('не задан домен "subscription"'))).toBe(true);
    expect(msgs.some((m) => m.includes('"ru1" повторяется'))).toBe(true);
    t.links[0].to = 'zz';
    expect(check(t).some((i) => i.path === 'links[0].to')).toBe(true);
  });
  it('R7: связь на себя', () => {
    const t = twoServers();
    t.links[0].to = 'ru1';
    expect(check(t)[0]).toMatchObject({ rule: 'R7' });
  });
});
