// Вход в установленную панель: пароль только вошедшему администратору, в журнале факт без значения.
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { registerAuth } from '../auth/index.ts';
import { openDb, type Db } from '../db/index.ts';
import { listJournal } from '../journal.ts';
import { KomodoError } from '../komodo/client.ts';
import { loadModules } from '../modules/registry.ts';
import { emptyTopology, writeDraft, type Topology } from '../topology/types.ts';
import { registerLogin } from './login.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const PASSWORD = 'PW-very-secret-value';
const ORIGIN = { origin: 'https://orbit.example.com' };
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let app: ReturnType<typeof Fastify>;
let cookie: string;
let log: string[];

const topology = (config: Record<string, unknown> = {}): Topology => ({
  ...emptyTopology(),
  servers: [{ id: 'main', roles: ['panel', 'subscription-page'] }],
  modules: { remnawave: { config } },
});
const apply = (t: Topology) => writeDraft(db, 'applied', t, 'admin');

beforeEach(async () => {
  db = openDb(':memory:');
  k = fakeKomodo();
  k.variables.set('REMNAWAVE_ADMIN_PASSWORD', PASSWORD);
  log = [];
  app = Fastify({ logger: { level: 'trace', stream: { write: (l: string) => void log.push(l) } } });
  await registerAuth(app, 'https://komodo.test', komodoStub(), 'orbit.example.com', db);
  registerLogin(app, db, registry, () => k.api as never);
  cookie = await loginCookie(app, 'admin', ORIGIN);
  apply(topology());
});

afterEach(async () => { await app.close(); db.close(); });

const call = (method: 'GET' | 'POST', url = '/api/servers/main/login/panel', headers: Record<string, string> = { cookie }) => app.inject({ method, url, headers: { ...ORIGIN, ...headers } });

describe('вход в установленную панель', () => {
  it('без сессии 401', async () => {
    for (const m of ['GET', 'POST'] as const) expect((await call(m, undefined, {})).statusCode).toBe(401);
    expect(k.calls).toEqual([]);
  });

  it('имя без Komodo и без записи в журнал', async () => {
    expect((await call('GET')).json()).toEqual({ username: 'orbit-admin' });
    apply(topology({ admin_username: 'root_1' }));
    expect((await call('GET')).json()).toEqual({ username: 'root_1' });
    expect(k.calls).toEqual([]);
    expect(listJournal(db).procedures).toEqual([]);
  });

  it('пароль: no-store, запись login.show без значения', async () => {
    const r = await call('POST');
    expect(r.json()).toEqual({ username: 'orbit-admin', password: PASSWORD });
    expect(r.headers['cache-control']).toBe('no-store');
    expect(listJournal(db).procedures).toMatchObject([{ kind: 'login.show', status: 'succeeded', author: 'admin' }]);
    const stored = JSON.stringify([db.prepare('SELECT * FROM procedures').all(), db.prepare('SELECT * FROM revisions').all()]);
    expect(stored).not.toContain(PASSWORD);
    expect(log.join('')).toContain('/api/servers/main/login/panel');
    expect(log.join('')).not.toContain(PASSWORD);
  });

  it.each([
    ['роль без login', '/api/servers/main/login/subscription-page', topology()],
    ['неизвестная роль', '/api/servers/main/login/__proto__', topology()],
    ['неизвестный сервер', '/api/servers/other/login/panel', topology()],
    ['роли нет на сервере в applied', undefined, { ...topology(), servers: [{ id: 'main', roles: [] }] }],
    ['модуль не включён', undefined, { ...topology(), modules: {} }],
    ['принятая роль', undefined, { ...topology(), servers: [{ id: 'main', roles: ['panel'], adopted: [{ project: 'p', run_directory: '/opt/p', files: [], level: 'manage', roles: { panel: { containers: ['c'] } } }] }] } as Topology],
  ])('404: %s', async (_, url, t) => {
    apply(t);
    for (const m of ['GET', 'POST'] as const) expect((await call(m, url)).statusCode).toBe(404);
    expect(k.calls).toEqual([]);
    expect(listJournal(db).procedures).toEqual([]);
  });

  it('ничего не применено: 404', async () => {
    db.prepare('DELETE FROM drafts').run();
    expect((await call('POST')).statusCode).toBe(404);
  });

  it.each([
    ['Variable нет', () => { k.variables.clear(); }],
    ['значение пустое', () => { k.variables.set('REMNAWAVE_ADMIN_PASSWORD', ''); }],
  ])('сохранённого пароля нет (%s): честный текст без записи', async (_, breakIt) => {
    breakIt();
    const r = await call('POST');
    expect(r.statusCode).toBe(502);
    expect(r.json()).toEqual({ error: 'no_password', message: 'Сохранённого пароля нет. Войдите с тем паролем, который знаете.' });
    expect(listJournal(db).procedures).toEqual([]);
  });

  it.each([
    ['не отвечает', () => { k.api.getVariable.mockRejectedValue(new KomodoError('/read', 500, 'INTERNAL-komodo-body')); }],
    ['отдал маску', () => { k.variables.set('REMNAWAVE_ADMIN_PASSWORD', '##############'); }],
  ])('Komodo %s: 502 без его ответа и без записи', async (_, breakIt) => {
    breakIt();
    const r = await call('POST');
    expect(r.statusCode).toBe(502);
    expect(r.body).not.toMatch(/INTERNAL|no variable|####/);
    expect(r.json()).not.toHaveProperty('password');
    expect(listJournal(db).procedures).toEqual([]);
  });
});
