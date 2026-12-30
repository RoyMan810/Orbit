import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { singleServer } from '../../test/topology-fixtures.ts';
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
let client: { createVariable: ReturnType<typeof vi.fn>; updateVariableValue: ReturnType<typeof vi.fn>; getVariable: ReturnType<typeof vi.fn> };
const put = (config: Record<string, unknown>) => {
  const t = singleServer();
  t.servers[0].roles.push('test-secret');
  t.modules['test-secret'] = { config };
  return app.inject({ method: 'PUT', url: '/api/draft', payload: t, headers: { cookie } });
};
const get = () => app.inject({ method: 'GET', url: '/api/draft', headers: { cookie } });

beforeEach(async () => {
  client = { createVariable: vi.fn().mockResolvedValue({}), updateVariableValue: vi.fn().mockResolvedValue({}), getVariable: vi.fn().mockRejectedValue(new KomodoError('/read', 500, 'no variable found with given name')) };
  const komodo = komodoStub();
  db = openDb(':memory:');
  app = await buildApp(config, db, komodo as never, () => client as never);
  const login = await loginCookie(app);
  cookie = login;
});

describe('PUT /api/draft: секреты writeOnly', () => {
  it('значение пишется в секретную Variable, в БД, ответе и GET только маркер', async () => {
    const r = await put({ bot_token: 'tok-SECRET' });
    expect(r.statusCode).toBe(200);
    expect(client.createVariable).toHaveBeenCalledWith({ name: 'TEST_SECRET_BOT_TOKEN', value: 'tok-SECRET', is_secret: true });
    const marker = r.json().topology.modules['test-secret'].config.bot_token;
    expect(marker).toEqual({ $secret: 'set', rev: expect.any(Number) });
    const body = (db.prepare('SELECT body FROM drafts WHERE id = ?').get('topology') as { body: string }).body;
    expect(body).not.toContain('tok-SECRET');
    expect(r.body).not.toContain('tok-SECRET');
    const g = await get();
    expect(g.body).not.toContain('tok-SECRET');
    expect(g.json().topology.modules['test-secret'].config.bot_token).toEqual(marker);
  });

  it('повторное сохранение с пустым полем не меняет секрет и rev; новое значение меняет и обновляет существующую Variable', async () => {
    const first = (await put({ bot_token: 'a' })).json().topology.modules['test-secret'].config.bot_token;
    client.createVariable.mockClear();
    const again = await put({ bot_token: '' });
    expect(client.createVariable).not.toHaveBeenCalled();
    expect(again.json().topology.modules['test-secret'].config.bot_token).toEqual(first);
    await new Promise((r) => setTimeout(r, 3));
    client.getVariable.mockResolvedValue({});
    const changed = await put({ bot_token: 'b' });
    expect(client.updateVariableValue).toHaveBeenCalledWith({ name: 'TEST_SECRET_BOT_TOKEN', value: 'b' });
    expect(changed.json().topology.modules['test-secret'].config.bot_token.rev).toBeGreaterThan(first.rev);
  });

  it('base64: в Variable кладётся base64 текста (PEM с переводами строк)', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';
    expect((await put({ certs: { 'panel.example.com': { key: pem } } })).statusCode).toBe(200);
    const call = client.createVariable.mock.calls[0][0] as { name: string; value: string };
    expect(call.name).toBe('TEST_SECRET_CERTS_PANEL_EXAMPLE_COM_KEY');
    expect(Buffer.from(call.value, 'base64').toString()).toBe(pem);
  });

  it('управляющие символы без base64: 400 до обращения к Komodo', async () => {
    const r = await put({ bot_token: 'a\nb' });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain('управляющие символы');
    expect(client.createVariable).not.toHaveBeenCalled();
  });

  it('обязательный секрет не задан: 422 с понятным текстом, Komodo не вызывается', async () => {
    const r = await put({ notify: true });
    expect(r.statusCode).toBe(422);
    expect(r.json().issues[0].message).toBe('test-secret: не задано «Токен бота».');
    expect(client.createVariable).not.toHaveBeenCalled();
  });

  it('частичный сбой: черновик сохранён с rev у записанных, 502 с перечнем полей без текста ошибки', async () => {
    client.createVariable.mockImplementation(async (v: { name: string }) => {
      if (v.name.endsWith('_KEY')) throw new KomodoError('/write', 500, 'boom pem-SECRET');
      return {};
    });
    const r = await put({ bot_token: 'tok-SECRET', certs: { 'a.example.com': { key: 'pem-SECRET' } } });
    expect(r.statusCode).toBe(502);
    expect(r.json().message).toContain('certs.a.example.com.key');
    expect(r.body).not.toContain('boom');
    expect(r.body).not.toContain('SECRET');
    const saved = (await get()).json().topology.modules['test-secret'].config;
    expect(saved.bot_token).toEqual({ $secret: 'set', rev: expect.any(Number) });
    expect(saved.certs?.['a.example.com']?.key).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain('SECRET');
  });

  it('частичный сбой: замечания в ответе по сохранённому черновику, а не пустой список', async () => {
    client.createVariable.mockImplementation(async (v: { name: string }) => {
      if (v.name.endsWith('BOT_TOKEN')) throw new KomodoError('/write', 500, 'boom');
      return {};
    });
    const r = await put({ notify: true, bot_token: 'tok-SECRET', certs: { 'a.example.com': { key: 'pem-SECRET' } } });
    expect(r.statusCode).toBe(502);
    expect(r.json().issues.map((i: { message: string }) => i.message)).toContain('test-secret: не задано «Токен бота».');
    expect(r.json().issues).toEqual((await get()).json().issues);
  });

  it('два поля с одним именем Variable: 400', async () => {
    const r = await put({ bot_token: 'a', certs: { 'a-b.c': { key: 'x' }, 'a.b-c': { key: 'y' } } });
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toContain('CERTS_A_B_C_KEY');
    expect(client.createVariable).not.toHaveBeenCalled();
  });

  it('сбой Komodo: 502, черновик не сохранён, значения в ответе нет', async () => {
    client.createVariable.mockRejectedValue(new KomodoError('/write', 500, 'boom tok-SECRET'));
    const r = await put({ bot_token: 'tok-SECRET' });
    expect(r.statusCode).toBe(502);
    expect(r.body).not.toContain('tok-SECRET');
    expect(db.prepare('SELECT body FROM drafts WHERE id = ?').get('topology')).toBeUndefined();
  });
});
