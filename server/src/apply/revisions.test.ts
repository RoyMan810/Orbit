import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { singleServer, twoServers } from '../../test/topology-fixtures.ts';
import type { Topology } from '../topology/types.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
  adminAllow: ['198.51.100.7'],
};

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const apply = async (t: Topology) => {
  expect((await send('PUT', '/api/draft', t)).statusCode).toBe(200);
  const { hash } = (await send('GET', '/api/plan')).json() as { hash: string };
  const id = ((await send('POST', '/api/apply', { hash, confirm_dangerous: true })).json() as { procedure_id: number }).procedure_id;
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM procedures WHERE id = ?').get(id)).toEqual({ status: 'succeeded' }), { timeout: 5000 });
};
const applied = () => JSON.parse((db.prepare("SELECT body FROM drafts WHERE id = 'applied'").get() as { body: string }).body) as Topology;
const last = () => db.prepare('SELECT topology, versions, diff FROM revisions ORDER BY id DESC LIMIT 1').get() as { topology: string; versions: string; diff: string };

beforeEach(async () => {
  k = fakeKomodo();
  db = openDb(':memory:');
  app = await buildApp(config, db, { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) } as never, () => k.api as never);
  cookie = `orbit_session=${(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } })).cookies[0].value}`;
});
afterEach(() => app.close());

describe('откат', () => {
  const candidate = async (id: number) => send('POST', `/api/revisions/${id}/candidate`);

  it('404 без ревизии, 409 без снимка', async () => {
    const id = addRevision(db, 'admin', 'настройка');
    expect((await candidate(999)).statusCode).toBe(404);
    expect((await candidate(id)).statusCode).toBe(409);
  });

  const withBot = (token?: string) => {
    const t = singleServer();
    t.servers[0].roles.push('test-secret');
    t.modules['test-secret'] = { config: { ...(token ? { bot_token: token } : {}), certs: { 'panel.example.com': { key: 'pem' } } } };
    return t;
  };
  type C = { topology: Topology; secrets: { module: string; path: string[]; name: string }[] };
  const botMarker = (t: Topology) => (t.modules['test-secret'].config as { bot_token?: unknown }).bot_token;

  it('смена секрета после ревизии сохраняется, откат не перезапускает роль из-за rev', async () => {
    await apply(withBot('token-one'));
    await new Promise((r) => setTimeout(r, 5));
    await apply(withBot('token-two'));
    const current = applied();
    const c = (await candidate(1)).json() as C;
    expect(botMarker(c.topology)).toEqual(botMarker(current));
    expect((await send('PUT', '/api/draft', c.topology)).statusCode).toBe(200);
    expect((await send('GET', '/api/plan')).json().steps).toEqual([]);
  });

  it('пропавший секрет: кандидат просит ввести, затем PUT /api/draft и план проходят', async () => {
    await apply(withBot('token-one'));
    await apply(singleServer());
    k.variables.delete('TEST_SECRET_BOT_TOKEN');
    const c = (await candidate(1)).json() as C;
    expect(c.secrets).toEqual([{ module: 'test-secret', path: ['bot_token'], name: 'TEST_SECRET_BOT_TOKEN' }]);
    (c.topology.modules['test-secret'].config as Record<string, unknown>).bot_token = 'token-new';
    expect((await send('PUT', '/api/draft', c.topology)).statusCode).toBe(200);
    expect((await send('GET', '/api/plan')).statusCode).toBe(200);
    expect(k.variables.get('TEST_SECRET_BOT_TOKEN')).toBe('token-new');
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toMatch(/token-(one|new)/);
  });

  it('кандидат, затем PUT /api/draft и план: прежняя топология, перезапуска из-за секрета нет, ничего не пишется', async () => {
    await apply(singleServer());
    const t = singleServer();
    t.domains.panel = 'p2.example.com';
    await apply(t);
    const writes = k.calls.length;
    const res = await candidate(1);
    expect(res.statusCode, res.body).toBe(200);
    expect(k.calls.slice(writes).filter((c) => !c.startsWith('list'))).toEqual([]);
    expect(applied().domains.panel).toBe('p2.example.com');
    const c = res.json() as { topology: Topology; errors: unknown[] };
    expect(c.errors).toEqual([]);
    expect(c.topology).toEqual(singleServer());
    expect((await send('PUT', '/api/draft', c.topology)).statusCode).toBe(200);
    const plan = (await send('GET', '/api/plan')).json() as { steps: { id: string }[] };
    expect(plan.steps.map((s) => s.id)).toContain('main-test-panel:file.write:docker-compose.yml');
    expect(res.body).not.toContain('generated-secret');
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain('generated-secret');
  });
});

describe('ревизии со снимком', () => {
  it('снимок равен применённому; список отдаёт различия и can_rollback без топологии', async () => {
    addRevision(db, 'admin', 'настройка без снимка');
    await apply(singleServer());
    expect(JSON.parse(last().topology)).toEqual(applied());
    expect(JSON.parse(last().versions)).toEqual({ modules: expect.any(Object), adopted: {} });
    const { revisions } = (await send('GET', '/api/journal')).json() as { revisions: Record<string, unknown>[] };
    expect(revisions.map((r) => r.can_rollback)).toEqual([true, false]);
    expect(revisions[0].diff).toContain('"panel\\": \\"panel.');
    expect(revisions[0]).not.toHaveProperty('topology');
    expect(revisions[0]).not.toHaveProperty('versions');
  });

  it('недоступный сервер: в снимке то, что записано применённым', async () => {
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: 'Ok' } }, { id: '2', name: 'sub', info: { state: 'NotOk' } }]);
    await apply(twoServers());
    expect(JSON.parse(last().topology)).toEqual(applied());
    expect((JSON.parse(last().topology) as Topology).servers.map((s) => s.id)).toEqual(['main']);
  });

  it('смена deadman_url: значения нет в плане, procedures и revisions', async () => {
    await apply(singleServer());
    const t = singleServer();
    t.notifications = { deadman_url: 'https://hc.example.com/ping/secret-token' };
    expect((await send('PUT', '/api/draft', t)).statusCode).toBe(200);
    const res = await send('GET', '/api/plan');
    expect(res.body).toContain('topology.save');
    expect(res.body).not.toContain('secret-token');
    await apply(t);
    expect(JSON.stringify([db.prepare('SELECT * FROM revisions').all(), db.prepare('SELECT * FROM procedures').all()])).not.toContain('secret-token');
  });

  it('deadman_url не попадает в таблицу revisions', async () => {
    const t = singleServer();
    t.notifications = { deadman_url: 'https://hc.example.com/ping/secret-token' };
    await apply(t);
    expect(applied().notifications?.deadman_url).toContain('secret-token');
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain('secret-token');
  });
});
