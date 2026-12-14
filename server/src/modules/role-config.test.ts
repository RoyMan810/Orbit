// Параметры экземпляра роли (role_config), default из схем, env_template, hook_secrets, placed_roles.
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { buildContext } from '../render/context.ts';
import { renderRole } from '../render/render.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { validateTopology } from '../topology/validate.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { loadModules } from './registry.ts';

const modulesDir = resolve(import.meta.dirname, '../../test/fixtures/modules-cfg');
const reg = loadModules(modulesDir);

const topo = (over: Partial<Topology['servers'][number]> = {}): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'a', address: '203.0.113.1', roles: ['cfg'], ...over }, { id: 'b', roles: [] }],
  modules: { 'test-cfg': {} },
});

describe('реестр: схемы и default', () => {
  it('default модуля и роли подставляются в копию, исходные данные не меняются', () => {
    const src = { node_port: 3333 };
    expect(reg.roleConfigWithDefaults('test-cfg', 'cfg', src)).toEqual({ node_port: 3333, name: 'n' });
    expect(src).toEqual({ node_port: 3333 });
    expect(reg.configWithDefaults('test-cfg', undefined)).toEqual({ mode: 'fast' });
    expect(reg.configWithDefaults('nope', { x: 1 })).toEqual({ x: 1 });
    expect(reg.validateRoleConfig('test-cfg', 'cfg', { node_port: 0 })).toHaveLength(1);
    expect(reg.validateRoleConfig('test-cfg', 'cfg', { extra: 1 })).toHaveLength(1);
  });
});

describe('валидация role_config', () => {
  it('допустимая топология', () => expect(validateTopology(topo({ role_config: { cfg: { node_port: 3333 } } }), reg)).toEqual([]));
  it('неизвестная для сервера роль: R1', () => {
    const i = validateTopology(topo({ role_config: { ghost: {} } }), reg);
    expect(i).toMatchObject([{ rule: 'R1', path: 'servers[0].role_config.ghost' }]);
  });
  it('значение вне схемы: schema с путём до поля', () => {
    const i = validateTopology(topo({ role_config: { cfg: { node_port: 'x' } } }), reg);
    expect(i).toMatchObject([{ rule: 'schema', path: 'servers[0].role_config.cfg.node_port' }]);
  });
  it('порт из role_config участвует в R5, подсказка называет параметр роли', () => {
    const i = validateTopology(topo({ role_config: { cfg: { node_port: 443 } } }), reg);
    expect(i).toHaveLength(1);
    expect(i[0]).toMatchObject({ rule: 'R5' });
    expect(i[0].hint).toContain('servers[0].role_config.cfg.node_port');
  });
});

describe('контекст и рендер', () => {
  it('role_config с default, placed_roles и local_roles', () => {
    const t = topo({ role_config: { cfg: { name: 'x' } } });
    const c = buildContext(t, reg, 'a', 'cfg');
    expect(c.role_config).toEqual({ node_port: 2222, name: 'x' });
    expect(c.module.config).toEqual({ mode: 'fast' });
    expect(c.placed_roles.cfg).toEqual(['a']);
    expect(c.placed_roles.ingress).toEqual([]);
    expect(c.local_roles.cfg).toBe(true);
  });
  it('env_template заменяет автоматические строки, секреты как [[…]]', () => {
    const st = renderRole(topo({ role_config: { cfg: { node_port: 3333 } } }), reg, 'a', 'cfg')!;
    expect(st.environment).toBe('NODE_PORT=3333\nKEY=[[TEST_CFG_ENV_SECRET]]\nPLACED=yes\nLOCAL=yes');
    expect(st.files[0].contents).toBe('port: 3333 name: n mode: fast\n');
    expect(st.secrets).toEqual(['TEST_CFG_ENV_SECRET']); // hook_secrets в стек не попадают
  });
});

describe('hook_secrets: wire сохраняет секрет сразу', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let k: ReturnType<typeof fakeKomodo>;
  let cookie = '';
  const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
  let db: Db;
  const applyNow = async () => {
    const plan = (await send('GET', '/api/plan')).json() as { hash: string };
    const res = await send('POST', '/api/apply', { hash: plan.hash });
    const id = res.json().procedure_id as number;
    await vi.waitFor(() => expect((db.prepare('SELECT status FROM procedures WHERE id = ?').get(id) as { status: string }).status).not.toBe('running'), { timeout: 5000 });
    return (db.prepare('SELECT status FROM procedures WHERE id = ?').get(id) as { status: string }).status;
  };

  beforeEach(async () => {
    k = fakeKomodo();
    const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
    db = openDb(':memory:');
    const config = {
      ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
      dataDir: ':memory:',
      consoleDir: process.cwd(),
      modulesDir,
      adminAllow: ['198.51.100.7'],
    };
    app = await buildApp(config, db, komodo as never, () => k.api as never);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
    cookie = `orbit_session=${login.cookies[0].value}`;
  });
  afterEach(() => app.close());

  it('options для ещё не размещённой роли получает контекст размещённой роли модуля', async () => {
    expect((await send('PUT', '/api/draft', topo())).statusCode).toBe(200);
    expect(await applyNow()).toBe('succeeded');
    const res = await send('GET', '/api/modules/test-cfg/options?role=cfg&server=new-server');
    expect(res.json()).toEqual({ options: { ctx_server: ['a'] } });
  });

  it('первый wire создаёт Variable, повторный обновляет; значение в .env стека не попадает', async () => {
    expect((await send('PUT', '/api/draft', topo())).statusCode).toBe(200);
    expect(await applyNow()).toBe('succeeded');
    expect(k.variables.get('TEST_CFG_TOK')).toBe('first');
    expect(k.variables.get('TEST_CFG_ENV_SECRET')).toBe('env-value');
    expect(k.stacks.get('a-cfg')!.config.environment).not.toContain('first');
    // изменение параметра роли: файлы меняются, wire идёт снова и получает секрет на входе
    expect((await send('PUT', '/api/draft', topo({ role_config: { cfg: { name: 'other' } } }))).statusCode).toBe(200);
    expect(await applyNow()).toBe('succeeded');
    expect(k.variables.get('TEST_CFG_TOK')).toBe('second');
    expect(k.calls).toContain('updateVariableValue');
  });
});
