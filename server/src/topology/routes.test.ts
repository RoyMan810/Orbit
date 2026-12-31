import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.ts';
import { applyLock } from '../apply/apply.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { singleServer } from '../../test/topology-fixtures.ts';
import { emptyTopology } from './types.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
};

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let cookie = '';
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });

beforeEach(async () => {
  const komodo = komodoStub();
  db = openDb(':memory:');
  app = await buildApp(config, db, komodo as never, () => ({}) as never);
  const login = await loginCookie(app);
  cookie = login;
});

describe('/api/draft', () => {
  it('без сессии 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/draft' })).statusCode).toBe(401);
  });

  it('по умолчанию пустая топология', async () => {
    const r = await send('GET', '/api/draft');
    expect(r.json()).toEqual({ topology: emptyTopology(), issues: [], applied: null, updated_at: null });
  });

  it('applied отдаётся из базы Orbit, без обращения к Komodo', async () => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'admin', '')").run(JSON.stringify(singleServer()));
    const r = (await send('GET', '/api/draft')).json();
    expect(r.applied).toEqual(singleServer());
    expect(r.topology.servers).toEqual([]);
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

describe('/api/draft: чужая правка', () => {
  const renamed = () => ({ ...singleServer(), domains: { ...singleServer().domains, panel: 'other.example.com' } });

  it('запись по устаревшему чтению: 409, чужое сохранение цело', async () => {
    const first = (await send('PUT', '/api/draft?base=', singleServer())).json();
    expect((await send('GET', '/api/draft')).json().updated_at).toBe(first.updated_at);
    // другая вкладка читала пустой черновик
    const r = await send('PUT', '/api/draft?base=', renamed());
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'draft_changed' });
    expect((await send('GET', '/api/draft')).json().topology).toEqual(singleServer());
    expect((await send('PUT', `/api/draft?base=${encodeURIComponent(first.updated_at)}`, renamed())).statusCode).toBe(200);
  });
});

describe('/api/draft/discard', () => {
  const applied = () => db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'admin', '')").run(JSON.stringify(singleServer()));
  const changed = () => ({ ...singleServer(), domains: { ...singleServer().domains, panel: 'other.example.com' } });

  it('черновик снова равен применённому, в журнале ревизия', async () => {
    applied();
    await send('PUT', '/api/draft', changed());
    const r = await send('POST', '/api/draft/discard');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ topology: singleServer(), issues: [] });
    const now = (await send('GET', '/api/draft')).json();
    expect(now.topology).toEqual(now.applied);
    expect(now.updated_at).toBe(r.json().updated_at);
    expect(db.prepare('SELECT summary FROM revisions').all()).toEqual([{ summary: 'Неприменённые изменения отменены' }]);
  });

  it('ничего не применялось: 409, черновик цел', async () => {
    await send('PUT', '/api/draft', changed());
    const r = await send('POST', '/api/draft/discard');
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('nothing_applied');
    expect((await send('GET', '/api/draft')).json().topology).toEqual(changed());
  });

  it('идёт применение или черновик сменили в другой вкладке: 409, черновик цел', async () => {
    applied();
    await send('PUT', '/api/draft', changed());
    applyLock.running = true;
    try {
      const r = await send('POST', '/api/draft/discard');
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('apply_running');
    } finally { applyLock.running = false; }
    expect((await send('POST', '/api/draft/discard?base=')).json().error).toBe('draft_changed');
    expect((await send('GET', '/api/draft')).json().topology).toEqual(changed());
    expect(db.prepare('SELECT count(*) AS n FROM revisions').get()).toEqual({ n: 0 });
  });
});

describe('/api/modules', () => {
  it('список модулей с ролями и config_schema', async () => {
    const list = (await send('GET', '/api/modules')).json() as { id: string; roles: { name: string }[]; config_schema: unknown }[];
    expect(list.map((m) => m.id)).toContain('test-node');
    const dummy = list.find((m) => m.id === 'test-dummy')!;
    expect(dummy.roles.map((r) => r.name)).toEqual(['dummy-web', 'dummy-agent', 'dummy-addr']);
    // без title в манифесте название это идентификатор
    expect(dummy).toMatchObject({ title: 'test-dummy', roles: [{ title: 'dummy-web' }, {}, {}] });
    expect(dummy.config_schema).toMatchObject({ type: 'object' });
  });

  it('роль отдаёт config_schema (форма параметров роли в консоли)', async () => {
    const komodo = komodoStub();
    const cfgApp = await buildApp({ ...config, modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules-cfg') }, openDb(':memory:'), komodo as never, () => ({}) as never);
    const login = await loginCookie(cfgApp);
    const get = async (a: typeof cfgApp, c: string) => (await a.inject({ method: 'GET', url: '/api/modules', headers: { cookie: c } })).json() as { roles: { name: string; config_schema: { properties: object } | null }[] }[];
    const list = await get(cfgApp, login);
    expect(list[0].roles[0].config_schema?.properties).toHaveProperty('node_port');
    // роль без схемы даёт null
    expect((await get(app, cookie)).flatMap((m) => m.roles).find((r) => r.name === 'dummy-web')?.config_schema).toBeNull();
  });
});

describe('/api/modules: модули из репозитория', () => {
  it('зависимости, копии, вход и наборы; имя секрета не отдаётся', async () => {
    app = await buildApp({ ...config, modulesDir: resolve(import.meta.dirname, '../../../modules') }, openDb(':memory:'), komodoStub() as never, () => ({}) as never);
    cookie = await loginCookie(app);
    const m = (await send('GET', '/api/modules')).json() as { id: string; presets: { title: string; roles: string[] }[]; roles: { name: string; requires: string[] }[] }[];
    const role = (id: string, r: string) => m.find((x) => x.id === id)!.roles.find((x) => x.name === r)!;
    expect((m as { id: string; updatable?: boolean }[]).filter((x) => ['remnawave', 'firewall-ufw'].includes(x.id)).map((x) => [x.id, x.updatable]).sort()).toEqual([['firewall-ufw', false], ['remnawave', true]]);
    expect(role('remnawave', 'panel')).toMatchObject({ has_backup: true, has_login: true, provides: ['remnawave.api'], requires: [] });
    expect(role('remnawave', 'node')).toMatchObject({ has_backup: false, has_login: false, requires: ['remnawave.api'], requires_address: true });
    expect(JSON.stringify(m)).not.toContain('ADMIN_PASSWORD');
    expect(m.flatMap((x) => x.presets.map((p) => p.title))).toEqual(expect.arrayContaining(['Панель и страница подписки', 'Нода', 'Магазин с ботом']));
    expect(m.find((x) => x.id === 'ingress-nginx')!.presets).toEqual([]);
  });
});
