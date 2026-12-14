import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { renderControllerIngress } from '../cli/render-controller-ingress.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { renderTopology } from '../render/render.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { buildPlan, fetchKomodoState } from '../plan/plan.ts';
import { controllerTopology, ensureControllerDraft, type ControllerOptions } from './controller.ts';
import { validateTopology } from './validate.ts';

const modulesDir = resolve(import.meta.dirname, '../../../modules');
const opts: ControllerOptions = { serverName: 'orbit-ctl', orbitDomain: 'orbit.lab.internal', komodoDomain: 'komodo.lab.internal', adminAllow: ['203.0.113.5', '10.0.0.0/8'], certMode: 'acme_http01', acmeEmail: 'a@example.com', acmeServer: 'letsencrypt_test' };

describe('топология контроллера', () => {
  const registry = loadModules(modulesDir);

  it('проходит проверку с настоящим модулем ingress-nginx; admin_allow_from попадает в allow сайтов', () => {
    const t = controllerTopology(opts);
    expect(validateTopology(t, registry).filter((i) => i.severity === 'error')).toEqual([]);
    const sites = renderTopology(t, registry).servers['orbit-ctl'].stacks[0].files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
    expect(sites).toContain('allow 203.0.113.5;');
    expect(sites).toContain('allow 10.0.0.0/8;');
  });

  it('ipv6: false: CLI --no-ipv6 и топология дают один sites.conf без [::]', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli6-'));
    renderControllerIngress(
      ['--out', out, '--orbit-domain', opts.orbitDomain, '--komodo-domain', opts.komodoDomain, '--admin-allow', '203.0.113.5', '--cert-mode', 'custom', '--server-name', 'orbit-ctl', '--no-ipv6'],
      modulesDir,
    );
    const file = renderTopology(controllerTopology({ ...opts, adminAllow: ['203.0.113.5'], certMode: 'custom', ipv6: false }), registry).servers['orbit-ctl'].stacks[0].files.find((f) => f.path === 'conf/conf.d/sites.conf')!.contents;
    expect(file).not.toContain('[::]');
    expect(readFileSync(join(out, 'conf/conf.d/sites.conf'), 'utf8')).toBe(file);
  });

  it('CLI пишет те же файлы, что рендер Orbit (содержимое совпадает байт в байт)', () => {
    const out = mkdtempSync(join(tmpdir(), 'orbit-cli-'));
    const written = renderControllerIngress(
      ['--out', out, '--orbit-domain', opts.orbitDomain, '--komodo-domain', opts.komodoDomain, '--admin-allow', opts.adminAllow.join(','), '--cert-mode', 'acme_http01', '--acme-email', 'a@example.com', '--acme-server', 'letsencrypt_test', '--server-name', 'orbit-ctl'],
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
    expect(() => renderControllerIngress(['--out', out, '--orbit-domain', 'a.example.com', '--komodo-domain', 'b.example.com', '--admin-allow', '1.1.1.1', '--cert-mode', 'x', '--server-name', 's'], modulesDir)).toThrow('--cert-mode');
    expect(existsSync(join(out, 'compose.yaml'))).toBe(false);
  });

  it('план взятия под управление: stack.create и deploy; файлы совпадают с записанными установщиком — после создания план пуст', async () => {
    const t = controllerTopology(opts);
    const k = fakeKomodo();
    const plan = async () => buildPlan({ topology: t, applied: null, registry, komodo: await fetchKomodoState(k.api as never, ['orbit-ctl-ingress']) });
    const first = (await plan()).steps;
    expect(first.find((s) => s.kind === 'stack.create')).toMatchObject({ stack: 'orbit-ctl-ingress', server: 'orbit-ctl' });
    expect(first.find((s) => s.kind === 'stack.create')!.data!.config).toMatchObject({ run_directory: '/opt/orbit/ingress', project_name: 'orbit-ingress', post_deploy: { command: 'sh ./certs.sh issue' } });
    // стек есть в Komodo, файлы на диске совпадают (записаны установщиком), проект запущен, deployed_contents null
    const stack = renderTopology(t, registry).servers['orbit-ctl'].stacks[0];
    k.stacks.set(stack.name, { config: first.find((x) => x.kind === 'stack.create')!.data!.config as Record<string, unknown>, files: new Map(stack.files.map((f) => [f.path, f.contents])), deployed: null, running: true });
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

  it('GET /api/draft при первом обращении отдаёт топологию контроллера с адресами администратора', async () => {
    const config = { ...loadConfig(env), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir, adminAllow: ['198.51.100.7'] };
    const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
    const app = await buildApp(config, openDb(':memory:'), komodo as never, () => ({}) as never);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' }, headers: { origin: 'https://orbit.lab.internal' } });
    const r = await app.inject({ url: '/api/draft', headers: { cookie: `orbit_session=${login.cookies[0].value}` } });
    expect(r.json().issues).toEqual([]);
    expect(r.json().topology).toMatchObject({
      servers: [{ id: 'orbit-ctl', roles: ['controller', 'ingress'], ingress: 'nginx' }],
      domains: { controller: 'orbit.lab.internal', komodo: 'komodo.lab.internal' },
      firewall: { admin_allow_from: ['198.51.100.7'] },
      modules: { 'ingress-nginx': { config: { cert_mode: 'custom' } } },
    });
    await app.close();
  });
});
