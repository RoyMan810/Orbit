import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { renderRole, renderTopology } from '../../../server/src/render/render.ts';
import { validateTopology } from '../../../server/src/topology/validate.ts';
import { expectGolden } from '../../../server/test/golden.ts';
import { topologyFixtures } from '../../../server/test/topology-fixtures.ts';
import type { Topology } from '../../../server/src/topology/types.ts';

const modDir = resolve(import.meta.dirname, '..');
// реестр: настоящий ingress-caddy плюс модули-фикстуры (панель, подписка, нода, кабинет)
const root = mkdtempSync(join(tmpdir(), 'orbit-ingress-caddy-'));
cpSync(modDir, join(root, 'ingress-caddy'), { recursive: true });
for (const m of ['test-panel', 'test-sub', 'test-node', 'test-cabinet']) cpSync(resolve(modDir, '../../server/test/fixtures/modules', m), join(root, m), { recursive: true });
const registry = loadModules(root);

function withCaddy(t: Topology, config: Record<string, unknown> = { cert_mode: 'acme' }): Topology {
  for (const s of t.servers) if (s.ingress) s.ingress = 'caddy';
  t.modules['ingress-caddy'] = { config };
  return t;
}
const caddyfile = (t: Topology, server = 'main') => renderRole(t, registry, server, 'ingress')!.files.find((f) => f.path === 'conf/Caddyfile')!.contents;
const t1 = (config?: Record<string, unknown>) => withCaddy(topologyFixtures.t1(), config);
/** Блок сайта по домену (от «домен {» до закрывающей скобки в начале строки). */
const block = (s: string, d: string) => new RegExp(`^${d.replaceAll('.', '\\.')} \\{\\n[\\s\\S]*?\\n\\}`, 'm').exec(s)![0];

describe('ingress-caddy golden', () => {
  for (const [name, make] of Object.entries(topologyFixtures)) {
    it(`фикстура ${name}`, () => {
      const state = renderTopology(withCaddy(make()), registry);
      const files: Record<string, string> = {};
      for (const [sid, { stacks }] of Object.entries(state.servers))
        for (const st of stacks.filter((s) => s.module === 'ingress-caddy')) for (const f of st.files) files[`${sid}/${st.name}/${f.path}`] = f.contents;
      expectGolden(join(modDir, 'test/golden', name), files);
    });
  }
  it('режим custom и allow (golden)', () => {
    const t = t1({ cert_mode: 'custom' });
    t.firewall.admin_allow_from = ['198.51.100.7', '2001:db8::/32'];
    expectGolden(join(modDir, 'test/golden/custom'), { Caddyfile: caddyfile(t) });
  });
  it('маршруты по путям (golden)', () => {
    const t = t1();
    t.servers[0].roles.push('test-cabinet', 'test-cabinet-api');
    t.modules['test-cabinet'] = {};
    t.domains.cabinet = 'cabinet.example.com';
    expectGolden(join(modDir, 'test/golden/routes'), { Caddyfile: caddyfile(t) });
  });
});

describe('ingress-caddy', () => {
  it('глобальный блок: unix-сокет, grace_period, без HTTP/3, порт 80 abort', () => {
    const s = caddyfile(t1());
    expect(s).toContain('admin unix//run/caddy/admin.sock');
    expect(s).toContain('grace_period 10s');
    expect(s).toContain('protocols h1 h2');
    expect(s).toContain('auto_https disable_redirects');
    expect(s).toMatch(/http:\/\/ \{\n {4}abort\n\}/);
  });
  it('acme: email и acme_ca (production и staging), без tls у сайтов', () => {
    const prod = caddyfile(t1({ cert_mode: 'acme', acme_email: 'a@example.com' }));
    expect(prod).toContain('email a@example.com');
    expect(prod).toContain('acme_ca https://acme-v02.api.letsencrypt.org/directory');
    expect(prod).not.toContain('tls ');
    expect(caddyfile(t1({ cert_mode: 'acme', acme_ca: 'letsencrypt_test' }))).toContain('acme_ca https://acme-staging-v02.api.letsencrypt.org/directory');
    expect(caddyfile(t1({ cert_mode: 'acme' }))).not.toContain('email ');
  });
  it('custom: tls из общего каталога на каждом сайте, без email и acme_ca', () => {
    const s = caddyfile(t1({ cert_mode: 'custom', acme_email: 'a@example.com' }));
    expect(s.match(/tls \/certs\//g)).toHaveLength(4);
    expect(block(s, 'panel.example.com')).toContain('tls /certs/panel.example.com/fullchain.pem /certs/panel.example.com/privkey.pem');
    expect(s).not.toContain('acme_ca');
    expect(s).not.toContain('email ');
  });
  it('allow: только сайты контроллера; Komodo пускает агентов и loopback', () => {
    const s = caddyfile(t1());
    const denied = ['komodo.example.com', 'orbit.example.com', 'panel.example.com', 'sub.example.com'].filter((d) => block(s, d).includes('@denied'));
    expect(denied).toEqual(['komodo.example.com', 'orbit.example.com']);
    expect(block(s, 'komodo.example.com')).toMatch(/handle \/ws\/periphery\* \{\n\s+reverse_proxy[\s\S]*?\n\s+handle \{\n\s+@denied not remote_ip 198\.51\.100\.7 127\.0\.0\.1 ::1\n\s+respond @denied 403/);
    expect(block(s, 'orbit.example.com')).toContain('@denied not remote_ip 198.51.100.7 203.0.113.11\n');
    expect(block(s, 'orbit.example.com')).not.toContain('127.0.0.1 ::1');
  });
  it('пустой admin_allow_from: Orbit открыт всем, Komodo закрыт (golden)', () => {
    const t = t1();
    t.firewall.admin_allow_from = [];
    const s = caddyfile(t);
    expect(block(s, 'orbit.example.com')).not.toMatch(/respond|@denied/);
    expect(block(s, 'orbit.example.com')).toContain('reverse_proxy');
    expect(block(s, 'komodo.example.com')).toContain('@denied not remote_ip 127.0.0.1 ::1');
    expectGolden(join(modDir, 'test/golden/open'), { Caddyfile: s });
  });
  it('агенты Komodo на домене Orbit: точный путь без guard и при списке администратора', () => {
    const t = t1();
    t.firewall.admin_allow_from = ['203.0.113.7'];
    const b = block(caddyfile(t), 'orbit.example.com');
    expect(b).toMatch(/path \/ws\/periphery\n\s+expression `\{http\.request\.uri\.path\} == "\/ws\/periphery"`\n\s+\}\n\s+handle @port0 \{\n\s+rewrite \* \/ws\/periphery\n\s+reverse_proxy http:\/\/127\.0\.0\.1:9120 \{/);
    expect(b.match(/127\.0\.0\.1:9120/g)).toHaveLength(1);
    expect(b.indexOf('@port0')).toBeLessThan(b.indexOf('@denied'));
  });
  it('open_paths: /hooks/ без guard и фильтр журнала request>uri', () => {
    const b = block(caddyfile(t1()), 'orbit.example.com');
    expect(b).toMatch(/@open0 \{\n\s+path \/hooks\/\*\n\s+expression `\{http\.request\.uri\.path\}\.startsWith\("\/hooks\/"\)`\n\s+\}\n\s+handle @open0 \{\n\s+reverse_proxy http:\/\/127\.0\.0\.1:8080/);
    // журнал ошибок идёт в журнал по умолчанию: секрет скрыт и в глобальном фильтре
    expect(caddyfile(t1()).split('request>uri regexp ^(/hooks/).* ${1}***')).toHaveLength(3);
    expect(b).toContain('request>uri regexp ^(/hooks/).* ${1}***');
    expect(block(caddyfile(t1()), 'panel.example.com')).not.toContain('log {');
  });
  it('заголовки прокси и stream_close_delay только у ws', () => {
    const s = caddyfile(t1());
    expect(block(s, 'panel.example.com')).toContain('header_up X-Real-IP {remote_host}');
    expect(block(s, 'panel.example.com')).toContain('header_up X-Forwarded-Port 443');
    expect(block(s, 'panel.example.com')).not.toContain('stream_close_delay');
    expect(block(s, 'komodo.example.com')).toContain('stream_close_delay 5m');
  });
  it('маршруты: длинные пути раньше, handle_path только со срезанием, общий handle последним', () => {
    const t = t1();
    t.servers[0].roles.push('test-cabinet', 'test-cabinet-api');
    t.modules['test-cabinet'] = {};
    t.domains.cabinet = 'cabinet.example.com';
    const b = block(caddyfile(t), 'cabinet.example.com');
    const order = [b.indexOf('handle /api/v2/*'), b.indexOf('handle_path /api/*'), b.search(/handle \{/)];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(block(caddyfile(t1()), 'panel.example.com')).not.toContain('/api/');
  });
  it('стек: порты, каталоги, образ по digest, тома, reload без scheduled_reload', () => {
    const m = registry.get('ingress-caddy')!.roles.ingress;
    expect(m.stack!.run_directory).toBe('/opt/orbit/ingress-caddy');
    expect(m.stack!.scheduled_reload).toBeUndefined();
    const r = m.stack!.reload!.host_command!;
    expect(r.indexOf('caddy validate')).toBeGreaterThan(-1);
    expect(r.indexOf('caddy validate')).toBeLessThan(r.indexOf('caddy reload'));
    expect(r).toContain('--address unix//run/caddy/admin.sock --force');
    const compose = renderRole(t1(), registry, 'main', 'ingress')!.files[0].contents;
    expect(compose).toMatch(/image: caddy:2\.11\.9@sha256:[0-9a-f]{64}/);
    for (const v of ['./data:/data', './conf:/etc/caddy', './run:/run/caddy', '/opt/orbit/ingress/certs:/certs:ro']) expect(compose).toContain(v);
    expect(compose).toContain('network_mode: host');
  });
  it('схема: DNS-01 и чужой acme_ca отклоняются, опасный email отклоняется, extra_config не вводится', () => {
    for (const bad of [{ cert_mode: 'acme_dns01' }, { acme_ca: 'zerossl' }, { acme_email: 'a@example.com }\nx' }, { extra_config: {} }]) expect(registry.validateConfig('ingress-caddy', bad)).not.toEqual([]);
    expect(registry.validateConfig('ingress-caddy', { cert_mode: 'acme', acme_email: 'a@example.com', acme_ca: 'letsencrypt_test' })).toEqual([]);
  });
  it('R4: тип ingress caddy находит модуль ingress-caddy', () => {
    expect(validateTopology(t1(), registry).filter((i) => i.rule === 'R4')).toEqual([]);
  });
});

describe('ingress-caddy: свой сертификат из формы', () => {
  const chain = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n';
  const custom = () =>
    t1({ cert_mode: 'custom', custom_certs: { 'a.example.com': { fullchain: chain, key: { $secret: 'set', rev: 1 } }, 'b.example.com': { fullchain: chain } } });
  const cmd = () => renderRole(custom(), registry, 'main', 'ingress')!.pre_deploy;
  it('golden: pre_deploy', () => {
    expectGolden(join(modDir, 'test/golden/custom-certs'), { pre_deploy: cmd() + '\n' });
  });
  it('ключ только ссылкой [[VARIABLE]], общий каталог, umask 077, домен без ключа не трогается', () => {
    const c = cmd();
    expect(c).toContain('[[INGRESS_CADDY_CUSTOM_CERTS_A_EXAMPLE_COM_KEY]]');
    expect(c).toContain("mkdir -p /opt/orbit/ingress/certs/'a.example.com'");
    expect(c).toContain('umask 077');
    expect(c).not.toContain('b.example.com');
    expect(c).toContain(Buffer.from(chain).toString('base64'));
  });
  it('без custom_certs pre_deploy: true', () => {
    expect(renderRole(t1(), registry, 'main', 'ingress')!.pre_deploy).toBe('true');
  });
  it('схема: custom_certs только при custom', () => {
    const c = { 'a.example.com': { fullchain: chain, key: '-----BEGIN PRIVATE KEY-----' } };
    expect(registry.validateConfig('ingress-caddy', { cert_mode: 'custom', custom_certs: c })).toEqual([]);
    expect(registry.validateConfig('ingress-caddy', { cert_mode: 'acme', custom_certs: c }).length).toBeGreaterThan(0);
    expect(registry.validateConfig('ingress-caddy', { cert_mode: 'custom', custom_certs: { 'a.example.com': { fullchain: chain } } }).map((e) => e.keyword)).toContain('required');
    expect(registry.validateConfig('ingress-caddy', { cert_mode: 'custom', custom_certs: { 'A.example.com': c['a.example.com'] } }).length).toBeGreaterThan(0);
    expect(registry.validateConfig('ingress-caddy', { cert_mode: 'custom', custom_certs: { '../x': { fullchain: chain } } }).length).toBeGreaterThan(0);
  });
});
