import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { singleServer } from '../../test/topology-fixtures.ts';
import { emptyTopology } from './types.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
  adminAllow: ['198.51.100.7'],
};

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let cookie = '';
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });

beforeEach(async () => {
  const komodo = {
    loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }),
    completeTotpLogin: vi.fn(),
    getUser: vi.fn().mockResolvedValue({ username: 'admin' }),
  };
  db = openDb(':memory:');
  app = await buildApp(config, db, komodo as never, () => ({}) as never);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
  cookie = `orbit_session=${login.cookies[0].value}`;
});

describe('/api/draft', () => {
  it('без сессии 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/draft' })).statusCode).toBe(401);
  });

  it('по умолчанию пустая топология с адресами администратора', async () => {
    const r = await send('GET', '/api/draft');
    expect(r.json()).toEqual({ topology: emptyTopology(['198.51.100.7']), issues: [] });
  });

  it('плохой черновик: 422 и не сохраняется', async () => {
    const bad = singleServer();
    bad.domains.subscription = bad.domains.panel;
    const r = await send('PUT', '/api/draft', bad);
    expect(r.statusCode).toBe(422);
    expect(r.json().issues[0]).toMatchObject({ rule: 'R6' });
    expect((await send('GET', '/api/draft')).json().topology.servers).toEqual([]);
  });

  it('хороший черновик сохраняется', async () => {
    const r = await send('PUT', '/api/draft', singleServer());
    expect(r.statusCode).toBe(200);
    expect(r.json().issues).toEqual([]);
    expect((await send('GET', '/api/draft')).json().topology).toEqual(singleServer());
  });

  it('validate не сохраняет', async () => {
    const bad = singleServer();
    bad.domains.subscription = bad.domains.panel;
    expect((await send('POST', '/api/draft/validate', bad)).json().issues).toHaveLength(1);
    expect((await send('POST', '/api/draft/validate', singleServer())).json().issues).toEqual([]);
    expect(db.prepare('SELECT count(*) AS n FROM drafts').get()).toEqual({ n: 0 });
  });
});

describe('/api/modules', () => {
  it('список модулей с ролями и config_schema', async () => {
    const list = (await send('GET', '/api/modules')).json() as { id: string; roles: { name: string }[]; config_schema: unknown }[];
    expect(list.map((m) => m.id)).toContain('test-node');
    const dummy = list.find((m) => m.id === 'test-dummy')!;
    expect(dummy.roles.map((r) => r.name)).toEqual(['dummy-web', 'dummy-agent', 'dummy-addr']);
    expect(dummy.config_schema).toMatchObject({ type: 'object' });
  });

  it('роль отдаёт config_schema (форма параметров роли в консоли)', async () => {
    const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
    const cfgApp = await buildApp({ ...config, modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules-cfg') }, openDb(':memory:'), komodo as never, () => ({}) as never);
    const login = await cfgApp.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
    const get = async (a: typeof cfgApp, c: string) => (await a.inject({ method: 'GET', url: '/api/modules', headers: { cookie: c } })).json() as { roles: { name: string; config_schema: { properties: object } | null }[] }[];
    const list = await get(cfgApp, `orbit_session=${login.cookies[0].value}`);
    expect(list[0].roles[0].config_schema?.properties).toHaveProperty('node_port');
    // роль без схемы даёт null
    expect((await get(app, cookie)).flatMap((m) => m.roles).find((r) => r.name === 'dummy-web')?.config_schema).toBeNull();
  });
});
