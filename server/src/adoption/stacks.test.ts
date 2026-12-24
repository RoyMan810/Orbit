// Принятие и снятие с управления через API Orbit. Подделка Komodo повторяет опасное поведение 2.3.4:
// DeleteStack привязанного к серверу стека выполняет compose down, деплой пересоздаёт контейнеры (docs/m7/stand-results.md).
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry } from '../../test/topology-fixtures.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { loadModules } from '../modules/registry.ts';
import { buildPlan, PlanError, type PlanInput } from '../plan/plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { desiredRules, diffRules } from '../firewall/desired.ts';
import { changedContainers, keptRuleTags, readAdoptedEnv, readAdoptedStacks, writeAdoptedEnv, type AdoptedStack } from './stacks.ts';

const STACK = 'ext-adopted-remnawave';
const VAR = 'TEST_PANEL_APP_SECRET';
const RECORD: AdoptedStack = { stack: STACK, server: 'ext', project: 'remnawave', run_directory: '/srv/panel', roles: ['test-panel'] };
const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:', consoleDir: process.cwd(), adminAllow: ['198.51.100.7'],
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
};

function topo(adopted = true): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress'], ingress: 'test' },
      ...(adopted ? [{ id: 'ext', address: '203.0.113.30', roles: ['test-panel'], ingress: 'external', adopted: [{ project: 'remnawave', run_directory: '/srv/panel', files: ['compose.yaml', 'compose.override.yaml'], level: 'observe' as const, roles: { 'test-panel': { containers: ['remnawave'] } } }] }] : []),
    ],
    modules: adopted ? { 'test-panel': {} } : {},
    domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com', ...(adopted ? { panel: 'panel.example.com' } : {}) },
  };
}

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
/** Контейнеры проекта remnawave на сервере ext: имя -> строка inspect. */
let containers: Map<string, string>;
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const setDraft = async (t: Topology) => { const r = await send('PUT', '/api/draft', t); expect(r.statusCode, r.body).toBe(200); };
interface PlanBody { hash: string; warnings?: string[]; steps: { id: string; kind: string; stack: string; summary: string; dangerous: boolean }[] }
const getPlan = async () => { const r = await send('GET', '/api/plan'); expect(r.statusCode, r.body).toBe(200); return r.json() as PlanBody; };
const apply = async () => {
  const plan = await getPlan();
  const res = await send('POST', '/api/apply', { hash: plan.hash, confirm_dangerous: true });
  expect(res.statusCode, res.body).toBe(200);
  const row = () => db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(res.json().procedure_id) as { status: string; error: string | null };
  await vi.waitFor(() => expect(row().status).not.toBe('running'), { timeout: 15_000 });
  return { ...row(), plan };
};
const ours = (p: PlanBody) => p.steps.filter((s) => s.stack === STACK).map((s) => s.id);
const RUNNING = 'id1 2026-01-01T00:00:00Z 2026-01-01T00:00:01Z 0 running';

beforeEach(async () => {
  k = fakeKomodo();
  k.variables.set(VAR, 'panel-token-value');
  containers = new Map([['remnawave', RUNNING], ['remnawave-db', RUNNING.replace('id1', 'id2')]]);
  k.api.executeTerminal.mockImplementation(async (_s?: string, command?: string) => {
    const b64 = /echo ([A-Za-z0-9+/=]+) \|/.exec(command ?? '')?.[1];
    const script = b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
    return script.includes('com.docker.compose.project=remnawave') ? { lines: [...containers].map(([n, v]) => `c /${n} ${v}`), exitCode: 0 } : { lines: ['ok'], exitCode: 0 };
  });
  const del = k.api.deleteStack.getMockImplementation()!;
  k.api.deleteStack.mockImplementation(async (id: string) => {
    if (k.stacks.get(id)!.config.server_id && k.stacks.get(id)!.config.project_name === 'remnawave') containers.clear();
    return del(id);
  });
  k.api.listServers.mockImplementation(async () => ['main', 'ext'].map((n) => ({ id: `id-${n}`, name: n, info: { state: 'Ok' } })));
  db = openDb(':memory:');
  const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
  app = await buildApp(config, db, komodo as never, () => k.api as never);
  cookie = `orbit_session=${(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } })).cookies[0].value}`;
});
afterEach(() => app.close());

describe('принятие', () => {
  it('план: только проверка прав и stack.adopt; после применения план пуст, контейнеры те же', async () => {
    await setDraft(topo());
    const plan = await getPlan();
    expect(ours(plan)).toEqual([`${STACK}:hook:adopt:test-panel`, `${STACK}:stack.adopt`]);
    expect(plan.steps.slice(0, 2).map((s) => s.stack)).toEqual([STACK, STACK]); // раньше любых других ресурсов
    expect(plan.steps.some((s) => s.stack === 'ext-test-panel')).toBe(false);
    expect(plan.warnings?.join()).toContain('Deploy, Destroy и Delete');

    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(k.stacks.get(STACK)!.config).toMatchObject({ server_id: 'ext', project_name: 'remnawave', run_directory: '/srv/panel', file_paths: ['compose.yaml', 'compose.override.yaml'], files_on_host: true, auto_pull: false, run_build: false, auto_update: false });
    expect(k.calls).not.toContain(`deployStack:${STACK}`);
    expect(k.stacks.get(STACK)!.files.size).toBe(0);
    expect((await getPlan()).steps).toEqual([]);
  });

  it('нет токена: отказ до создания ресурсов', async () => {
    k.variables.clear();
    await setDraft(topo());
    expect(await apply()).toMatchObject({ status: 'failed', error: expect.stringContaining('нет токена') });
    expect(k.stacks.size).toBe(0);
  });

  it('контейнеров проекта нет: отказ, стек не создан', async () => {
    containers.clear();
    await setDraft(topo());
    expect(await apply()).toMatchObject({ status: 'failed', error: expect.stringContaining('не найден') });
    expect(k.stacks.has(STACK)).toBe(false);
  });

  it('контейнеры не прочитаны: ничего не изменено', async () => {
    k.api.executeTerminal.mockResolvedValue({ lines: ['docker: permission denied'], exitCode: 1 });
    await setDraft(topo());
    expect(await apply()).toMatchObject({ status: 'failed', error: expect.stringContaining('Ничего не изменено') });
    expect(k.stacks.size).toBe(0);
  });

  it('контейнер изменился за время процедуры: остановка с именем, повтор сверяет готовый стек', async () => {
    const create = k.api.createStack.getMockImplementation()!;
    k.api.createStack.mockImplementationOnce(async (n: string, c: object) => { containers.set('remnawave-db', `${RUNNING} x`); return create(n, c); });
    await setDraft(topo());
    expect(await apply()).toMatchObject({ status: 'failed', error: expect.stringMatching(/изменились.*remnawave-db/) });
    expect(k.stacks.size).toBe(1); // дальше stack.adopt процедура не пошла

    expect((await getPlan()).steps.find((s) => s.kind === 'stack.adopt')?.summary).toContain('сверить');
    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(k.calls.filter((c) => c === `createStack:${STACK}`)).toHaveLength(1); // при повторе стек не создаётся заново
  });

  it('ответ CreateStack потерян, но стек создан: сверка вместо отказа', async () => {
    const create = k.api.createStack.getMockImplementation()!;
    k.api.createStack.mockImplementationOnce(async (n: string, c: object) => { await create(n, c); throw new KomodoError('/write', 504, 'timeout'); });
    await setDraft(topo());
    expect(await apply()).toMatchObject({ status: 'succeeded' });
  });

  it('auto_pull включили в Komodo: план возвращает параметр без деплоя', async () => {
    await setDraft(topo());
    await apply();
    k.stacks.get(STACK)!.config.auto_pull = true;
    const r = await apply();
    expect(r.plan.steps.find((s) => s.kind === 'stack.adopt')?.summary).toContain('auto_pull');
    expect(k.stacks.get(STACK)!.config.auto_pull).toBe(false);
    expect(k.calls).not.toContain(`deployStack:${STACK}`);
  });
});

describe('снятие с управления', () => {
  beforeEach(async () => { await setDraft(topo()); expect(await apply()).toMatchObject({ status: 'succeeded' }); k.calls.length = 0; });

  it('сервер убран из топологии: стек отвязан и удалён, контейнеры те же, секрет Orbit удалён, хук remove и stack.remove не запускаются', async () => {
    writeAdoptedEnv(db, STACK, { A: '1', B: null });
    await setDraft(topo(false));
    const plan = await getPlan();
    expect(ours(plan)).toEqual([`${STACK}:stack.release`]);
    expect(plan.steps.find((s) => s.stack === STACK)).toMatchObject({ dangerous: true, summary: expect.stringContaining('Остаётся: контейнеры') });
    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(k.stacks.has(STACK)).toBe(false);
    expect(containers.size).toBe(2);
    expect(k.calls.indexOf(`updateStack:${STACK}`)).toBeLessThan(k.calls.indexOf(`deleteStack:${STACK}`));
    expect(k.calls).not.toContain(`destroyStack:${STACK}`);
    expect(k.variables.has(VAR)).toBe(false);
    expect(readAdoptedStacks(db)).toEqual([{ ...RECORD, released: true }]);
    expect(readAdoptedEnv(db)).toEqual({});
    expect((await getPlan()).steps).toEqual([]);
  });

  it('стек не отвязался: DeleteStack не вызывается', async () => {
    k.api.updateStack.mockResolvedValueOnce(undefined);
    await setDraft(topo(false));
    expect(await apply()).toMatchObject({ status: 'failed', error: expect.stringContaining('не отвязался') });
    expect(k.api.deleteStack).not.toHaveBeenCalled();
    expect(containers.size).toBe(2);
  });

  it('прервано после отвязки: повторное снятие завершает, а отмена в черновике привязывает стек обратно', async () => {
    k.api.deleteStack.mockRejectedValueOnce(new KomodoError('/write', 504, 'timeout'));
    await setDraft(topo(false));
    expect((await apply()).status).toBe('unknown');
    expect(k.stacks.get(STACK)!.config.server_id).toBe('');
    await setDraft(topo());
    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(k.stacks.get(STACK)!.config.server_id).toBe('ext');
    await setDraft(topo(false));
    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(containers.size).toBe(2);
  });
});

describe('обрыв снятия и учёт', () => {
  beforeEach(async () => { await setDraft(topo()); expect(await apply()).toMatchObject({ status: 'succeeded' }); await setDraft(topo(false)); });

  it('секрет не удалился после DeleteStack: повтор доделывает', async () => {
    k.api.deleteVariable.mockRejectedValueOnce(new KomodoError('/write', 500, 'сбой'));
    expect((await apply()).status).not.toBe('succeeded');
    expect(k.stacks.has(STACK)).toBe(false);
    expect(k.variables.has(VAR)).toBe(true);
    expect(ours(await getPlan())).toEqual([`${STACK}:stack.release`]);
    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(k.variables.has(VAR)).toBe(false);
    expect((await getPlan()).steps).toEqual([]);
  });
  it('сервер удалён из Komodo: снятие проходит без снимка, с замечанием', async () => {
    k.api.listServers.mockImplementation(async () => [{ id: 'id-main', name: 'main', info: { state: 'Ok' } }]);
    const terminal = k.api.executeTerminal.getMockImplementation()!;
    k.api.executeTerminal.mockImplementation(async (s?: string, c?: string) => { if (s === 'ext') throw new KomodoError('/terminal/execute', 500, 'did not find any Server'); return terminal(s, c); });
    expect(await apply()).toMatchObject({ status: 'succeeded' });
    expect(k.stacks.has(STACK)).toBe(false);
  });
});

it('второй рубеж: шаги стеков Orbit поверх принятой установки не выполняются, даже если попали в план', async () => {
  const { runApply } = await import('../apply/apply.ts');
  await setDraft(topo());
  await apply();
  k.calls.length = 0;
  for (const s of [
    { kind: 'stack.create', stack: 'ext-test-panel', data: { config: { project_name: 'remnawave', run_directory: '/opt/x' } } },
    { kind: 'stack.create', stack: 'ext-test-panel', data: { config: { project_name: 'x', run_directory: '/srv/panel/' } } },
    { kind: 'stack.deploy', stack: STACK, data: {} },
    { kind: 'stack.remove', stack: STACK, data: {} },
  ] as const) {
    const steps = [{ id: 'x', server: 'ext', summary: '', restarts: [], dangerous: false, ...s }];
    expect(await runApply({ db, client: k.api as never, registry: fixtureRegistry(), topology: topo(), applied: topo(), plan: { steps, hash: '' }, replan: async () => ({ steps, hash: '' }), author: 'a', procedure: 99, emit: () => {} })).toBe('failed');
  }
  expect(k.calls.filter((c) => /^(create|update|deploy|destroy|delete)Stack/.test(c))).toEqual([]);
});

describe('настоящий модуль remnawave', () => {
  const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
  const node = (adopted: boolean, roles = ['node']): Topology => ({
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'n1', address: '203.0.113.30', roles, ...(adopted ? { adopted: [{ project: 'remnanode', run_directory: '/opt/remnanode', files: ['docker-compose.yml'], level: 'observe' as const, roles: { node: { containers: ['remnanode'] } } }] } : {}) }],
    modules: { remnawave: {} }, domains: { panel: 'panel.example.com' },
  });
  const rec: AdoptedStack = { stack: 'n1-adopted-remnanode', server: 'n1', project: 'remnanode', run_directory: '/opt/remnanode', roles: ['node'] };
  const komodo = { stacks: { [rec.stack]: { config: { server_id: 'x', project_name: 'remnanode' } } }, variables: ['REMNAWAVE_API_TOKEN'] };

  it('план принятия: ни файлов, ни деплоя, ни install, wire, grant', () => {
    const p = buildPlan({ topology: node(true), applied: null, registry, komodo: { stacks: {}, variables: [] } });
    expect(p.steps.map((s) => s.id)).toEqual(['n1-adopted-remnanode:hook:adopt:node', 'n1-adopted-remnanode:stack.adopt']);
  });
  it('принятие оборвалось до записи applied, отметка снята, роль осталась: отказ, а не развёртывание поверх', () => {
    expect(() => buildPlan({ topology: node(false), applied: null, registry, adoptedStacks: [rec], komodo })).toThrow(/была принята/);
  });
  it('роль вернули после снятия с управления: создание стека опасно, есть предупреждение', () => {
    const p = buildPlan({ topology: node(false), applied: null, registry, adoptedStacks: [{ ...rec, released: true }], komodo: { stacks: {}, variables: ['REMNAWAVE_API_TOKEN'] } });
    expect(p.steps.find((s) => s.id === 'n1-node:stack.create')).toMatchObject({ dangerous: true });
    expect(p.warnings?.join()).toContain('раньше снял с управления');
  });
  it('новая нода Orbit рядом с панелью на «Наблюдении»: предупреждение, на «Управлении» его нет', () => {
    const t = node(false);
    t.servers.push({ id: 'p1', address: '203.0.113.31', roles: ['panel'], ingress: 'external', adopted: [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level: 'observe', roles: { panel: { containers: ['remnawave'] } } }] });
    const discovered = { p1: { at: '2026-01-01T00:00:00.000Z', published: [], projects: [{ name: 'remnawave', status: 'recognized' as const, orbit: false, notes: [] }] } };
    const warn = () => buildPlan({ topology: t, applied: null, registry, discovered, komodo: { stacks: {}, variables: ['REMNAWAVE_API_TOKEN'] } }).warnings!.join();
    expect(warn()).toContain('Роль node на сервере n1 использует panel');
    t.servers[1].adopted![0].level = 'manage';
    expect(warn()).not.toContain('использует panel');
  });
  it('правила UFW снятой роли остаются и в плане снятия, и после него', () => {
    const t = node(false, []);
    t.firewall.per_server = { n1: { manage: true } };
    const rule = { port: 2222, proto: 'tcp' as const, from: '203.0.113.11', comment: 'orbit:remnawave.node', v6: false, raw: 'ufw allow 2222', delete_argv: ['delete', 'x'] };
    const desired = desiredRules(t, registry).n1.rules;
    expect(diffRules(desired, [rule]).remove).toHaveLength(1);
    for (const r of [rec, { ...rec, released: true }]) expect(diffRules(desired, [rule], keptRuleTags(t, registry, 'n1', [r])).remove).toEqual([]);
    expect(keptRuleTags(node(false), registry, 'n1', [rec]).size).toBe(0); // роль снова в топологии: правилами управляет Orbit
    const state = { installed: true, enabled: true, ipv6: true, defaults: { incoming: 'deny', outgoing: 'allow', routed: 'deny' }, sshd_ports: [22], rollback_armed: false, rules: [rule], docker: null };
    const p = buildPlan({ topology: t, applied: node(true), registry, adoptedStacks: [rec], komodo, firewall: { n1: { state, error: null, desired, warnings: [], drift: [], skip: null, hook_rules: {} } } });
    expect(p.steps.some((s) => s.kind === 'stack.release')).toBe(true);
    expect(p.steps.find((s) => s.kind === 'firewall.apply')?.data?.remove ?? []).toEqual([]);
  });
  it('секрет модуля не удаляется, пока его роль применена на недоступном сервере', () => {
    const was = node(true);
    was.servers.push({ id: 'far', address: '203.0.113.31', roles: ['panel'] });
    const vars = (unreachable: Record<string, string>) => buildPlan({ topology: { ...node(false), servers: [] }, applied: was, registry, adoptedStacks: [rec], komodo, unreachable }).steps.find((s) => s.kind === 'stack.release')!.data!.variables;
    expect(vars({ far: 'NotOk' })).toEqual([]);
    expect(vars({})).toEqual(['REMNAWAVE_API_TOKEN']);
  });
});

describe('отказы плана', () => {
  const build = (topology: Topology, applied: Topology | null, more: Partial<PlanInput> = {}) => () => buildPlan({ topology, applied, registry: fixtureRegistry(), komodo: { stacks: {}, variables: [] }, ...more });
  const plain = (static_ = false): Topology => { const t = topo(); delete t.servers[1].adopted; if (static_) t.servers[1].adopted_static = [{ role: 'test-panel', root: '/srv/site' }]; return t; };
  const stack = (project_name: string) => ({ config: { project_name, server_id: 'ext' } }) as never;

  it('роль была принята, отметка снята, а роль осталась', () => {
    expect(build(plain(), topo())).toThrow(PlanError);
    expect(build(plain(), plain(true))).toThrow(/была принята/);
  });
  it('стек роли Orbit с тем же проектом или каталогом', () => {
    const t = topo();
    t.servers[1].roles.push('test-sub');
    t.modules['test-sub'] = {};
    t.domains.subscription = 'sub.example.com';
    expect(build(t, null)).not.toThrow();
    const spec = fixtureRegistry().get('test-sub')!.roles['test-sub'].stack!;
    t.servers[1].adopted![0].run_directory = `${spec.run_directory}/`;
    expect(build(t, null)).toThrow(/занял бы тот же проект/);
    t.servers[1].adopted![0].run_directory = '/srv/panel';
    t.servers[1].adopted![0].project = spec.project_name;
    expect(build(t, null)).toThrow(/занял бы тот же проект/);
  });
  it('удаление стека Orbit остановило бы принятый проект', () => {
    expect(build(topo(), null, { orbitStacks: ['ext-test-sub'], komodo: { stacks: { 'ext-test-sub': stack('remnawave') }, variables: [] } })).toThrow(/остановило бы контейнеры/);
    expect(build(topo(), null, { orbitStacks: ['ext-test-sub'], komodo: { stacks: { 'ext-test-sub': stack('другой') }, variables: [] } })).not.toThrow();
  });
  it('роль развернул Orbit, а в черновике она отмечена принятой: отказ вместо удаления работающего стека', () => {
    expect(build(topo(), plain())).toThrow(/развёрнута Orbit/);
    // первое применение оборвалось: applied пуст, стек уже есть
    expect(build(topo(), null, { orbitStacks: ['ext-test-panel'] })).toThrow(/развёрнута Orbit/);
    expect(build(topo(), topo())).not.toThrow();
  });
  it('«Управление» включается только по итогу обнаружения; применённый уровень план не останавливает', () => {
    const manage = topo();
    manage.servers[1].adopted![0].level = 'manage';
    expect(build(manage, topo())).toThrow(/Выполните обнаружение/);
    expect(build(manage, topo(), { discovered: { ext: { at: '2026-01-01T00:00:00.000Z', published: [], projects: [{ name: 'remnawave', status: 'recognized', orbit: false, notes: [] }] } } })).not.toThrow();
    expect(build(manage, manage)).not.toThrow();
  });
  it('стек с таким именем создан не Orbit', () => {
    const komodo = { stacks: { [STACK]: stack('remnawave') }, variables: [] };
    expect(build(topo(), null, { komodo })).toThrow(/создан.* не Orbit/);
    expect(build(topo(), null, { komodo, adoptedStacks: [RECORD] })).not.toThrow();
  });
  it('роль, установленная файлами: стека и шагов нет, только сохранение настроек', () => {
    const p = build(plain(true), null)();
    expect(p.steps.some((s) => s.server === 'ext')).toBe(false);
    expect(build(plain(true), plain(true), { komodo: { stacks: {}, variables: [] } })().steps.some((s) => s.server === 'ext')).toBe(false);
  });
});

it('changedContainers: изменённые, пропавшие и новые', () => {
  expect(changedContainers(new Map([['a', '1'], ['b', '1'], ['c', '1']]), new Map([['a', '1'], ['b', '2'], ['d', '1']]))).toEqual(['b', 'c', 'd']);
});
