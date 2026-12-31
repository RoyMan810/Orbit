import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sourceProblems, textProblems } from '../../test/message-check.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { loadModules, type FirewallDecl } from '../modules/registry.ts';
import { effectiveRoles } from '../render/context.ts';
import { parseStoredTopology, type AdoptedProject, type Issue, type Topology } from './types.ts';
import { validateTopology as validate } from './validate.ts';

const reg = fixtureRegistry();
// все замечания всех тестов файла: в конце проверяются требования к текстам
const seen: Issue[] = [];
const validateTopology = (...args: Parameters<typeof validate>) => {
  const out = validate(...args);
  seen.push(...out);
  return out;
};
afterAll(() => expect(textProblems(seen, [reg, loadModules(join(import.meta.dirname, '../../../modules'))])).toEqual([]));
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
    modules: { 'test-panel': {}, 'test-sub': {}, 'test-node': {}, 'test-monitoring': {} },
    links: [{ id: 'ru1-de1', kind: 'cascade', from: 'ru1', to: 'de1', outbound: 'vless', bridge_port: 9999, expected_exit_ip: '203.0.113.22' }],
  };
}

describe('validateTopology: адрес сервера (requires_address)', () => {
  const withAddr = (address?: string, roles = ['dummy-addr']) => {
    const t = singleServer();
    t.servers.push({ id: 'n1', ...(address === undefined ? {} : { address }), roles });
    t.modules['test-dummy'] = {};
    return t;
  };
  const addrIssues = (t: Topology) => check(t).filter((i) => i.path === 'servers[1].address');
  it('пустой адрес', () => expect(addrIssues(withAddr())).toMatchObject([{ rule: 'R1', severity: 'error', server: 'n1', hint: expect.stringContaining('dummy-addr') }]));
  it('пустая строка', () => expect(addrIssues(withAddr(''))).toHaveLength(1));
  it.each(['1.2.3', 'foo bar'])('некорректный "%s"', (a) => expect(addrIssues(withAddr(a))).toHaveLength(1));
  it.each(['203.0.113.5', '2001:db8::1', 'node1.example.com', '127.example.com', '::ffff:203.0.113.5'])('корректный "%s"', (a) => expect(check(withAddr(a))).toEqual([]));
  it.each(['localhost', '127.0.0.1', '127.1.2.3', '::1', '0.0.0.0', '::', 'fe80::1%eth0', '::ffff:127.0.0.1', '0:0:0:0:0:0:0:1'])('недостижимый "%s"', (a) => expect(addrIssues(withAddr(a))).toHaveLength(1));
  it('роль без флага с пустым адресом проходит', () => expect(check(withAddr(undefined, ['dummy-agent']))).toEqual([]));
});

describe('validateTopology: expose.routes', () => {
  const withCabinet = (api: string) => {
    const t = singleServer();
    t.servers = [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'test-cabinet'], ingress: 'test' },
      { id: 'other', address: '203.0.113.12', roles: [api] },
    ];
    t.modules = { 'test-cabinet': {} };
    t.domains.cabinet = 'cabinet.example.com';
    return t;
  };
  it('R4: роль-цель маршрута на другом сервере', () => {
    const issues = check(withCabinet('test-cabinet-api'));
    expect(issues[0].message).toContain('test-cabinet-api');
    expect(issues[0]).toMatchObject({ rule: 'R4', path: 'servers[0].roles', severity: 'error', hint: expect.anything() });
  });
  it('принятая роль: пути направляет ingress администратора, роль-цель может стоять где угодно', () => {
    const t = withCabinet('test-node');
    t.servers[1] = { id: 'other', address: '203.0.113.12', roles: ['test-cabinet'], ingress: 'external', adopted_static: [{ role: 'test-cabinet', root: '/srv/cabinet' }] };
    t.servers[0].roles = ['controller', 'ingress'];
    expect(check(t).filter((i) => i.hint.includes('направляет в неё часть адресов'))).toEqual([]);
  });
  it('на том же сервере без замечаний', () => {
    const t = withCabinet('test-node');
    t.servers[0].roles.push('test-cabinet-api');
    t.modules['test-node'] = {};
    expect(check(t)).toEqual([]);
  });
});

describe('validateTopology: допустимые топологии', () => {
  it('всё на одном сервере', () => expect(check(singleServer())).toEqual([]));
  it('контроллер отдельно, main с panel+sub+ingress, две ноды', () => expect(check(twoServers())).toEqual([]));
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

describe('validateTopology: сценарии ошибок', () => {
  it('дубль домена', () => {
    const t = singleServer();
    t.domains.subscription = 'PANEL.example.com';
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R6');
    expect(i.path).toBe('domains.subscription');
    expect(i.hint).toContain('panel.example.com');
  });

  it('конфликт портов: нода на 443 и ingress на одном сервере', () => {
    const t = singleServer();
    t.servers[0].roles.push('test-node');
    t.modules['test-node'] = { config: { node_port: 443 } };
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R5');
    expect(i).toMatchObject({ path: 'servers[0].roles', server: 'main', message: 'Порт 443/tcp занят дважды.' });
    expect(i.hint).toBe('Это Веб-сервер и test-node. Смените порт в настройках модуля test-node или перенесите одну из ролей на другой сервер.');
  });

  it('цепочка из трёх серверов', () => {
    const t = twoServers();
    t.servers.push({ id: 'fi1', roles: ['test-node'] });
    t.links.push({ id: 'de1-fi1', kind: 'cascade', from: 'de1', to: 'fi1', outbound: 'vless', bridge_port: 9998, expected_exit_ip: '203.0.113.23' });
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R7');
    expect(i.path).toBe('links[1]');
  });

  it('test-sub без test-panel: отсутствующая зависимость', () => {
    const t = singleServer();
    t.servers[0].roles = t.servers[0].roles.filter((r) => r !== 'test-panel');
    delete t.modules['test-panel'];
    const [i, ...rest] = check(t);
    expect(rest).toEqual([]);
    expect(i.rule).toBe('R6');
    expect(i.hint).toContain('test-sub');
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
    t.servers[0].roles[4] = 'constructor';
    expect(check(t).map((i) => `${i.rule}:${i.path}`)).toContain('R1:servers[0].roles[4]');
  });
  it('R4: expose без ingress и неизвестный тип ingress', () => {
    const t = singleServer();
    t.servers[0].roles = ['controller'];
    delete t.servers[0].ingress;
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
    const found = check(t).map((i) => `${i.rule}:${i.path}`);
    expect(found).toContain('R6:domains.subscription');
    expect(found).toContain('R6:servers[3].id');
    t.links[0].to = 'zz';
    expect(check(t).some((i) => i.path === 'links[0].to')).toBe(true);
  });
  it('R7: связь на себя', () => {
    const t = twoServers();
    t.links[0].to = 'ru1';
    expect(check(t)[0]).toMatchObject({ rule: 'R7' });
  });
});

describe('validateTopology: недоверенные строки (схема)', () => {
  const msgs = (t: Topology) => check(t).map((i) => `${i.rule} ${i.path}`);
  it('инъекция в домене', () => {
    const t = singleServer();
    t.domains.panel = 'a.com;\n include /x;';
    expect(msgs(t)).toEqual(['schema domains.panel']);
    for (const bad of ['a.com/path', 'a.com:8080', '*.a.com', 'a b.com', '', 'a'.repeat(254)]) {
      t.domains.panel = bad;
      expect(check(t)[0]?.rule, bad).toBe('schema');
    }
  });
  it('инъекция в admin_allow_from и ssh.allow_from', () => {
    const t = singleServer();
    t.firewall.admin_allow_from = ['1.2.3.4; allow all'];
    expect(check(t)).toMatchObject([{ rule: 'schema', path: 'firewall.admin_allow_from[0]' }]);
    t.firewall.admin_allow_from = ['1.2.3.4', '10.0.0.0/8', '2001:db8::1', '2001:db8::/32'];
    expect(check(t)).toEqual([]);
    t.firewall.admin_allow_from = ['10.0.0.0/33'];
    expect(check(t)).toHaveLength(1);
    t.firewall.admin_allow_from = ['1.1.1.1'];
    t.firewall.ssh = { allow_from: ['any'] };
    expect(check(t)).toHaveLength(1);
  });
  it('expected_exit_ip, local_dir, id', () => {
    const t = twoServers();
    t.links[0].expected_exit_ip = '1.2.3.4; x';
    t.links[0].id = 'Bad Id';
    t.servers[1].id = '-x';
    t.backups = { local_dir: '/var/../etc' };
    expect(msgs(t).sort()).toEqual(['schema backups.local_dir', 'schema links[0].expected_exit_ip', 'schema links[0].id', 'schema servers[1].id']);
    t.backups = { local_dir: '/var/backups/orbit' };
    expect(check(t).some((i) => i.path === 'backups.local_dir')).toBe(false);
  });
  it('maxItems для серверов', () => {
    const t = singleServer();
    for (let i = 0; i < 200; i++) t.servers.push({ id: `s${i}`, roles: [] });
    expect(check(t)).toMatchObject([{ rule: 'schema', path: 'servers' }]);
  });
});

describe('validateTopology: ingress, модули, домены, порты', () => {
  it('ingress без типа и тип без роли: R4', () => {
    const t = singleServer();
    delete t.servers[0].ingress;
    expect(check(t)).toMatchObject([{ rule: 'R4', path: 'servers[0].roles[1]' }]);
    const u = singleServer();
    u.servers[0].roles = u.servers[0].roles.filter((r) => r !== 'ingress');
    expect(check(u).filter((i) => i.path === 'servers[0].ingress')).toMatchObject([{ rule: 'R4' }]);
  });
  it('обе ingress-фикстуры дают валидный тип', () => {
    const t = singleServer();
    t.servers[0].ingress = 'test2';
    expect(check(t)).toEqual([]);
  });
  it('неизвестный модуль и неверный config', () => {
    const t = singleServer();
    t.modules.ghost = {};
    t.modules['test-dummy'] = { config: { replicas: 0, zzz: 1 } };
    expect(check(t).map((i) => `${i.rule} ${i.path}`)).toEqual(['R1 modules.ghost', 'schema modules.test-dummy.config', 'schema modules.test-dummy.config.replicas']);
    t.modules['test-dummy'] = { config: { replicas: 2 } };
    delete t.modules.ghost;
    expect(check(t)).toEqual([]);
  });
  it('роль без включённого модуля: R1', () => {
    const t = singleServer();
    delete t.modules['test-panel'];
    expect(check(t).some((i) => i.rule === 'R1' && i.message.includes('не включён'))).toBe(true);
  });
  it('R6: один домен у двух сайтов: ошибка у сервиса, а не у домена Orbit', () => {
    const at = (domains: Record<string, string>) => { const t = singleServer(); t.domains = domains; return check(t).filter((x) => x.message.startsWith('Один домен задан')).map((x) => x.path); };
    const same = 'orbit.example.com';
    // домен сервиса записан раньше домена Orbit и позже него
    expect(at({ panel: same, controller: same })).toEqual(['domains.panel']);
    expect(at({ controller: same, panel: same })).toEqual(['domains.panel']);
    expect(at({ panel: same, subscription: same })).toEqual(['domains.subscription']);
  });
  it('R6: один domain_key на двух серверах', () => {
    const t = twoServers();
    t.servers[2].roles = ['test-panel'];
    t.servers[2].ingress = undefined;
    t.servers[2].roles.push('ingress');
    t.servers[2].ingress = 'test';
    t.servers[1].roles.push('test-sub');
    const i = check(t).filter((x) => x.message.startsWith('Один домен на два размещения'));
    expect(i).toHaveLength(1);
    expect(i[0].rule).toBe('R6');
  });
  it('R5: bridge_port каскада = 443 или порту ноды', () => {
    const t = twoServers();
    t.links[0].bridge_port = 443;
    expect(check(t)).toMatchObject([{ rule: 'R5' }]);
    t.links[0].bridge_port = 2222; // node_port по умолчанию у test-node на сервере to
    expect(check(t)).toMatchObject([{ rule: 'R5' }]);
    t.links[0].outbound = 'hysteria2'; // udp: с tcp-портом ноды не пересекается
    expect(check(t)).toEqual([]);
  });
  it('firewall.per_server: неизвестный сервер и плохой id', () => {
    const t = singleServer();
    t.firewall.per_server = { ghost: { ssh: { port: 22 } } };
    expect(check(t)).toMatchObject([{ rule: 'R6', path: 'firewall.per_server.ghost' }]);
    t.firewall.per_server = { 'Bad Id': {} };
    expect(check(t)[0].rule).toBe('schema');
  });
  it('все issues имеют severity', () => {
    const t = singleServer();
    t.domains.subscription = t.domains.panel;
    expect(check(t).every((i) => i.severity === 'error')).toBe(true);
  });
});

describe('validateTopology: пустой список администратора', () => {
  it('пустой admin_allow_from допустим', () => {
    const t = singleServer();
    t.firewall.admin_allow_from = [];
    expect(check(t)).toEqual([]);
  });
});

describe('validateTopology: управление файрволом', () => {
  const managed = () => {
    const t = twoServers();
    t.firewall.admin_allow_from = ['198.51.100.7'];
    t.firewall.per_server = { ru1: { manage: true } };
    return t;
  };
  const withFw = (rules: FirewallDecl[]) => {
    const r = fixtureRegistry();
    r.roleOwner('test-node')!.role.firewall = rules;
    return r;
  };
  it('без manage: delete_foreign даёт предупреждение', () => {
    const t = managed();
    t.firewall.per_server = { ru1: { delete_foreign: ['ufw allow 25'] } };
    expect(check(t)).toMatchObject([{ rule: 'R6', severity: 'warning', path: 'firewall.per_server.ru1.delete_foreign' }]);
  });
  it('нет источников SSH', () => {
    const t = managed();
    t.firewall.admin_allow_from = [];
    expect(check(t)).toMatchObject([{ severity: 'error', path: 'firewall.per_server.ru1.ssh.allow_from' }]);
    t.firewall.per_server!.ru1.ssh = { allow_from: ['192.0.2.1'] };
    expect(check(t)).toEqual([]);
  });
  it('SSH с любого адреса: только предупреждение', () => {
    const t = managed();
    t.firewall.per_server!.ru1.ssh = { allow_from: ['0.0.0.0/0'] };
    expect(check(t)).toMatchObject([{ severity: 'warning', path: 'firewall.per_server.ru1.ssh.allow_from' }]);
  });
  it('порт SSH вне диапазона', () => {
    const t = managed();
    t.firewall.ssh = { port: 70000 };
    expect(check(t)).toMatchObject([{ rule: 'schema' }]);
  });
  it('link-exit: IP сервера выхода не нужен, правило берёт expected_exit_ip', () => {
    const t = managed();
    t.servers.find((s) => s.id === 'de1')!.address = 'de1.example.com';
    expect(validateTopology(t, withFw([{ port: 2222, proto: 'tcp', from: 'link-exit' }]))).toEqual([]);
  });
  it.each(['1234/8', 'abcd/64', '2001:db8:::/48'])('битая подсеть IPv6 "%s" отклонена', (a) => {
    const t = managed();
    t.firewall.admin_allow_from = ['2001:db8::/48', a];
    expect(check(t)).toMatchObject([{ rule: 'schema', path: 'firewall.admin_allow_from[1]' }]);
  });
  it('role:/managed/server: требуют IP адреса других серверов', () => {
    const t = managed();
    t.servers[3].address = 'de1.example.com';
    const r = validateTopology(t, withFw([{ port: 2222, proto: 'tcp', from: 'managed' }]));
    expect(r).toEqual([expect.objectContaining({ rule: 'R6', severity: 'error', path: 'servers[3].address' })]);
    t.servers[3].address = '203.0.113.32'; t.servers[0].address = '203.0.113.10';
    expect(validateTopology(t, withFw([{ port: 2222, proto: 'tcp', from: 'managed' }]))).toEqual([]);
  });
  it('server: на несуществующий сервер', () => {
    const r = validateTopology(managed(), withFw([{ port: 2222, proto: 'tcp', from: 'server:ghost' }]));
    expect(r).toMatchObject([{ rule: 'R6', severity: 'error', path: 'firewall.per_server.ru1' }]);
  });
});

describe('link-from, мониторинг, схема', () => {
  const regLf = () => {
    const r = fixtureRegistry();
    r.roleOwner('test-node')!.role.placement = 'link-from';
    return r;
  };
  it('роль link-from ставится автоматически на from связи; вручную её назначить нельзя', () => {
    const r = regLf();
    const t = twoServers();
    expect(effectiveRoles(t, r, t.servers[2])).toContain('test-node');
    expect(effectiveRoles(t, r, t.servers[0])).not.toContain('test-node');
    // ru1 и de1 держат test-node вручную: это ошибка
    expect(validateTopology(t, r).some((i) => i.path === 'servers[2].roles[0]' && i.rule === 'R1')).toBe(true);
    t.servers[2].roles = [];
    t.servers[3].roles = [];
    expect(validateTopology(t, r).filter((i) => i.severity === 'error')).toEqual([]);
    expect(effectiveRoles(t, r, t.servers[2])).toEqual(['test-node']);
    expect(effectiveRoles(t, r, t.servers[3])).toEqual([]);
  });
  it('R8: одна точка и точка на сервере с нодой дают предупреждение, неизвестная точка ошибку', () => {
    const t = twoServers();
    t.servers[2].address = '203.0.113.99';
    t.monitoring = { points: ['ctl'] };
    expect(check(t).filter((i) => i.rule === 'R8').map((i) => i.severity)).toEqual(['warning']);
    t.monitoring = { points: ['ctl', 'ru1'] };
    expect(check(t).some((i) => i.severity === 'error' && i.path === 'monitoring.points[1]')).toBe(true);
    t.servers[2].roles = ['node', 'monitoring'];
    t.servers[2].roles = ['test-node', 'monitoring'];
    reg.roleOwner('test-node')!.role.avoid_monitoring_point = true;
    const w = validateTopology(t, reg).filter((i) => i.rule === 'R8');
    expect(w).toHaveLength(1);
    expect(w[0].path).toBe('monitoring.points[1]');
    t.monitoring = { points: ['zz'] };
    expect(check(t).some((i) => i.severity === 'error' && i.path === 'monitoring.points[0]')).toBe(true);
  });
  it('R8: точка без адреса при каскаде: C1 и C2 не идут, без каскада предупреждения нет', () => {
    const t = twoServers();
    delete t.servers[0].address;
    const seen = () => check(t).filter((i) => i.message.includes('проверки каскадов')).map((i) => [i.rule, i.path]);
    expect(seen()).toEqual([['R8', 'servers[0].address']]);
    t.links = [];
    expect(seen()).toEqual([]);
  });

  it('R8: пустые points: проверяются серверы с ролью monitoring', () => {
    const t = twoServers();
    t.servers[2].address = '203.0.113.99';
    t.servers[2].roles = ['test-node', 'monitoring'];
    reg.roleOwner('test-node')!.role.avoid_monitoring_point = true;
    t.monitoring = { points: [] };
    expect(validateTopology(t, reg).filter((i) => i.rule === 'R8').map((i) => i.path)).toEqual(['monitoring.points[1]']);
  });
  it('пороги нагрузки: целые 1–100 и целиком, «Срочно» больше «Предупредить»', () => {
    const pair = { warning: 75, critical: 95 };
    const issues = (cpu: object, rest: object = { mem: pair, disk: pair }) => {
      const t = twoServers();
      t.monitoring = { resources: { cpu, ...rest } as never };
      return check(t).filter((i) => i.path.startsWith('monitoring'));
    };
    expect(issues({ warning: 1, critical: 100 })).toEqual([]);
    for (const cpu of [{ warning: 0, critical: 95 }, { warning: 75, critical: 101 }, { warning: 75.5, critical: 95 }, { warning: 75 }]) expect(issues(cpu)).toMatchObject([{ rule: 'schema', severity: 'error' }]);
    expect(issues(pair, { mem: pair })).toHaveLength(1);
    for (const critical of [75, 60]) expect(issues({ warning: 75, critical })).toMatchObject([{ severity: 'error', path: 'monitoring.resources.cpu.critical', message: 'Процессор: порог «Срочно» не больше порога «Предупредить».' }]);
  });
  it('схема: границы мониторинга, service_user, deadman_url, windows убрано', () => {
    const t = twoServers();
    const bad = (m: (t: Topology) => void) => { const x = twoServers(); m(x); return check(x).some((i) => i.rule === 'schema'); };
    expect(bad((x) => { x.monitoring = { interval_seconds: 29 }; })).toBe(true);
    expect(bad((x) => { x.monitoring = { interval_seconds: 3601 }; })).toBe(true);
    expect(bad((x) => { x.monitoring = { thresholds: { failure: 11 } }; })).toBe(true);
    expect(bad((x) => { x.links[0].thresholds = { success: 0 }; })).toBe(true);
    expect(bad((x) => { x.links[0].service_user = 'a b'; })).toBe(true);
    expect(bad((x) => { x.links[0].service_user = 'x'.repeat(65); })).toBe(true);
    expect(bad((x) => { x.notifications = { deadman_url: 'http://x.example/p' }; })).toBe(true);
    expect(bad((x) => { (x as unknown as { maintenance: unknown }).maintenance = { windows: [] }; })).toBe(true);
    t.monitoring = { points: ['ctl', 'main'], interval_seconds: 60, thresholds: { failure: 3, success: 2 } };
    t.links[0].service_user = 'cascade-probe';
    t.notifications = { deadman_url: 'https://hc.example/p' };
    t.domains.monitoring = 'mon.example.com';
    expect(check(t).filter((i) => i.rule === 'schema')).toEqual([]);
    t.domains.panel = 'mon.example.com';
    expect(check(t).some((i) => i.rule === 'R6' && i.hint.includes('mon.example.com'))).toBe(true);
  });
  it('старый черновик с notifications.panel_notifications читается, поле отбрасывается', () => {
    const t = parseStoredTopology(JSON.stringify({ ...twoServers(), notifications: { panel_notifications: true, deadman_url: 'https://hc.example/p' } }));
    expect(t.notifications).toEqual({ deadman_url: 'https://hc.example/p' });
    expect(check({ ...twoServers(), notifications: { panel_notifications: true } } as Topology).some((i) => i.rule === 'schema')).toBe(true);
  });
  it('старый черновик с maintenance.windows читается без ошибки', () => {
    const t = parseStoredTopology(JSON.stringify({ ...twoServers(), maintenance: { update_window_minutes: 30, windows: [{}] } }));
    expect(t.maintenance).toEqual({ update_window_minutes: 30 });
    expect(check(t).filter((i) => i.rule === 'schema')).toEqual([]);
  });
  it('старый черновик с notifications.telegram читается без ошибки, поле убирается', () => {
    const t = parseStoredTopology(JSON.stringify({ ...twoServers(), notifications: { telegram: { chat_id: 1 }, deadman_url: 'https://hc.example/p' } }));
    expect(t.notifications).toEqual({ deadman_url: 'https://hc.example/p' });
    expect(check(t).filter((i) => i.rule === 'schema')).toEqual([]);
    const x = twoServers();
    x.notifications = { telegram: { chat_id: 1 } } as never;
    expect(check(x).some((i) => i.rule === 'schema')).toBe(true);
  });
});

describe('validateTopology: расписание бэкапов и тексты схемы', () => {
  const withBackups = (backups: object) => ({ ...singleServer(), backups }) as unknown as Topology;
  it.each(['каждый день', '0 3 * *', '61 * * * *', '0 3 31 2 *'])('неверное расписание "%s"', (schedule) => expect(check(withBackups({ schedule }))).toMatchObject([{ severity: 'error', path: 'backups.schedule', message: expect.stringContaining('Неверное расписание бэкапов') }]));
  it('верное расписание', () => expect(check(withBackups({ schedule: '0 */6 * * *' }))).toEqual([]));
  it('ошибка схемы по-русски', () => {
    const t = { ...singleServer(), maintenance: { update_window_minutes: -5 } } as unknown as Topology;
    expect(check(t)).toMatchObject([{ path: 'maintenance.update_window_minutes', message: expect.stringContaining('не меньше 0') }]);
  });
});

/** Пример: сервер ext1 с внешним ingress и принятой панелью. */
function adoptedTopology(patch: Partial<AdoptedProject> = {}): Topology {
  const t = singleServer();
  t.servers.push({
    id: 'ext1',
    address: '203.0.113.30',
    roles: ['test-node'],
    ingress: 'external',
    adopted: [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-node': { containers: ['remnawave', 'remnawave-db'] } }, ...patch }],
  });
  t.modules['test-node'] = {};
  return t;
}

describe('validateTopology: обязательные параметры принятых ролей', () => {
  const real = loadModules(join(import.meta.dirname, '../../../modules'));
  const topology = (): Topology => {
    const t = singleServer();
    const adopt = (project: string, role: string): AdoptedProject => ({ project, run_directory: `/opt/${project}`, files: ['docker-compose.yml'], level: 'observe', roles: { [role]: { containers: [project] } } });
    t.servers = [
      { id: 'main', address: '203.0.113.30', roles: ['panel', 'bot'], ingress: 'external', adopted: [adopt('remnawave', 'panel'), adopt('bedolaga', 'bot')] },
      { id: 'n1', address: '203.0.113.31', roles: ['node'], adopted: [adopt('remnanode', 'node')] },
    ];
    t.modules = { remnawave: {}, bedolaga: {} };
    return t;
  };
  const schema = (t: Topology) => validateTopology(t, real).filter((i) => i.rule === 'schema').map((i) => i.path);
  it('у принятых ролей не требуются', () => expect(schema(topology())).toEqual([]));
  it('у ролей Orbit требуются, в том числе рядом с принятыми', () => {
    const t = topology();
    t.servers.push({ id: 'n2', address: '203.0.113.32', roles: ['node'] });
    t.servers[0].adopted!.pop();
    expect(schema(t).sort()).toEqual(['modules.bedolaga.config', 'modules.bedolaga.config.bot_token', 'servers[2].role_config.node']);
  });
  it('заданные значения проверяются и у принятых', () => {
    const t = topology();
    t.servers[1].role_config = { node: { config_profile: 'не uuid' } };
    expect(schema(t)).toEqual(['servers[1].role_config.node.config_profile']);
  });
});

describe('validateTopology: роли без контейнера', () => {
  const paths = (t: Topology) => check(t).map((i) => `${i.rule}:${i.path}`);
  const bridge = (patch: Partial<Topology['links'][number]> = {}) => {
    const t = adoptedTopology();
    t.links.push({ id: 'main-ext1', kind: 'cascade', from: t.servers[0].id, to: 'ext1', outbound: 'vless', bridge_port: 443, expected_exit_ip: '203.0.113.30', ...patch });
    return t;
  };
  const r5 = (t: Topology) => paths(t).filter((x) => x.startsWith('R5'));
  it('R5: каскад vless на 443 разрешён при внешнем ingress', () => expect(r5(bridge())).toEqual([]));
  it('R5: 80 для каскада по-прежнему запрещён', () => expect(r5(bridge({ bridge_port: 80 }))).toEqual(['R5:servers[1].roles']));
  it('R5: 443 одновременно у каскада и у роли запрещён', () => {
    const t = bridge();
    t.servers[1].role_config = { 'test-node': { node_port: 443 } };
    expect(r5(t)).toEqual(['R5:servers[1].roles']);
  });

  const withStatic = (list: { role: string; root: string }[]) => {
    const t = adoptedTopology();
    t.servers[1].roles.push('test-sub');
    t.servers[0].roles = t.servers[0].roles.filter((x) => x !== 'test-sub');
    t.servers[1].adopted_static = list;
    return t;
  };
  it('роль, установленная файлами, проходит, в том числе без adopted', () => {
    const t = withStatic([{ role: 'test-sub', root: '/srv/site' }]);
    expect(check(t)).toEqual([]);
    delete t.servers[1].adopted;
    expect(check(t)).toEqual([]);
  });
  it('R4: без внешнего ingress', () => {
    const t = withStatic([{ role: 'test-sub', root: '/srv/site' }]);
    delete t.servers[1].ingress;
    expect(paths(t)).toContain('R4:servers[1].adopted_static[0]');
  });
  it('R1: роли нет, роль без сайта, повтор', () => {
    expect(paths(withStatic([{ role: 'test-panel', root: '/srv/site' }]))).toEqual(['R1:servers[1].adopted_static[0].role']);
    expect(paths(withStatic([{ role: 'test-node', root: '/srv/site' }]))).toContain('R1:servers[1].adopted_static[0].role');
    expect(paths(withStatic([{ role: 'test-sub', root: '/a' }, { role: 'test-sub', root: '/b' }]))).toEqual(['R1:servers[1].adopted_static[1].role']);
  });
  it.each(['srv/site', '/srv/../etc', '/srv/a;id'])('схема отклоняет каталог %s', (root) => {
    expect(check(withStatic([{ role: 'test-sub', root }]))).toMatchObject([{ rule: 'schema' }]);
  });
});

describe('validateTopology: принятые установки', () => {
  const paths = (t: Topology) => check(t).map((i) => `${i.rule}:${i.path}`);

  it('пример топологии проходит', () => {
    const t = singleServer();
    t.servers = [{ id: 'ext1', address: '203.0.113.30', roles: ['test-panel'], ingress: 'external', adopted: [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-panel': { containers: ['remnawave', 'remnawave-db', 'remnawave-redis'] } } }] }];
    t.modules = { 'test-panel': {} };
    t.domains = { panel: 'panel.example.com' };
    expect(check(t)).toEqual([]);
  });
  it('вложенные пути, @ и + в каталоге проходят', () => {
    expect(check(adoptedTopology({ run_directory: '/home/u@h/a+b', files: ['docker-compose.yml', 'deploy/compose.prod.yml'] }))).toEqual([]);
  });

  it.each([
    ['project с заглавной', { project: 'Remna' }],
    ['project с дефисом в начале', { project: '-x' }],
    ['относительный каталог', { run_directory: 'opt/remnawave' }],
    ['.. в каталоге', { run_directory: '/opt/../etc' }],
    ['пробел в каталоге', { run_directory: '/opt/a b' }],
    ['; в каталоге', { run_directory: '/opt/a;id' }],
    ['$( в каталоге', { run_directory: '/opt/$(id)' }],
    ['перевод строки в каталоге', { run_directory: '/opt/a\n' }],
    ['пустой список файлов', { files: [] }],
    ['повтор файла', { files: ['a.yml', 'a.yml'] }],
    ['абсолютный файл', { files: ['/etc/passwd'] }],
    ['.. в файле', { files: ['../a.yml'] }],
    ['пробел в файле', { files: ['a b.yml'] }],
    ['; в файле', { files: ['a.yml;id'] }],
    ['@ в файле', { files: ['a@b.yml'] }],
    ['файл похож на ключ команды', { files: ['-rf'] }],
    ['уровень вне списка', { level: 'full' }],
    ['пустые роли', { roles: {} }],
    ['пустой список контейнеров', { roles: { 'test-node': { containers: [] } } }],
    ['повтор контейнера', { roles: { 'test-node': { containers: ['ab', 'ab'] } } }],
    ['имя контейнера из одного знака', { roles: { 'test-node': { containers: ['a'] } } }],
    ['$ в имени контейнера', { roles: { 'test-node': { containers: ['a$(id)'] } } }],
    ['лишнее поле проекта', { extra: 1 }],
    ['лишнее поле роли', { roles: { 'test-node': { containers: ['ab'], extra: 1 } } }],
  ])('схема отклоняет: %s', (_name, patch) => {
    const issues = check(adoptedTopology(patch as never));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((i) => i.rule === 'schema' && i.path.startsWith('servers[1].adopted[0]'))).toBe(true);
  });

  it('R4: external с ролью ingress', () => {
    const t = adoptedTopology();
    t.servers[1].roles.push('ingress');
    expect(paths(t)).toEqual(['R4:servers[1].ingress']);
  });
  it.each([['нет adopted', undefined], ['пустой adopted', []]])('R4: external без принятой установки (%s)', (_name, adopted) => {
    const t = adoptedTopology();
    t.servers[1].adopted = adopted;
    expect(paths(t)).toEqual(['R4:servers[1].ingress']);
  });
  it('R5: 443 занят ingress и при external', () => {
    const t = adoptedTopology();
    t.servers[1].role_config = { 'test-node': { node_port: 443 } };
    expect(paths(t)).toContain('R5:servers[1].roles');
  });

  it('R1: роли проекта нет на сервере', () => {
    const t = adoptedTopology({ roles: { 'test-panel': { containers: ['ab'] } } });
    expect(paths(t)).toEqual(['R1:servers[1].adopted[0].roles.test-panel']);
  });
  it.each(['controller', 'ingress', 'dummy-agent', 'no-such'])('R1: роль %s принять нельзя', (role) => {
    const t = adoptedTopology({ roles: { [role]: { containers: ['ab'] } } });
    t.servers[1].roles.push(role);
    t.modules['test-dummy'] = {};
    expect(paths(t)).toContain(`R1:servers[1].adopted[0].roles.${role}`);
  });
  it('R1: автоматическую роль принять нельзя', () => {
    const r = fixtureRegistry();
    r.get('test-node')!.roles['test-node'].placement = 'has-backup';
    expect(validateTopology(adoptedTopology(), r).map((i) => i.path)).toContain('servers[1].adopted[0].roles.test-node');
  });

  const second = (patch: Partial<AdoptedProject>) => {
    const t = adoptedTopology();
    t.servers[1].roles.push('dummy-agent', 'test-sub');
    t.domains.subscription = 'sub2.example.com';
    t.servers[0].roles = t.servers[0].roles.filter((x) => x !== 'test-sub');
    t.servers[1].adopted!.push({ project: 'other', run_directory: '/opt/other', files: ['compose.yml'], level: 'observe', roles: { 'test-sub': { containers: ['sub'] } }, ...patch });
    return check(t).filter((i) => i.path.startsWith('servers[1].adopted')).map((i) => `${i.rule}:${i.path}`);
  };
  it('два разных проекта проходят', () => expect(second({})).toEqual([]));
  it('R1: роль в двух проектах', () => expect(second({ roles: { 'test-node': { containers: ['x1'] } } })).toEqual(['R1:servers[1].adopted[1].roles.test-node']));
  it('R6: повтор project', () => expect(second({ project: 'remnawave' })).toEqual(['R6:servers[1].adopted[1].project']));
  it('R6: повтор run_directory, в том числе с косой чертой в конце', () => expect(second({ run_directory: '/opt/remnawave/' })).toEqual(['R6:servers[1].adopted[1].run_directory']));
  it('R6: повтор контейнера', () => expect(second({ roles: { 'test-sub': { containers: ['sub', 'remnawave'] } } })).toEqual(['R6:servers[1].adopted[1].roles.test-sub.containers[1]']));

  it('R1: manage только при одной роли в проекте', () => {
    expect(check(adoptedTopology({ level: 'manage' }))).toEqual([]);
    const t = adoptedTopology({ level: 'manage', roles: { 'test-node': { containers: ['ab'] }, 'test-sub': { containers: ['cd'] } } });
    t.servers[1].roles.push('test-sub');
    t.servers[0].roles = t.servers[0].roles.filter((x) => x !== 'test-sub');
    expect(paths(t)).toEqual(['R1:servers[1].adopted[0].level']);
  });
});

describe('parseStoredTopology: поле version модуля', () => {
  it('вырезается из сохранённого черновика', () => {
    const t = parseStoredTopology(JSON.stringify({ ...twoServers(), modules: { 'test-panel': { version: '1.0.0', auto_update: true } } }));
    expect(t.modules).toEqual({ 'test-panel': { auto_update: true } });
  });
});

describe('тексты замечаний', () => {
  const real = loadModules(join(import.meta.dirname, '../../../modules'));
  it('в исходнике нет кодов правил и путей', () => {
    for (const f of ['validate.ts', '../plan/checks.ts', 'candidate.ts']) expect(sourceProblems(join(import.meta.dirname, f))).toEqual([]);
  });
  it('SSH открыт для всех', () => {
    const t = twoServers();
    t.firewall.per_server = { ru1: { manage: true, ssh: { allow_from: ['0.0.0.0/0'] } } };
    expect(check(t)).toMatchObject([{ message: 'SSH открыт для всех', hint: 'Оставьте вход только по ключу или укажите свой адрес.', server: 'ru1' }]);
  });
  it('название роли берётся из манифеста, имя сервера отдельно', () => {
    const t = singleServer();
    t.servers = [{ id: 'n1', address: '203.0.113.5', roles: ['panel'] }];
    t.modules = {};
    const i = validateTopology(t, real).find((x) => x.path === 'servers[0].roles[0]')!;
    expect(i).toMatchObject({ server: 'n1', message: expect.stringContaining('Панель Remnawave') });
    expect(i.message).not.toContain('n1');
  });
  it('редкие ветки файрвола и точек наблюдения', () => {
    const t = twoServers();
    t.firewall.admin_allow_from = [];
    t.firewall.per_server = { ru1: { manage: true, ssh: { allow_from: ['192.0.2.1'] }, close_published: [{ port: 443, proto: 'tcp' }, { port: 443, proto: 'tcp', allow_from: ['192.0.2.1'] }, { port: 8000, proto: 'tcp', allow_from: ['0.0.0.0/0'] }] }, de1: { close_published: [{ port: 80, proto: 'tcp' }], delete_foreign: ['ufw allow 25'] } };
    t.monitoring = { points: ['main', 'zz'] };
    expect(check(t).length).toBeGreaterThan(4);
  });
});

describe('ошибки формы называют поле', () => {
  const real = loadModules(join(import.meta.dirname, '../../../modules'));
  const messages = (t: Topology, r = real) => validateTopology(t, r).map((i) => i.message).join('\n');
  it('обязательный параметр модуля и роли: название из схемы', () => {
    const t = singleServer();
    t.servers = [{ id: 'n1', address: '203.0.113.5', roles: ['node'] }];
    t.modules = { remnawave: {}, bedolaga: {} };
    const out = messages(t);
    expect(out).toContain('Bedolaga: не заполнено «Telegram ID администраторов».');
    expect(out).toContain('не заполнено «Профиль конфигурации ноды».');
  });
  it('поля топологии: у каждого пропуска своя строка', () => {
    const t = twoServers();
    t.links = [{ id: 'a', from: 'ru1', to: 'de1' } as never];
    const out = validateTopology(t, reg).map((i) => i.message);
    expect(out).toContain('Каскад: не заполнено «порт каскада».');
    expect(out).toContain('Каскад: не заполнено «протокол».');
    expect(new Set(out).size).toBe(out.length);
  });
  it('значение вне формата и лишний ключ из файла', () => {
    const t = twoServers() as Topology & { zzz?: number };
    t.links[0].bridge_port = 0;
    t.zzz = 1;
    const out = messages(t, reg);
    expect(out).toContain('Каскад: «порт каскада» — нужно значение не меньше 1.');
    expect(out).toContain('Лишняя настройка «zzz».');
  });
});
