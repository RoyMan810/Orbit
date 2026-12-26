import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../modules/registry.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { renderChecks } from './checks.ts';

/** Модуль-фикстура: роль a с шаблоном checks, роль b без него; шаблон берётся из файла checks.hbs. */
function setup(template: string, extraTemplate?: string) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-checks-'));
  const dir = join(root, 'tm');
  mkdirSync(dir);
  writeFileSync(join(dir, 'module.yaml'), `id: tm
version: 0.1.0
roles:
  a:
    checks: a.hbs
    firewall:
      - {port: 8443, proto: tcp, from: any}
      - {port: 9000, proto: tcp, from: admin}
  c:
    checks: c.hbs
`);
  writeFileSync(join(dir, 'a.hbs'), template);
  writeFileSync(join(dir, 'c.hbs'), extraTemplate ?? '[]');
  const t: Topology = {
    ...emptyTopology([]),
    servers: [
      { id: 's1', address: '203.0.113.1', roles: ['a', 'c'] },
      { id: 's2', address: '203.0.113.2', roles: ['a'] },
    ],
    modules: { tm: { config: {} } },
  };
  return { t, registry: loadModules(root) };
}

const ONE = `- id: tcp.{{server.id}}
  object: service:{{server.id}}:tm.a
  depends: [server:{{server.id}}]
  title: порт
  endpoint: {url: "tcp://{{server.address}}:8443"}`;

describe('renderChecks', () => {
  it('рендерит по серверу и роли, firewall_ports только from any', () => {
    const { t, registry } = setup(`{{#each firewall_ports}}
- id: p{{port}}.{{../server.id}}
  object: server:{{../server.id}}
  title: t
  endpoint: {url: "{{proto}}://x:{{port}}"}
{{/each}}`);
    const r = renderChecks(t, registry, { s2: { 'tm.a': [{ port: 1234, proto: 'udp', from: 'any' }, { port: 1235, proto: 'tcp', from: 'admin' }] } });
    expect(r.errors).toEqual([]);
    expect(r.checks.map((c) => c.id)).toEqual(['p8443.s1', 'p8443.s2', 'p1234.s2']);
    expect(r.checks[0]).toMatchObject({ module: 'tm', role: 'a', server: 's1', depends: [] });
  });

  it('пустой результат и depends', () => {
    const { t, registry } = setup(ONE);
    const r = renderChecks(t, registry);
    expect(r.errors).toEqual([]);
    expect(r.checks[0]).toMatchObject({ id: 'tcp.s1', depends: ['server:s1'], endpoint: { url: 'tcp://203.0.113.1:8443' } });
  });

  it.each([
    ['плохой id', '- {id: "A_b", object: "server:s", title: t, endpoint: {url: u}}', 'алфавита'],
    ['плохой object', '- {id: a, object: "host:s", title: t, endpoint: {url: u}}', 'object'],
    ['alerts', '- {id: a, object: "server:s", title: t, endpoint: {url: u, alerts: []}}', 'alerts'],
    ['не список', 'id: a', 'списком'],
    ['дубль id', '- {id: a, object: "server:s", title: t, endpoint: {url: u}}\n- {id: a, object: "server:s", title: t, endpoint: {url: u}}', 'повторяется'],
    ['ошибка шаблона', '{{missing.field}}', 'Проверки tm/a'],
  ])('ошибка формы (%s) не роняет остальные роли', (_n, tpl, text) => {
    const { t, registry } = setup(tpl, '- {id: ok.c, object: "server:s1", title: t, endpoint: {url: u}}');
    const r = renderChecks(t, registry);
    expect(r.checks.map((c) => c.id)).toEqual(['ok.c']);
    expect(r.errors[0].message).toContain(text);
    expect(r.errors[0]).toMatchObject({ module: 'tm', role: 'a' });
  });

  it('одинаковый id на разных серверах одной роли допустим, у другой роли нет', () => {
    const { t, registry } = setup('- {id: same, object: "server:s1", title: t, endpoint: {url: u}}', '- {id: same, object: "server:s1", title: t, endpoint: {url: u}}');
    const r = renderChecks(t, registry);
    // роль a на s1 и s2 (одна роль) прошла оба раза; роль c с тем же id отвергнута
    expect(r.checks.filter((c) => c.role === 'a').map((c) => c.server)).toEqual(['s1', 's2']);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatchObject({ role: 'c' });
    expect(r.errors[0].message).toContain('повторяется на сервере s1');
  });

  it('две точки мониторинга (ctl и mon) на многосерверной топологии: id связи совпадают, ошибок нет', () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-checks-'));
    mkdirSync(join(root, 'pt'));
    writeFileSync(join(root, 'pt/module.yaml'), 'id: pt\nversion: 0.1.0\nroles:\n  point:\n    checks: p.hbs\n');
    writeFileSync(join(root, 'pt/p.hbs'), '{{#each links}}\n- {id: "cascade.{{id}}.c2", object: "link:{{id}}", title: C2, endpoint: {url: u}}\n{{/each}}');
    const t: Topology = {
      ...emptyTopology([]),
      servers: ['ctl', 'main', 'node1', 'node2', 'mon'].map((id, i) => ({ id, address: `203.0.113.${i + 1}`, roles: id === 'ctl' || id === 'mon' ? ['point'] : [] })),
      modules: { pt: { config: {} } },
      links: [{ id: 'n1-n2', kind: 'cascade', from: 'node1', to: 'node2', outbound: 'vless', bridge_port: 10444, expected_exit_ip: '203.0.113.4' }],
    };
    const r = renderChecks(t, loadModules(root));
    expect(r.errors).toEqual([]);
    expect(r.checks.map((c) => `${c.server}:${c.id}`)).toEqual(['ctl:cascade.n1-n2.c2', 'mon:cascade.n1-n2.c2']);
  });
});
