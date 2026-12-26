import { describe, expect, it } from 'vitest';
import { fixtureRegistry, singleServer, twoServers } from '../../test/topology-fixtures.ts';
import { loadModules } from '../modules/registry.ts';
import { resolve } from 'node:path';
import { buildCandidate, type CandidateInput } from './candidate.ts';
import type { AdoptedProject, Topology } from './types.ts';

const registry = fixtureRegistry();
const none = { modules: {}, adopted: {} };
const run = (target: Topology, draft: Topology, extra: Partial<CandidateInput> = {}) =>
  buildCandidate({ target, draft, applied: draft, versions: none, current: none, registry, variables: [], ...extra });
const panel: AdoptedProject = { project: 'old', run_directory: '/opt/old', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-panel': { containers: ['old'] } } };

describe('кандидат отката', () => {
  it('возвращает прежнюю топологию', () => {
    const before = singleServer();
    const draft = singleServer();
    draft.domains.panel = 'new.example.com';
    const c = run(before, draft);
    expect(c.topology).toEqual(before);
    expect(c.errors).toEqual([]);
    expect(c.warnings).toEqual([]);
  });

  it('черновик отличается от применённой: предупреждение', () => {
    const draft = singleServer();
    draft.domains.panel = 'x.example.com';
    expect(run(singleServer(), draft, { applied: singleServer() }).warnings[0]).toContain('будут потеряны');
  });

  it('доступ администратора остаётся нынешним', () => {
    const old = twoServers();
    old.firewall = { admin_allow_from: ['192.0.2.1'], ssh: { port: 2200 }, per_server: { main: { manage: true, ssh: { port: 2201 }, close_published: [{ port: 8080, proto: 'tcp', allow_from: ['192.0.2.1'] }] } } };
    const draft = twoServers();
    draft.firewall = { admin_allow_from: ['198.51.100.7'], per_server: { main: { ssh: { port: 22022 }, close_published: [{ port: 8080, proto: 'tcp', allow_from: ['198.51.100.9'] }] } } };
    expect(run(old, draft).topology.firewall).toEqual({ admin_allow_from: ['198.51.100.7'], per_server: { main: { manage: true, ssh: { port: 22022 }, close_published: [{ port: 8080, proto: 'tcp', allow_from: ['198.51.100.9'] }] } } });
  });

  it.each([
    [{ per_server: { sub: { ssh: { port: 2222, allow_from: ['192.0.2.9'] } } }, ssh: { port: 2200 } }, 2222],
    [{ ssh: { port: 2200 } }, 2200],
    [{}, 22],
  ])('новому серверу записывается порт SSH ревизии (%#)', (fw, port) => {
    const old = twoServers();
    old.firewall = { admin_allow_from: ['192.0.2.1'], ...fw };
    expect(run(old, singleServer()).topology.firewall.per_server).toEqual({ sub: { ssh: { port } } });
  });

  it('принятая установка не меняется, даже если сервера в ревизии не было', () => {
    const draft = singleServer();
    draft.servers.push({ id: 'legacy', address: '203.0.113.50', roles: ['test-panel'], adopted: [panel], ingress: 'external' });
    draft.domains.panel = 'legacy.example.com';
    const old = singleServer();
    old.servers[0].roles = ['controller', 'ingress', 'test-sub'];
    const c = run(old, draft);
    expect(c.topology.servers.find((s) => s.id === 'legacy')).toEqual(draft.servers[1]);
    expect(c.topology.domains.panel).toBe('legacy.example.com');
    expect(c.topology.modules['test-panel']).toBeDefined();
    expect(c.errors).toEqual([]);
  });

  it('раздел модуля с принятой ролью и файрвол сервера не из ревизии берутся из черновика; модуль назван в предупреждении', () => {
    const draft = singleServer();
    draft.servers.push({ id: 'legacy', address: '203.0.113.50', roles: ['test-panel'], adopted: [panel], ingress: 'external' });
    draft.modules['test-panel'] = { auto_update: true };
    draft.firewall.per_server = { legacy: { manage: true, ssh: { port: 2222 }, close_published: [{ port: 8080, proto: 'tcp' }] } };
    const old = singleServer();
    old.servers[0].roles = ['controller', 'ingress', 'test-sub'];
    const c = run(old, draft);
    expect(c.topology.modules['test-panel']).toEqual({ auto_update: true });
    expect(c.warnings.join()).toContain('модуля test-panel');
    expect(c.topology.firewall.per_server).toEqual(draft.firewall.per_server);
  });

  it('домены интерфейсов контроллера остаются нынешними', () => {
    const draft = singleServer();
    draft.domains.controller = 'orbit.new.example.com';
    draft.domains.komodo = 'komodo.new.example.com';
    expect(run(singleServer(), draft).topology.domains).toMatchObject({ controller: 'orbit.new.example.com', komodo: 'komodo.new.example.com' });
    const reg = loadModules(resolve(import.meta.dirname, '../../../modules'));
    const gatus = (domain: string) => { const t = singleServer(); t.servers[0].roles = ['controller', 'ingress', 'monitoring', 'monitoring-ui']; t.domains.monitoring = domain; return t; };
    expect(run(gatus('old.example.com'), gatus('new.example.com'), { registry: reg }).topology.domains.monitoring).toBe('new.example.com');
  });

  it('адрес Orbit сменился: настройка ingress остаётся нынешней с предупреждением; адрес прежний: откатывается', () => {
    const at = (domain: string, auto_update: boolean) => { const t = singleServer(); t.domains.controller = domain; t.modules['ingress-test'] = { auto_update }; return t; };
    const moved = run(at('old.example.com', true), at('new.example.com', false));
    expect(moved.topology.modules['ingress-test']).toEqual({ auto_update: false });
    expect(moved.warnings.join()).toContain('модуля ingress-test');
    const same = run(at('a.example.com', true), at('a.example.com', false));
    expect(same.topology.modules['ingress-test']).toEqual({ auto_update: true });
    expect(same.warnings).toEqual([]);
  });

  it('свой сертификат сменили после ревизии: цепочка берётся вместе с ключом', () => {
    const at = (chain: string, rev: number) => { const t = singleServer(); t.modules['test-secret'] = { config: { certs: { 'panel.example.com': { chain, key: { $secret: 'set', rev } } } } }; return t; };
    expect(run(at('старая', 1), at('новая', 2)).topology.modules['test-secret']).toEqual(at('новая', 2).modules['test-secret']);
    expect(run(at('старая', 1), at('правка', 1)).topology.modules['test-secret']).toEqual(at('старая', 1).modules['test-secret']);
  });

  it('роль сейчас принята, а в ревизии её ставил Orbit: ошибка', () => {
    const draft = singleServer();
    draft.servers[0].adopted = [panel];
    expect(run(singleServer(), draft).errors.map((e) => e.message).join()).toContain('сейчас принята');
  });

  it('разница версий', () => {
    const v = (tag: string) => ({ modules: { m: { img: { tag, digest: `sha256:${tag}` } } }, adopted: {} });
    expect(run(singleServer(), singleServer(), { versions: v('1'), current: v('2') }).versions).toEqual([{ module: 'm', image: 'img', revision: { tag: '1', digest: 'sha256:1' }, current: { tag: '2', digest: 'sha256:2' } }]);
  });

  it('секреты: rev из черновика; без маркера и Variable в список для ввода', () => {
    const reg = loadModules(resolve(import.meta.dirname, '../../test/fixtures/modules'));
    const id = reg.list().find((m) => { const s = reg.configSchema(m.id); return s && JSON.stringify(s).includes('writeOnly'); })!.id;
    const field = Object.entries((reg.configSchema(id) as { properties: Record<string, { writeOnly?: boolean }> }).properties).find(([, s]) => s.writeOnly)![0];
    const with_ = (rev?: number) => { const t = singleServer(); t.modules[id] = { config: rev ? { [field]: { $secret: 'set', rev } } : {} }; return t; };
    const marker = (c: ReturnType<typeof run>) => (c.topology.modules[id].config as Record<string, unknown>)[field];
    expect(marker(run(with_(1), with_(2), { registry: reg }))).toEqual({ $secret: 'set', rev: 2 });
    const lost = run(with_(1), with_(), { registry: reg });
    expect(marker(lost)).toBeUndefined();
    expect(lost.secrets).toMatchObject([{ module: id, path: [field] }]);
    expect(marker(run(with_(1), with_(), { registry: reg, variables: [lost.secrets[0].name] }))).toEqual({ $secret: 'set', rev: 1 });
  });
});

describe('файрвол без выбранного источника SSH', () => {
  it('управление не переносится, в предупреждении назван сервер', () => {
    const old = twoServers();
    old.firewall = { admin_allow_from: ['192.0.2.1'], per_server: { main: { manage: true } } };
    const draft = singleServer();
    draft.firewall = { admin_allow_from: [] };
    const c = run(old, draft);
    expect(c.topology.firewall.per_server!.main.manage).toBeUndefined();
    expect(c.warnings.join()).toContain('"main" не включено');
    expect(c.errors).toEqual([]);
  });
});
