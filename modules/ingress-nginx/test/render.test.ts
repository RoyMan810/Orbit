import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { buildPlan } from '../../../server/src/plan/plan.ts';
import { renderRole, renderTopology } from '../../../server/src/render/render.ts';
import { expectGolden } from '../../../server/test/golden.ts';
import { topologyFixtures } from '../../../server/test/topology-fixtures.ts';
import type { Topology } from '../../../server/src/topology/types.ts';

const modDir = resolve(import.meta.dirname, '..');
// реестр: настоящий ingress-nginx плюс модули-фикстуры (панель, подписка, нода)
const root = mkdtempSync(join(tmpdir(), 'orbit-ingress-'));
cpSync(modDir, join(root, 'ingress-nginx'), { recursive: true });
for (const m of ['test-panel', 'test-sub', 'test-node', 'test-cabinet']) cpSync(resolve(modDir, '../../server/test/fixtures/modules', m), join(root, m), { recursive: true });
const registry = loadModules(root);

function withNginx(t: Topology, config: Record<string, unknown> = { cert_mode: 'acme_http01', extra_config: {} }): Topology {
  for (const s of t.servers) if (s.ingress) s.ingress = 'nginx';
  t.modules['ingress-nginx'] = { config };
  return t;
}
const site = (t: Topology, server = 'main') => renderRole(t, registry, server, 'ingress')!.files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
const certs = (config: Record<string, unknown>, t = withNginx(topologyFixtures.t1(), config)) => renderRole(t, registry, 'main', 'ingress')!.files.find((f) => f.path === 'certs.sh')!.contents;
const cfg = (mode: string, extra: Record<string, unknown> = {}) => ({ cert_mode: mode, extra_config: {}, ...extra });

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

describe('ingress-nginx: маршруты по путям', () => {
  const cabinet = () => {
    const t = withNginx(topologyFixtures.t1());
    t.servers[0].roles.push('test-cabinet', 'test-cabinet-api');
    t.modules['test-cabinet'] = {};
    t.domains.cabinet = 'cabinet.example.com';
    return t;
  };
  it('golden: location по путям перед location /, со срезанием префикса и без', () => {
    expectGolden(join(modDir, 'test/golden/routes'), { 'sites.conf': site(cabinet()) });
  });
  it('сайты без routes не получают лишних location', () => {
    expect(site(withNginx(topologyFixtures.t1()))).not.toMatch(/location \/api\/(?!backup\/)/); // /api/backup/ — открытый путь контроллера, не маршрут
  });
});

describe('ingress-nginx', () => {
  const t1 = () => withNginx(topologyFixtures.t1());
  it('allow/deny только у сайтов контроллера, Komodo пускает агентов и loopback, но не адреса серверов', () => {
    const s = site(t1());
    const komodo = s.split('\nserver {').find((x) => x.includes('server_name komodo.example.com;'))!;
    const orbit = s.split('\nserver {').find((x) => x.includes('server_name orbit.example.com;'))!;
    for (const srv of t1().servers.filter((x) => x.address)) {
      expect(orbit).toContain(`allow ${srv.address};`);
      expect(komodo).not.toContain(`allow ${srv.address};`);
    }
    const blocks = s.split('\nserver {').slice(1);
    const withDeny = blocks.filter((b) => b.includes('deny all;')).map((b) => /server_name (\S+);/.exec(b)?.[1]);
    expect(withDeny).toEqual(['komodo.example.com', 'orbit.example.com']);
    expect(s).toContain('location /ws/periphery {\n        allow all;');
    expect(s).toContain('allow 127.0.0.1;');
  });
  it('заглушка на 443 всегда; порт 80 только при acme_http01', () => {
    expect(site(t1())).toContain('ssl_reject_handshake on;');
    expect(site(t1())).toContain('listen 80 default_server;');
    for (const mode of ['custom']) {
      const s = site(withNginx(topologyFixtures.t1(), { cert_mode: mode, extra_config: {} }));
      expect(s).not.toContain('listen 80');
      expect(s).toContain('ssl_reject_handshake on;');
    }
  });
  it('acme в compose только при acme_*', () => {
    const compose = (mode: string) => renderRole(withNginx(topologyFixtures.t1(), { cert_mode: mode, extra_config: {} }), registry, 'main', 'ingress')!.files[0].contents;
    expect(compose('acme_http01')).toContain('acme.sh');
    expect(compose('custom')).not.toContain('orbit-acme');
    expect(compose('custom')).not.toContain('docker.sock');
  });
  it('extra_config попадает в server-блок своего домена', () => {
    const s = site(withNginx(topologyFixtures.t1(), { cert_mode: 'custom', extra_config: { 'panel.example.com': 'client_max_body_size 50m;' } }));
    expect(s).toMatch(/server_name panel\.example\.com;[\s\S]*?client_max_body_size 50m;[\s\S]*?\n}/);
    expect(s.match(/client_max_body_size 50m/g)).toHaveLength(1);
  });
  it('пустой admin_allow_from: Orbit открыт всем, Komodo закрыт (golden)', () => {
    const t = t1();
    t.firewall.admin_allow_from = [];
    const blocks = site(t).split('\nserver {').slice(1);
    const of = (d: string) => blocks.find((x) => x.includes(`server_name ${d};`))!;
    expect(of('orbit.example.com')).not.toContain('deny all;');
    expect(of('orbit.example.com')).toContain('access_log /var/log/nginx/access.log orbit_masked_');
    expect(of('komodo.example.com')).toContain('deny all;');
    expect(of('komodo.example.com').replace(/allow (127\.0\.0\.1|::1|all);/g, '')).not.toMatch(/allow /);
    expectGolden(join(modDir, 'test/golden/open'), { 'sites.conf': site(t) });
  });
  it('агенты Komodo на домене Orbit: точный путь открыт всем и при списке администратора, остальное закрыто', () => {
    const t = withNginx(topologyFixtures.t1());
    t.firewall.admin_allow_from = ['203.0.113.7'];
    const orbit = site(t).split('\nserver {').find((x) => x.includes('server_name orbit.example.com;'))!;
    expect(orbit).toContain('deny all;');
    expect(orbit).toMatch(/location = \/ws\/periphery \{\n\s+allow all;/);
    // путь в proxy_pass: в Core уходит нормализованный адрес, а не сырой с ..%2F
    expect(orbit).toContain('proxy_pass http://127.0.0.1:9120/ws/periphery;');
    expect(orbit).toMatch(/location = \/ws\/periphery \{[^}]*proxy_set_header Upgrade \$http_upgrade;/);
    expect(orbit.match(/127\.0\.0\.1:9120/g)).toHaveLength(1);
  });
  it('open_paths: /hooks/ без allow/deny, путь маскируется в журнале; allow = админ + IP серверов без дублей', () => {
    const t = withNginx(topologyFixtures.t2());
    t.servers[1].address = 'host.example.com';
    t.firewall.admin_allow_from = ['203.0.113.10', '198.51.100.7'];
    const s = site(t);
    const orbit = s.split('\nserver {').find((x) => x.includes('server_name orbit.example.com;'))!;
    expect(orbit.match(/allow 203\.0\.113\.10;/g)).toHaveLength(1);
    expect(orbit).not.toContain('host.example.com');
    expect(orbit).toMatch(/location \/hooks\/ \{\n\s+allow all;/);
    expect(orbit).toContain('access_log /var/log/nginx/access.log orbit_masked_');
    expect(s).toMatch(/~\^\(\?<open_prefix>\/hooks\/\)\.\* "\$\{open_prefix\}\*\*\*";/);
    expect(s).not.toMatch(/log_format [^\n]*"\$request"/);
  });
  it('extra_config не попадает в сайты контроллера; фигурные скобки запрещены схемой', () => {
    const s = site(withNginx(topologyFixtures.t1(), { cert_mode: 'custom', extra_config: { 'orbit.example.com': 'allow all;' } }));
    const orbit = s.split('\nserver {').find((x) => x.includes('server_name orbit.example.com;'))!;
    expect(orbit.replace(/location (?:\/(?:hooks|api\/backup)\/|= \/ws\/periphery) \{[\s\S]*?\n {4}\}/g, '')).not.toContain('allow all');
    expect(registry.validateConfig('ingress-nginx', { extra_config: { 'a.example.com': 'location / { }' } })).not.toEqual([]);
    expect(registry.validateConfig('ingress-nginx', { extra_config: { 'a.example.com': 'client_max_body_size 5m;' } })).toEqual([]);
    // домены сайтов строчные: с заглавными настройка молча не действовала бы
    expect(registry.validateConfig('ingress-nginx', { extra_config: { 'A.example.com': 'client_max_body_size 5m;' } })).not.toEqual([]);
  });
  it('команды стека постоянны: смена доменов и cert_mode не меняет pre_deploy, post_deploy и reload', () => {
    const st = (t: Topology) => renderRole(t, registry, 'main', 'ingress')!;
    const a = st(withNginx(topologyFixtures.t1(), cfg('acme_http01')));
    const t = withNginx(topologyFixtures.t1(), cfg('custom'));
    t.domains.panel = 'p2.example.com';
    const b = st(t);
    expect([a.pre_deploy, a.post_deploy]).toEqual(['sh ./certs.sh prepare', 'sh ./certs.sh issue']);
    expect([b.pre_deploy, b.post_deploy]).toEqual([a.pre_deploy, a.post_deploy]);
    expect(registry.get('ingress-nginx')!.roles.ingress.stack!.reload).toEqual({ host_command: 'sh ./certs.sh reload' });
  });

  it('certs.sh: домены в кавычках внутри файла, образ как у acme в compose, при custom заглушки нет', () => {
    const c = certs(cfg('acme_http01', { acme_email: 'a@example.com' }));
    for (const d of ['komodo.example.com', 'orbit.example.com', 'panel.example.com', 'sub.example.com']) expect(c).toContain(`'${d}' `);
    expect(c).toContain('MODE=\'acme_http01\'');
    expect(c).toContain("ACME_EMAIL='a@example.com'");
    expect(c).toContain("ACME_SERVER='letsencrypt'\n");
    expect(c).toContain('-days 1');
    const compose = renderRole(withNginx(topologyFixtures.t1()), registry, 'main', 'ingress')!.files[0].contents;
    expect(c).toContain(`'${/image: (ghcr\.io\/acmesh-official\S+)/.exec(compose)![1]}'`);
    expect(certs(cfg('custom'))).toContain("MODE='custom'");
  });

  it('ipv6: false убирает listen [::], по умолчанию true', () => {
    expect(site(t1())).toContain('listen [::]:443 ssl;');
    const off = site(withNginx(topologyFixtures.t1(), { cert_mode: 'acme_http01', ipv6: false, extra_config: {} }));
    expect(off).not.toContain('[::]');
    expect(off).toContain('listen 443 ssl;');
    expect(off).toContain('listen 80 default_server;');
  });
  it('acme_dns01 отклоняется проверкой конфигурации', () => {
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'acme_dns01' })).not.toEqual([]);
  });

  it('acme_server: staging через config, значение вне enum отклоняется', () => {
    expect(certs(cfg('acme_http01', { acme_server: 'letsencrypt_test' }))).toContain("ACME_SERVER='letsencrypt_test'");
    expect(registry.validateConfig('ingress-nginx', { acme_server: 'zerossl' })).not.toEqual([]);
  });

  it('домен с кавычкой экранируется для shell', () => {
    const t = withNginx(topologyFixtures.t1());
    t.domains.panel = "a'b.example.com";
    expect(certs(cfg('acme_http01'), t)).toContain("'a'\\''b.example.com'");
  });
});

// Поведение certs.sh с поддельным docker: порядок вызовов и метка .orbit-reloaded
const hasSh = spawnSync('sh', ['-c', 'true']).status === 0;
// запуск sh на Windows под полной нагрузкой прогона дольше 5 с по умолчанию
describe.skipIf(!hasSh)('certs.sh с поддельным docker', { timeout: 30_000 }, () => {
  const setup = (config: Record<string, unknown>, dockerBody = 'exit 0') => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-certs-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${dir.replaceAll('\\', '/')}/calls.log"\n${dockerBody}\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'certs.sh'), certs(config));
    const run = (mode: string) =>
      spawnSync('sh', ['./certs.sh', mode], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
    const calls = () => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n') : []);
    return { dir, run, calls };
  };

  it('reload-if-renewed: метки нет — перезагрузка и метка; сертификат не новее — ничего; новее — перезагрузка', () => {
    const { dir, run, calls } = setup(cfg('custom'));
    mkdirSync(join(dir, 'certs/a.example.com'), { recursive: true });
    writeFileSync(join(dir, 'certs/a.example.com/fullchain.pem'), 'x');
    expect(run('reload-if-renewed').stdout).toContain('reloaded');
    expect(existsSync(join(dir, '.orbit-reloaded'))).toBe(true);
    expect(calls().map((c) => c.replace(/^docker compose -p orbit-ingress exec -T nginx nginx -c \S+ /, ''))).toEqual(['-t', '-s reload']);
    // сертификат старше метки
    utimesSync(join(dir, 'certs/a.example.com/fullchain.pem'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(run('reload-if-renewed').stdout).toContain('unchanged');
    expect(calls()).toHaveLength(2);
    // продление: сертификат новее метки
    utimesSync(join(dir, '.orbit-reloaded'), new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
    utimesSync(join(dir, 'certs/a.example.com/fullchain.pem'), new Date(), new Date());
    expect(run('reload-if-renewed').stdout).toContain('reloaded');
    expect(calls()).toHaveLength(4);
  });

  it('отказ nginx -t: код не 0, метка не ставится', () => {
    const { dir, run } = setup(cfg('custom'), 'exit 1');
    expect(run('reload').status).not.toBe(0);
    expect(existsSync(join(dir, '.orbit-reloaded'))).toBe(false);
  });

  it('issue: отказ nginx -t после выпуска — код не 0, метка не ставится', () => {
    const t = setup(cfg('acme_http01', { acme_email: 'a@example.com' }), 'case "$*" in *"nginx.conf -t") exit 1;; esac');
    expect(t.run('issue').status).not.toBe(0);
    expect(t.calls().some((c) => c.includes('-s reload'))).toBe(false);
    expect(existsSync(join(t.dir, '.orbit-reloaded'))).toBe(false);
  });

  it('prepare при acme: самоподписанная пара только для доменов без сертификата; при custom docker не вызывается', () => {
    const acme = setup(cfg('acme_http01', { acme_email: 'a@example.com' }));
    mkdirSync(join(acme.dir, 'certs/komodo.example.com'), { recursive: true });
    writeFileSync(join(acme.dir, 'certs/komodo.example.com/fullchain.pem'), 'x');
    writeFileSync(join(acme.dir, 'certs/komodo.example.com/privkey.pem'), 'x');
    expect(acme.run('prepare').status).toBe(0);
    const runs = acme.calls().filter((c) => c.includes('--entrypoint openssl'));
    expect(runs).toHaveLength(3);
    expect(runs.some((c) => c.includes('CN=komodo.example.com'))).toBe(false);
    const custom = setup(cfg('custom'));
    expect(custom.run('prepare').status).toBe(0);
    expect(custom.calls()).toEqual([]);
  });

  it('issue при acme: регистрация, выпуск и установка по каждому домену, затем reload; код 2 не ошибка, код 1 — ошибка', () => {
    const ok = setup(cfg('acme_http01', { acme_email: 'a@example.com', acme_server: 'letsencrypt_test' }), 'case "$*" in *--issue*) exit 2;; esac');
    const r = ok.run('issue');
    expect(r.status).toBe(0);
    const c = ok.calls();
    expect(c[0]).toContain("acme.sh --register-account -m a@example.com --server letsencrypt_test");
    expect(c.filter((x) => x.includes('--install-cert --ecc -d'))).toHaveLength(4);
    expect(c.at(-1)).toContain('-s reload');
    const bad = setup(cfg('acme_http01', { acme_email: 'a@example.com' }), 'case "$*" in *--issue*) exit 1;; esac');
    expect(bad.run('issue').status).not.toBe(0);
    expect(bad.calls().some((x) => x.includes('--install-cert'))).toBe(false);
    expect(setup(cfg('custom')).run('issue').status).toBe(0);
  });

  it('reload: сбой выпуска не роняет шаг (код 0), nginx перезагружен; сбой nginx -t роняет', () => {
    const t = setup(cfg('acme_http01', { acme_email: 'a@example.com' }), 'case "$*" in *--issue*) exit 1;; esac');
    const r = t.run('reload');
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('предупреждение');
    expect(existsSync(join(t.dir, '.orbit-reloaded'))).toBe(true);
  });

  it('issue: аккаунт регистрируется один раз; маркер .acme-server: нет или другой сервер -> --force, совпадает -> без --force', () => {
    const t = setup(cfg('acme_http01', { acme_email: 'a@example.com' }));
    expect(t.run('issue').status).toBe(0);
    expect(t.calls().filter((c) => c.includes('--register-account'))).toHaveLength(1);
    expect(t.calls().filter((c) => c.includes('--issue')).every((c) => c.includes('--force'))).toBe(true);
    expect(readFileSync(join(t.dir, 'certs/panel.example.com/.acme-server'), 'utf8').trim()).toBe('letsencrypt');
    writeFileSync(join(t.dir, 'calls.log'), '');
    expect(t.run('issue').status).toBe(0);
    expect(t.calls().filter((c) => c.includes('--register-account'))).toHaveLength(0);
    expect(t.calls().filter((c) => c.includes('--issue')).some((c) => c.includes('--force'))).toBe(false);
    // смена CA: маркер отличается
    writeFileSync(join(t.dir, 'certs.sh'), certs(cfg('acme_http01', { acme_email: 'a@example.com', acme_server: 'letsencrypt_test' })));
    writeFileSync(join(t.dir, 'calls.log'), '');
    t.run('issue');
    expect(t.calls().filter((c) => c.includes('--issue')).every((c) => c.includes('--force'))).toBe(true);
  });

  it('issue-missing: домены с актуальной отметкой пропускаются, без работы reload не вызывается', () => {
    const t = setup(cfg('acme_http01', { acme_email: 'a@example.com' }));
    t.run('issue');
    writeFileSync(join(t.dir, 'calls.log'), '');
    expect(t.run('issue-missing').status).toBe(0);
    expect(t.calls().filter(Boolean)).toEqual([]);
    rmSync(join(t.dir, 'certs/panel.example.com/.acme-server'));
    t.run('issue-missing');
    expect(t.calls().filter((c) => c.includes('--issue'))).toHaveLength(1);
  });
});

describe('ingress-nginx: свой сертификат из формы', () => {
  const chain = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----\n';
  const KEY = 'PRIVATE-KEY-PLAINTEXT';
  const custom = () =>
    withNginx(topologyFixtures.t1(), {
      cert_mode: 'custom',
      extra_config: {},
      custom_certs: { 'a.example.com': { fullchain: chain, key: { $secret: 'set', rev: 1 } }, 'b.example.com': { fullchain: chain } },
    });
  const stack = () => renderRole(custom(), registry, 'main', 'ingress')!;
  it('golden: pre_deploy и certs.sh', () => {
    const st = stack();
    expectGolden(join(modDir, 'test/golden/custom-certs'), { pre_deploy: st.pre_deploy + '\n', 'certs.sh': st.files.find((f) => f.path === 'certs.sh')!.contents });
  });
  it('pre_deploy пишет пару во временные файлы и переименовывает после обоих декодирований', () => {
    const cmd = stack().pre_deploy;
    expect(cmd.indexOf('.privkey.pem.new &&')).toBeGreaterThan(cmd.indexOf('> .fullchain.pem.new'));
    expect(cmd.indexOf('mv .fullchain.pem.new fullchain.pem')).toBeGreaterThan(cmd.indexOf('> .privkey.pem.new'));
    expect(cmd).toContain('rm -f .fullchain.pem.new .privkey.pem.new');
  });
  it('ключ только ссылкой [[VARIABLE]]; домен без маркера не перезаписывается; prepare остаётся последним', () => {
    const cmd = stack().pre_deploy;
    expect(cmd).toContain('[[INGRESS_NGINX_CUSTOM_CERTS_A_EXAMPLE_COM_KEY]]');
    expect(cmd).not.toContain(KEY);
    expect(cmd).not.toContain('b.example.com');
    expect(cmd).toContain('umask 077');
    expect(cmd.endsWith('&& sh ./certs.sh prepare')).toBe(true);
    expect(cmd).toContain(Buffer.from(chain).toString('base64'));
  });
  it('порядок доменов в форме команду не меняет (импорт того же экспорта: план пуст)', () => {
    const one = (d: string) => [d, { fullchain: '-----BEGIN CERTIFICATE-----\nQQ==\n-----END CERTIFICATE-----\n', key: { $secret: 'set', rev: 1 } }];
    const pre = (...d: string[]) => renderRole(withNginx(topologyFixtures.t1(), { cert_mode: 'custom', extra_config: {}, custom_certs: Object.fromEntries(d.map(one)) }), registry, 'main', 'ingress')!.pre_deploy;
    expect(JSON.stringify(pre('b.example.com', 'a.example.com'))).toContain('a.example.com');
    expect(pre('b.example.com', 'a.example.com')).toEqual(pre('a.example.com', 'b.example.com'));
  });

  it('без custom_certs pre_deploy прежний', () => {
    expect(renderRole(withNginx(topologyFixtures.t1()), registry, 'main', 'ingress')!.pre_deploy).toBe('sh ./certs.sh prepare');
  });
  it('смена сертификата: деплой стека и reload без перезапуска ingress', () => {
    const topo = (fullchain: string, rev: number) =>
      withNginx(topologyFixtures.t1(), { cert_mode: 'custom', extra_config: {}, custom_certs: { 'a.example.com': { fullchain, key: { $secret: 'set', rev } } } });
    const first = buildPlan({ topology: topo(chain, 1), applied: null, registry, komodo: { stacks: {}, variables: [] } });
    const compose = first.steps.find((x) => x.id === 'main-ingress:file.write:compose.yaml')!.data!.contents as string;
    const files = renderRole(topo(chain, 1), registry, 'main', 'ingress')!.files;
    const stack = {
      config: first.steps.find((x) => x.id === 'main-ingress:stack.create')!.data!.config as never,
      info: { remote_contents: files.map((f) => ({ path: f.path, contents: f.contents })), deployed_contents: [{ path: 'compose.yaml', contents: compose }] },
      running: true,
    };
    const next = (t: Topology, applied: Topology | null) => buildPlan({ topology: t, applied, registry, komodo: { stacks: { 'main-ingress': stack }, variables: [] } }).steps.filter((x) => x.stack === 'main-ingress');
    const check = (steps: ReturnType<typeof next>) => {
      const d = steps.find((x) => x.kind === 'stack.deploy')!;
      expect(d.restarts).toEqual([]);
      expect(d.dangerous).toBe(false);
      expect(d.data).toEqual({ force: true });
      expect(steps.some((x) => x.kind === 'reload')).toBe(true);
    };
    expect(next(topo(chain, 1), topo(chain, 1)).filter((x) => x.kind !== 'hook')).toEqual([]);
    const newChain = chain.replace('MIIBfake', 'MIIBnew');
    const byChain = next(topo(newChain, 1), topo(chain, 1));
    expect(byChain.some((x) => x.kind === 'stack.update')).toBe(true);
    check(byChain);
    check(next(topo(chain, 2), topo(chain, 1)));
  });
  it('схема: custom_certs только при custom, домен-ключ без путей, PEM по pattern', () => {
    const c = { 'a.example.com': { fullchain: chain, key: '-----BEGIN PRIVATE KEY-----' } };
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'custom', custom_certs: c })).toEqual([]);
    // домен без ключа (ни значения, ни маркера) не пропускается молча
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'custom', custom_certs: { 'a.example.com': { fullchain: chain } } }).map((e) => e.keyword)).toContain('required');
    // имена доменов только в нижнем регистре: иначе A.example.com и a.example.com дали бы одну Variable
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'custom', custom_certs: { 'A.example.com': c['a.example.com'] } }).length).toBeGreaterThan(0);
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'acme_http01', custom_certs: c }).length).toBeGreaterThan(0);
    expect(registry.validateConfig('ingress-nginx', { custom_certs: c }).length).toBeGreaterThan(0);
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'custom', custom_certs: { '../x': { fullchain: chain } } }).length).toBeGreaterThan(0);
    expect(registry.validateConfig('ingress-nginx', { cert_mode: 'custom', custom_certs: { 'a.example.com': { fullchain: 'не PEM' } } }).length).toBeGreaterThan(0);
  });
});
