import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { renderRole, renderTopology } from '../../../server/src/render/render.ts';
import { expectGolden } from '../../../server/test/golden.ts';
import { topologyFixtures } from '../../../server/test/topology-fixtures.ts';
import type { Topology } from '../../../server/src/topology/types.ts';

const modDir = resolve(import.meta.dirname, '..');
// реестр: настоящий ingress-nginx плюс модули-фикстуры (панель, подписка, нода)
const root = mkdtempSync(join(tmpdir(), 'orbit-ingress-'));
cpSync(modDir, join(root, 'ingress-nginx'), { recursive: true });
for (const m of ['test-panel', 'test-sub', 'test-node']) cpSync(resolve(modDir, '../../server/test/fixtures/modules', m), join(root, m), { recursive: true });
const registry = loadModules(root);

function withNginx(t: Topology, config: Record<string, unknown> = { cert_mode: 'acme_http01', extra_config: {} }): Topology {
  for (const s of t.servers) if (s.ingress) s.ingress = 'nginx';
  t.modules['ingress-nginx'] = { config };
  return t;
}
const site = (t: Topology, server = 'main') => renderRole(t, registry, server, 'ingress')!.files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;

describe('ingress-nginx golden', () => {
  for (const [name, make] of Object.entries(topologyFixtures)) {
    it(`фикстура ${name}`, () => {
      const state = renderTopology(withNginx(make()), registry);
      const files: Record<string, string> = {};
      for (const [sid, { stacks }] of Object.entries(state.servers))
        for (const st of stacks.filter((s) => s.module === 'ingress-nginx'))
          for (const f of st.files) files[`${sid}/${st.name}/${f.path}`] = f.contents;
      expectGolden(join(modDir, 'test/golden', name), files);
    });
  }
});

describe('ingress-nginx', () => {
  const t1 = () => withNginx(topologyFixtures.t1());
  it('allow/deny только у сайтов контроллера, Komodo пускает агентов и loopback', () => {
    const s = site(t1());
    const blocks = s.split('\nserver {').slice(1);
    const withDeny = blocks.filter((b) => b.includes('deny all;')).map((b) => /server_name (\S+);/.exec(b)?.[1]);
    expect(withDeny).toEqual(['komodo.example.com', 'orbit.example.com']);
    expect(s).toContain('location /ws/periphery {\n        allow all;');
    expect(s).toContain('allow 127.0.0.1;');
  });
  it('заглушка на 443 всегда; порт 80 только при acme_http01', () => {
    expect(site(t1())).toContain('ssl_reject_handshake on;');
    expect(site(t1())).toContain('listen 80 default_server;');
    for (const mode of ['acme_dns01', 'custom']) {
      const s = site(withNginx(topologyFixtures.t1(), { cert_mode: mode, extra_config: {} }));
      expect(s).not.toContain('listen 80');
      expect(s).toContain('ssl_reject_handshake on;');
    }
  });
  it('acme в compose только при acme_*', () => {
    const compose = (mode: string) => renderRole(withNginx(topologyFixtures.t1(), { cert_mode: mode, extra_config: {} }), registry, 'main', 'ingress')!.files[0].contents;
    expect(compose('acme_http01')).toContain('acme.sh');
    expect(compose('acme_dns01')).toContain('acme.sh');
    expect(compose('custom')).not.toContain('orbit-acme');
    expect(compose('custom')).not.toContain('docker.sock');
  });
  it('extra_config попадает в server-блок своего домена', () => {
    const s = site(withNginx(topologyFixtures.t1(), { cert_mode: 'custom', extra_config: { 'panel.example.com': 'client_max_body_size 50m;' } }));
    expect(s).toMatch(/server_name panel\.example\.com;[\s\S]*?client_max_body_size 50m;[\s\S]*?\n}/);
    expect(s.match(/client_max_body_size/g)).toHaveLength(1);
  });
  it('B1: пустой admin_allow_from: сайты контроллера закрыты (deny all), а не открыты', () => {
    const t = t1();
    t.firewall.admin_allow_from = [];
    const blocks = site(t).split('\nserver {').slice(1);
    for (const d of ['komodo.example.com', 'orbit.example.com']) {
      const b = blocks.find((x) => x.includes(`server_name ${d};`))!;
      expect(b).toContain('deny all;');
      expect(b.replace(/allow (127\.0\.0\.1|::1|all);/g, '')).not.toMatch(/allow /);
    }
  });
  it('I9: extra_config не попадает в сайты контроллера; фигурные скобки запрещены схемой', () => {
    const s = site(withNginx(topologyFixtures.t1(), { cert_mode: 'custom', extra_config: { 'orbit.example.com': 'allow all;' } }));
    const orbit = s.split('\nserver {').find((x) => x.includes('server_name orbit.example.com;'))!;
    expect(orbit).not.toContain('allow all');
    expect(registry.validateConfig('ingress-nginx', { extra_config: { 'a.example.com': 'location / { }' } })).not.toEqual([]);
    expect(registry.validateConfig('ingress-nginx', { extra_config: { 'a.example.com': 'client_max_body_size 5m;' } })).toEqual([]);
  });
  it('B4: pre_deploy подкладывает самоподписанную пару только при acme_*, домены в кавычках', () => {
    const cmd = (mode: string) => renderRole(withNginx(topologyFixtures.t1(), { cert_mode: mode, extra_config: {} }), registry, 'main', 'ingress')!.pre_deploy;
    const c = cmd('acme_http01');
    expect(c).not.toContain('\n');
    for (const d of ['komodo.example.com', 'orbit.example.com', 'panel.example.com', 'sub.example.com']) expect(c).toContain(`d='${d}';`);
    expect(c).toContain('docker run --rm --entrypoint openssl');
    expect(c).toContain('-days 1');
    expect(cmd('acme_dns01')).toContain('openssl');
    expect(cmd('custom')).toBe('');
    // образ тот же, что у acme в compose
    const compose = renderRole(withNginx(topologyFixtures.t1()), registry, 'main', 'ingress')!.files[0].contents;
    const image = /image: (ghcr\.io\/acmesh-official\S+)/.exec(compose)![1];
    expect(c).toContain(image);
  });
});
