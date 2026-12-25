import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { desiredRules } from '../../../server/src/firewall/desired.ts';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { buildContext } from '../../../server/src/render/context.ts';
import { renderRole, renderTemplate, renderTopology } from '../../../server/src/render/render.ts';
import { emptyTopology, type Topology } from '../../../server/src/topology/types.ts';
import { validateTopology } from '../../../server/src/topology/validate.ts';
import { expectGolden } from '../../../server/test/golden.ts';

const modDir = resolve(import.meta.dirname, '..');
const root = mkdtempSync(join(tmpdir(), 'orbit-mon-'));
cpSync(modDir, join(root, 'monitoring-gatus'), { recursive: true });
cpSync(resolve(modDir, '../ingress-nginx'), join(root, 'ingress-nginx'), { recursive: true });
const registry = loadModules(root);

/** Стенд M5: ctl и mon точки наблюдения, node1 -> node2 каскад. */
function topo(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'ctl', address: '203.0.113.10', roles: ['controller', 'ingress', 'monitoring', 'monitoring-ui'], ingress: 'nginx' },
      { id: 'mon', address: '203.0.113.40', roles: ['monitoring'] },
      { id: 'node1', address: '203.0.113.21', roles: [] },
      { id: 'node2', address: '203.0.113.22', roles: [] },
    ],
    modules: { 'ingress-nginx': { config: { cert_mode: 'custom', extra_config: {} } }, 'monitoring-gatus': { config: {} } },
    domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com', monitoring: 'mon.example.com' },
    links: [{ id: 'n1-n2', kind: 'cascade', from: 'node1', to: 'node2', outbound: 'vless', bridge_port: 10444, expected_exit_ip: '203.0.113.22' }],
    monitoring: { points: ['ctl', 'mon'] },
  };
}
const errors = (t: Topology) => validateTopology(t, registry).filter((i) => i.severity === 'error');

describe('monitoring-gatus: golden', () => {
  it('стеки точек и ноды-входа', () => {
    const state = renderTopology(topo(), registry);
    const files: Record<string, string> = {};
    for (const [sid, { stacks }] of Object.entries(state.servers))
      for (const st of stacks.filter((s) => s.module === 'monitoring-gatus')) {
        for (const f of st.files.filter((x) => !x.path.startsWith('probe/'))) files[`${sid}/${st.name}/${f.path}`] = f.contents;
        files[`${sid}/${st.name}/environment.txt`] = `${st.environment}\n`;
      }
    expectGolden(join(modDir, 'test/golden/stand'), files);
  });
});

describe('monitoring-gatus: топология', () => {
  it('топология стенда валидна, в том числе ctl только с ролью monitoring без домена monitoring', () => {
    expect(errors(topo())).toEqual([]);
    const t = topo();
    t.servers[0].roles = ['controller', 'ingress', 'monitoring'];
    delete t.domains.monitoring;
    expect(errors(t)).toEqual([]);
  });
  it('monitoring-ui без monitoring на том же сервере: ошибка R1', () => {
    const t = topo();
    t.servers[0].roles = ['controller', 'ingress', 'monitoring-ui'];
    expect(errors(t).filter((i) => i.rule === 'R1')).toMatchObject([{ path: 'servers[0].roles', message: expect.stringContaining('требует роль "monitoring"') }]);
  });
  it('cascade-probe ставится ядром на ноду-вход связи, а не на выход и не на точку', () => {
    const state = renderTopology(topo(), registry);
    const roles = (id: string) => state.servers[id].stacks.map((s) => s.role);
    expect(roles('node1')).toEqual(['cascade-probe']);
    expect(roles('node2')).toEqual([]);
    expect(roles('mon')).toEqual(['monitoring']);
    expect(roles('ctl')).toContain('monitoring');
  });
  it('вручную cascade-probe не назначить', () => {
    const t = topo();
    t.servers[2].roles = ['cascade-probe'];
    expect(errors(t).some((i) => i.rule === 'R1')).toBe(true);
  });
  it('конфликт портов: проба и точка на одном сервере делят probe_port', () => {
    const t = topo();
    t.servers[2].roles = ['monitoring'];
    expect(errors(t).some((i) => i.rule === 'R5')).toBe(true);
  });
  it('порт Gatus параметр модуля (по умолчанию 8081)', () => {
    const core = (t: Topology) => renderRole(t, registry, 'mon', 'monitoring')!.files.find((f) => f.path === 'config/00-core.yaml')!.contents;
    expect(parse(core(topo())).web).toEqual({ address: '127.0.0.1', port: 8081 });
    const t = topo();
    t.modules['monitoring-gatus'].config = { gatus_port: 9081 };
    expect(parse(core(t)).web.port).toBe(9081);
    expect(registry.validateConfig('monitoring-gatus', { gatus_port: 0 })).not.toEqual([]);
  });
});

describe('monitoring-gatus: файлы', () => {
  const stack = (sid = 'mon', role = 'monitoring') => renderRole(topo(), registry, sid, role)!;
  const file = (st: ReturnType<typeof stack>, p: string) => st.files.find((f) => f.path === p)!.contents;

  it('00-core.yaml: sqlite, приёмник с секретом из env, безопасные плейсхолдеры, skip-invalid-config-update', () => {
    const doc = parse(file(stack(), 'config/00-core.yaml'));
    expect(doc['skip-invalid-config-update']).toBe(true);
    expect(doc.storage.type).toBe('sqlite');
    expect(doc.alerting.custom.url).toBe('https://orbit.example.com/hooks/gatus/mon/${ORBIT_HOOK_GATUS}');
    const body: string = doc.alerting.custom.body;
    expect([...body.matchAll(/\[[A-Z_]+\]/g)].map((m) => m[0]).sort()).toEqual(['[ALERT_DESCRIPTION]', '[ALERT_TRIGGERED_OR_RESOLVED]', '[ENDPOINT_GROUP]', '[ENDPOINT_NAME]']);
    expect(doc.endpoints).toHaveLength(1);
  });
  it('compose Gatus: образ по digest, host-сеть, каталог config целиком', () => {
    const c = parse(file(stack(), 'compose.yaml'));
    expect(c.services.gatus.image).toMatch(/^ghcr\.io\/twin\/gatus:stable@sha256:085ed63d/);
    expect(c.services.gatus.network_mode).toBe('host');
    expect(c.services.gatus.volumes).toContain('./config:/config:ro');
    expect(c.services.gatus.environment).toContain('GATUS_CONFIG_PATH=/config');
  });
  it('проба: image orbit-probe:<12>, pull_policy build, метка с полным sha256 файлов пробы', () => {
    const sha = createHash('sha256');
    for (const f of ['Dockerfile', 'lib.ts', 'probe.ts']) sha.update(readFileSync(join(modDir, 'probe', f))).update('\0');
    const full = sha.digest('hex');
    for (const [sid, role] of [['mon', 'monitoring'], ['node1', 'cascade-probe']]) {
      const probe = parse(file(stack(sid, role), 'compose.yaml')).services.probe;
      expect(probe.image).toBe(`orbit-probe:${full.slice(0, 12)}`);
      expect(probe.pull_policy).toBe('build');
      expect(probe.build.labels['orbit.probe.sha256']).toBe(full);
      expect(probe.image).not.toContain('@');
    }
  });
  it('Dockerfile: базовые образы по digest, Xray копируется из официального образа', () => {
    const d = file(stack(), 'probe/Dockerfile');
    expect(d).toContain('FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818');
    expect(d).toContain('FROM ghcr.io/xtls/xray-core:26.11.9@sha256:9812e382e229e9ed63fd179bf1a4e3fe244c12ff3ae4fd8128745d79c87575ab AS xray');
    expect(d).toContain('COPY --from=xray /usr/local/bin/xray');
    expect(d).not.toMatch(/^FROM (?!\S+@sha256:[0-9a-f]{64}( AS \w+)?$)/m);
  });
  it('исходники пробы не содержат «{{»: их отдаёт Handlebars без изменений', () => {
    for (const f of ['Dockerfile', 'lib.ts', 'probe.ts']) {
      expect(readFileSync(join(modDir, 'probe', f), 'utf8')).not.toContain('{{');
      expect(file(stack(), `probe/${f}`)).toBe(readFileSync(join(modDir, 'probe', f), 'utf8'));
    }
  });
  it('секреты только через env: Variables модуля, в файлах значений нет', () => {
    const st = stack();
    expect(st.environment).toBe('ORBIT_HOOK_GATUS=[[MONITORING_GATUS_HOOK_GATUS]]\nPROBE_TARGETS=[[MONITORING_GATUS_PROBE_TARGETS]]');
    expect(stack('node1', 'cascade-probe').environment).toBe('PROBE_TARGETS=[[MONITORING_GATUS_PROBE_C1_TARGETS]]');
    expect(st.files.map((f) => f.contents).join('\n')).not.toContain('[[');
  });
  it('роль cascade-probe: режим entry, статус на адресе сервера', () => {
    const env = parse(file(stack('node1', 'cascade-probe'), 'compose.yaml')).services.probe.environment as string[];
    expect(env).toContain('PROBE_MODE=entry');
    expect(env).toContain('PROBE_SERVER=node1');
    expect(env).toContain('PROBE_STATUS_HOST=203.0.113.21');
  });
});

describe('monitoring-gatus: ingress и файрвол', () => {
  it('веб Gatus публикуется на domains.monitoring только для администратора (allow + deny all)', () => {
    const sites = renderRole(topo(), registry, 'ctl', 'ingress')!.files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
    const block = sites.split('\nserver {').find((b) => b.includes('server_name mon.example.com;'))!;
    expect(block).toContain('allow 198.51.100.7;');
    expect(block).toContain('deny all;');
    expect(block).toContain('proxy_pass http://127.0.0.1:8081');
  });
  it('без роли monitoring-ui веб Gatus не публикуется', () => {
    const t = topo();
    t.servers[0].roles = ['controller', 'ingress', 'monitoring'];
    expect(renderRole(t, registry, 'ctl', 'ingress')!.files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents).not.toContain('mon.example.com');
  });
  it('правила: порт IP с нод-выходов на точки, статус пробы с точек на ноду-вход', () => {
    const t = topo();
    t.firewall.per_server = { ctl: { manage: true }, mon: { manage: true }, node1: { manage: true } };
    const r = desiredRules(t, registry);
    const pick = (sid: string, port: number) => r[sid].rules.filter((x) => x.port === port).map((x) => x.from).sort();
    expect(pick('ctl', 8083)).toEqual(['203.0.113.22']);
    expect(pick('mon', 8083)).toEqual(['203.0.113.22']);
    expect(pick('node1', 8082)).toEqual(['203.0.113.10', '203.0.113.40']);
    expect(pick('ctl', 8082)).toEqual([]);
  });
});

describe('monitoring-gatus: файл checks', () => {
  const ctx = (t: Topology) => ({
    ...buildContext(t, registry, 'mon', 'monitoring'),
    server_addresses: Object.fromEntries(t.servers.map((s) => [s.id, s.address ?? null])),
  });
  const run = (t: Topology) => parse(renderTemplate(join(modDir, 'templates/checks.yaml.hbs'), ctx(t))) as { id: string; object: string; depends: string[]; title: string; endpoint: { url: string; conditions: string[] } }[];

  it('C1 и C2 по связи: id, object, depends, условия', () => {
    const items = run(topo());
    expect(items.map((i) => i.id)).toEqual(['cascade.n1-n2.c2', 'cascade.n1-n2.c1']);
    for (const i of items) {
      expect(i.id).toMatch(/^[a-z0-9.-]+$/);
      expect(i.object).toBe('link:n1-n2');
      expect(i.depends).toEqual(['server:node1', 'server:node2', ...(i.id.endsWith('c1') ? ['service:node1:monitoring-gatus.cascade-probe'] : [])]);
      expect(Object.keys(i).sort()).toEqual(['depends', 'endpoint', 'id', 'object', 'title']);
      expect(i.endpoint).not.toHaveProperty('alerts');
    }
    expect(items[0].endpoint).toEqual({ url: 'http://127.0.0.1:8082/status', ui: { 'resolve-successful-conditions': true }, conditions: ['[STATUS] == 200', '[BODY].n1-n2.c2.status == any(ok, skipped)'] });
    expect(items[1].endpoint.url).toBe('http://203.0.113.21:8082/status');
    expect(items[1].endpoint.conditions[1]).toBe('[BODY].n1-n2.c1.status == any(ok, skipped)');
  });
  it('C1 и C2 не рендерятся на точке без адреса: они всегда skipped и портят кворум', () => {
    const t = topo();
    delete t.servers[1].address;
    expect(run(t) ?? []).toEqual([]);
  });
  it('у ноды-выхода нет адреса: C1 не создаётся (у пробы нет цели), C2 остаётся', () => {
    const t = topo();
    delete t.servers.find((s) => s.id === t.links[0].to)!.address;
    expect(run(t).map((i) => i.id)).toEqual(['cascade.n1-n2.c2']);
  });
  it('без связей файл это пустой список; без адреса входа C1 не создаётся', () => {
    const t = topo();
    t.links = [];
    expect(run(t)).toEqual([]);
    const u = topo();
    delete u.servers[2].address;
    expect(run(u).map((i) => i.id)).toEqual(['cascade.n1-n2.c2']);
  });
});
