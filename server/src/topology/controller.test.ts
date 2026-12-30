import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.ts';
import { renderControllerGatus } from '../cli/render-controller-gatus.ts';
import { renderControllerIngress } from '../cli/render-controller-ingress.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { renderTopology } from '../render/render.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { buildPlan, fetchKomodoState } from '../plan/plan.ts';
import { controllerOptions, controllerTopology, ensureControllerDraft, type ControllerOptions } from './controller.ts';
import { validateTopology } from './validate.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';

const modulesDir = resolve(import.meta.dirname, '../../../modules');
const registry = loadModules(modulesDir);
const opts = { serverName: 'orbit-ctl', orbitDomain: 'orbit.lab.internal', komodoDomain: 'komodo.lab.internal', certMode: 'acme_http01', acmeEmail: 'a@example.com', acmeServer: 'letsencrypt_test' } satisfies ControllerOptions;

describe('топология контроллера', () => {


  it('проходит проверку с настоящим модулем ingress-nginx; admin_allow_from попадает в allow сайтов', () => {
    const t = controllerTopology({ ...opts, adminAllow: ['203.0.113.5', '10.0.0.0/8'] });
    expect(validateTopology(t, registry).filter((i) => i.severity === 'error')).toEqual([]);
    const sites = renderTopology(t, registry).servers['orbit-ctl'].stacks[0].files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
    expect(sites).toContain('allow 203.0.113.5;');
    expect(sites).toContain('allow 10.0.0.0/8;');
  });

  it('один домен: ключа komodo нет, проверка проходит, агенты идут через сайт Orbit; со вторым доменом он остаётся', () => {
    const t = controllerTopology({ ...opts, komodoDomain: undefined });
    expect(t.domains).toEqual({ controller: 'orbit.lab.internal' });
    expect(controllerTopology(opts).domains.komodo).toBe('komodo.lab.internal');
    expect(validateTopology(t, registry).filter((i) => i.severity === 'error')).toEqual([]);
    const sites = renderTopology(t, registry).servers['orbit-ctl'].stacks[0].files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
    expect(sites).toContain('proxy_pass http://127.0.0.1:9120/ws/periphery;');
    expect(sites.match(/127\.0\.0\.1:9120/g)).toHaveLength(1);
    expect(sites.match(/^\s+server_name [^_]/gm)).toHaveLength(1);
  });

  it('CLI без --komodo-domain пишет те же файлы, что рендер Orbit', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli-one-'));
    const one = { ...opts, komodoDomain: undefined, acmeEmail: undefined, certMode: 'custom' as const };
    renderControllerIngress(['--out', out, '--orbit-domain', opts.orbitDomain, '--cert-mode', 'custom', '--server-name', 'orbit-ctl'], modulesDir);
    renderControllerGatus(['--out', join(out, 'gatus'), '--orbit-domain', opts.orbitDomain, '--server-name', 'orbit-ctl'], { ORBIT_HOOK_GATUS: 'x'.repeat(20) }, modulesDir);
    const ingress = renderTopology(controllerTopology(one), registry).servers['orbit-ctl'].stacks.find((s) => s.role === 'ingress')!;
    for (const f of ingress.files) expect(readFileSync(join(out, f.path), 'utf8')).toBe(f.contents);
  });

  it('ipv6: false: CLI --no-ipv6 и топология дают один sites.conf без [::]', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli6-'));
    renderControllerIngress(
      ['--out', out, '--orbit-domain', opts.orbitDomain, '--komodo-domain', opts.komodoDomain, '--cert-mode', 'custom', '--server-name', 'orbit-ctl', '--no-ipv6'],
      modulesDir,
    );
    const file = renderTopology(controllerTopology({ ...opts, certMode: 'custom', ipv6: false }), registry).servers['orbit-ctl'].stacks[0].files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
    expect(file).not.toContain('[::]');
    expect(readFileSync(join(out, 'conf/conf.d/sites.conf'), 'utf8')).toBe(file);
  });

  it('CLI пишет те же файлы, что рендер Orbit (содержимое совпадает байт в байт)', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli-'));
    const written = renderControllerIngress(
      ['--out', out, '--orbit-domain', opts.orbitDomain, '--komodo-domain', opts.komodoDomain, '--cert-mode', 'acme_http01', '--acme-email', 'a@example.com', '--acme-server', 'letsencrypt_test', '--server-name', 'orbit-ctl'],
      modulesDir,
    );
    const stack = renderTopology(controllerTopology(opts), registry).servers['orbit-ctl'].stacks[0];
    expect(written.sort()).toEqual(stack.files.map((f) => f.path).sort());
    for (const f of stack.files) expect(readFileSync(join(out, f.path), 'utf8')).toBe(f.contents);
    expect(readFileSync(join(out, 'certs.sh'), 'utf8')).toContain("ACME_SERVER='letsencrypt_test'");
  });

  it('CLI: нет обязательного аргумента или режим неверен — ошибка, файлов нет', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli-'));
    expect(() => renderControllerIngress(['--out', out], modulesDir)).toThrow('--orbit-domain');
    expect(() => renderControllerIngress(['--out', out, '--orbit-domain', 'a.example.com', '--komodo-domain', 'b.example.com', '--cert-mode', 'x', '--server-name', 's'], modulesDir)).toThrow('--cert-mode');
    expect(existsSync(join(out, 'compose.yaml'))).toBe(false);
  });

  it('Gatus контроллера: CLI пишет файлы стека monitoring и .env с секретом; в .env нет [[...]], цели пусты', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli-gatus-'));
    const args = ['--out', out, '--orbit-domain', opts.orbitDomain, '--komodo-domain', opts.komodoDomain, '--server-name', 'orbit-ctl'];
    const hook = 'a'.repeat(16) + 'B-c_d';
    const written = renderControllerGatus(args, { ORBIT_HOOK_GATUS: hook }, modulesDir);
    const stack = renderTopology(controllerTopology(opts), registry).servers['orbit-ctl'].stacks.find((s) => s.role === 'monitoring')!;
    expect(written.sort()).toEqual([...stack.files.map((f) => f.path), '.env'].sort());
    for (const f of stack.files) expect(readFileSync(join(out, f.path), 'utf8')).toBe(f.contents);
    expect(readFileSync(join(out, '.env'), 'utf8')).toBe(`ORBIT_HOOK_GATUS=${hook}\nPROBE_TARGETS=W10=\n`);
    expect(readFileSync(join(out, 'config/00-core.yaml'), 'utf8')).toContain('https://orbit.lab.internal/hooks/gatus/orbit-ctl/${ORBIT_HOOK_GATUS}');
    expect(stack.run_directory).toBe('/opt/orbit/gatus');
  });

  it('Gatus контроллера: без секрета или с негодным секретом ошибка, файлов нет', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli-gatus-'));
    const args = ['--out', out, '--orbit-domain', opts.orbitDomain, '--komodo-domain', opts.komodoDomain, '--server-name', 'orbit-ctl'];
    expect(() => renderControllerGatus(args, {}, modulesDir)).toThrow('ORBIT_HOOK_GATUS');
    expect(() => renderControllerGatus(args, { ORBIT_HOOK_GATUS: 'short' }, modulesDir)).toThrow('ORBIT_HOOK_GATUS');
    expect(() => renderControllerGatus(['--out', out], { ORBIT_HOOK_GATUS: 'x'.repeat(20) }, modulesDir)).toThrow('--orbit-domain');
    expect(existsSync(join(out, '.env'))).toBe(false);
  });

  it('план взятия под управление: stack.create и deploy; файлы совпадают с записанными установщиком — после создания план пуст', async () => {
    const t = controllerTopology(opts);
    const k = fakeKomodo();
    const plan = async () => buildPlan({ topology: t, applied: null, registry, komodo: await fetchKomodoState(k.api as never, ['orbit-ctl-ingress', 'orbit-ctl-monitoring']) });
    const first = (await plan()).steps;
    expect(first.find((s) => s.kind === 'stack.create')).toMatchObject({ stack: 'orbit-ctl-ingress', server: 'orbit-ctl' });
    expect(first.find((s) => s.kind === 'stack.create')!.data!.config).toMatchObject({ run_directory: '/opt/orbit/ingress', project_name: 'orbit-ingress', post_deploy: { command: 'sh ./certs.sh issue' } });
    // стек есть в Komodo, файлы на диске совпадают (записаны установщиком), проект запущен, deployed_contents null
    for (const stack of renderTopology(t, registry).servers['orbit-ctl'].stacks)
      k.stacks.set(stack.name, { config: first.find((x) => x.kind === 'stack.create' && x.stack === stack.name)!.data!.config as Record<string, unknown>, files: new Map(stack.files.map((f) => [f.path, f.contents])), deployed: null, running: true });
    const steps = (await plan()).steps.map((s) => s.kind);
    expect(steps).not.toContain('file.write');
    expect(steps).not.toContain('stack.deploy');
  });
});

describe('черновик контроллера', () => {
  const env = { KOMODO_URL: 'https://komodo.lab.internal', ORBIT_DOMAIN: 'orbit.lab.internal', ORBIT_CONTROLLER_SERVER: 'orbit-ctl', ORBIT_CERT_MODE: 'custom' };

  it('создаётся один раз и только если нет ни черновика, ни применённого', () => {
    const db = openDb(':memory:');
    expect(ensureControllerDraft(db, null)).toBe(false);
    expect(ensureControllerDraft(db, { ...opts, certMode: 'custom' })).toBe(true);
    expect(ensureControllerDraft(db, opts)).toBe(false);
    expect(db.prepare('SELECT author, summary FROM revisions').all()).toEqual([{ author: 'setup', summary: expect.stringContaining('черновик топологии контроллера') }]);
    const db2 = openDb(':memory:');
    db2.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', '{}', 'a', 'x')").run();
    expect(ensureControllerDraft(db2, opts)).toBe(false);
  });

  it('controllerOptions: домен Komodo только если он отличается от домена Orbit', () => {
    expect(controllerOptions(loadConfig(env))?.komodoDomain).toBe('komodo.lab.internal');
    expect(controllerOptions(loadConfig({ ...env, KOMODO_URL: 'http://127.0.0.1:9120', KOMODO_PUBLIC_URL: 'https://orbit.lab.internal' }))?.komodoDomain).toBeUndefined();
  });

  it('стереть домен Komodo нельзя, если агенты подключены к нему; с одним доменом он не нужен', async () => {
    const put = async (e: Record<string, string>, domains: Record<string, string> = {}) => {
      const app = await buildApp({ ...loadConfig(e), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir }, openDb(':memory:'), komodoStub() as never, () => ({}) as never);
      const cookie = await loginCookie(app, 'admin', { origin: 'https://orbit.lab.internal' });
      const headers = { cookie, origin: 'https://orbit.lab.internal' };
      const payload = controllerTopology({ ...opts, certMode: 'custom', komodoDomain: undefined });
      Object.assign(payload.domains, domains);
      const saved = await app.inject({ method: 'PUT', url: '/api/draft', headers, payload });
      const checked = await app.inject({ method: 'POST', url: '/api/draft/validate', headers, payload });
      await app.close();
      return { code: saved.statusCode, issues: checked.json().issues as unknown[] };
    };
    expect(await put(env)).toMatchObject({ code: 422, issues: [{ rule: 'R6', severity: 'error', path: 'domains.komodo' }] });
    const one = { ...env, KOMODO_URL: 'http://127.0.0.1:9120', KOMODO_PUBLIC_URL: 'https://orbit.lab.internal' };
    expect(await put(one)).toEqual({ code: 200, issues: [] });
    // другой домен вместо установочного: вход и агенты остались бы на прежнем
    expect(await put(one, { controller: 'typo.lab.internal' })).toMatchObject({ code: 422, issues: [{ rule: 'R6', severity: 'error', path: 'domains.controller' }] });
    expect(await put(env, { komodo: 'typo.lab.internal' })).toMatchObject({ code: 422, issues: [{ rule: 'R6', severity: 'error', path: 'domains.komodo' }] });
    expect(await put(env, { controller: 'Orbit.lab.internal', komodo: 'komodo.lab.internal' })).toEqual({ code: 200, issues: [] });
  });

  it('GET /api/draft при первом обращении отдаёт топологию контроллера без адресов администратора', async () => {
    const config = { ...loadConfig(env), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir };
    const komodo = komodoStub();
    const app = await buildApp(config, openDb(':memory:'), komodo as never, () => ({}) as never);
    const login = await loginCookie(app, 'admin', { origin: 'https://orbit.lab.internal' });
    const r = await app.inject({ url: '/api/draft', headers: { cookie: login } });
    expect(r.json().issues).toEqual([]);
    expect(r.json().topology).toMatchObject({
      servers: [{ id: 'orbit-ctl', roles: ['controller', 'ingress', 'monitoring'], ingress: 'nginx' }],
      domains: { controller: 'orbit.lab.internal', komodo: 'komodo.lab.internal' },
      firewall: { admin_allow_from: [] },
      modules: { 'ingress-nginx': { config: { cert_mode: 'custom' } }, 'monitoring-gatus': {} },
    });
    await app.close();
  });
});

describe('веб Gatus без своего входа', () => {
  it.each(['nginx', 'caddy'] as const)('%s: при пустом списке закрыт, Orbit открыт; предупреждение о закрытом сайте', (type) => {
    const t = controllerTopology({ ...opts, certMode: 'custom' });
    t.servers[0].roles.push('monitoring-ui');
    t.domains.monitoring = 'status.lab.internal';
    if (type === 'caddy') {
      t.servers[0].ingress = 'caddy';
      delete t.modules['ingress-nginx'];
      t.modules['ingress-caddy'] = { config: { cert_mode: 'custom' } };
    }
    const issues = validateTopology(t, registry);
    expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(issues).toMatchObject([{ rule: 'R6', severity: 'warning', path: 'domains.monitoring' }]);
    const sites = renderTopology(t, registry).servers['orbit-ctl'].stacks.find((s) => s.role === 'ingress')!.files.find((f) => /sites\.conf|Caddyfile/.test(f.path))!.contents;
    const of = (d: string) => (type === 'nginx' ? sites.split('\nserver {').find((b) => b.includes(`server_name ${d};`))! : sites.slice(sites.indexOf(`\n${d} {`)).split('\n}\n')[0]);
    const closed = type === 'nginx' ? 'deny all;' : 'respond 403';
    expect(of('status.lab.internal')).toContain(closed);
    expect(of('status.lab.internal')).not.toMatch(/^\s*allow /m);
    expect(of('orbit.lab.internal')).not.toContain(closed);
  });
});
