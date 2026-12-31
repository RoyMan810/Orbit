import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { buildPlan } from './plan.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { singleServer } from '../../test/topology-fixtures.ts';
import type { Topology } from '../topology/types.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { textProblems } from '../../test/message-check.ts';

// копия фикстур: у панели есть том данных и images.lock, подписке нужна панель не ниже min
const modules = mkdtempSync(join(tmpdir(), 'orbit-checks-'));
cpSync(resolve(import.meta.dirname, '../../test/fixtures/modules'), modules, { recursive: true });
writeFileSync(join(modules, 'package.json'), '{"type": "module"}');
const patch = (file: string, from: string | RegExp, to: string) => writeFileSync(join(modules, file), readFileSync(join(modules, file), 'utf8').replace(from, to));
patch('test-panel/module.yaml', 'restart_dangerous: true', 'restart_dangerous: true\n    data: {volumes: [panel-db], secrets: [APP_SECRET]}');
appendFileSync(join(modules, 'test-panel/module.yaml'), '\nimages: images.lock\n');
writeFileSync(join(modules, 'test-panel/images.lock'), 'images:\n  - {image: example/panel, tag: "2.1.0", digest: "sha256:aa", role: test-panel}\n');
patch('test-sub/module.yaml', '{capability: test.api}', '{capability: test.api, min: 2.0.0}');
// все отказы и предупреждения тестов файла: в конце проверяются требования к текстам
const seen: { message: string }[] = [];
afterAll(() => {
  expect(seen.length).toBeGreaterThan(5);
  expect(textProblems(seen, [loadModules(modules), loadModules(resolve(import.meta.dirname, '../../../modules'))])).toEqual([]);
  rmSync(modules, { recursive: true, force: true });
});

const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir: modules };

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
let volumes: string[] | null = [];
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const draft = async (t: Topology) => { const r = await send('PUT', '/api/draft', t); expect(r.statusCode, r.body).toBe(200); };
const plan = async () => {
  const r = await send('GET', '/api/plan');
  const body = r.json() as { message?: string; secrets?: { name: string }[]; warnings?: string[]; hash: string; steps: { id: string; kind: string; dangerous: boolean; summary: string }[] };
  // из предупреждений берём только те, что пишет checks.ts
  seen.push(...[...(body.message ? [body.message] : []), ...(body.warnings ?? []).filter((w) => w.includes('сравнима'))].map((message) => ({ message })));
  return { code: r.statusCode, ...body };
};
const apply = async () => {
  const res = await send('POST', '/api/apply', { hash: (await plan()).hash, confirm_dangerous: true });
  const id = (res.json() as { procedure_id: number }).procedure_id;
  await vi.waitFor(() => expect(db.prepare('SELECT status FROM procedures WHERE id = ?').get(id)).not.toEqual({ status: 'running' }), { timeout: 5000 });
  const row = db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(id) as { status: string; error: string | null };
  return row.status;
};

beforeEach(async () => {
  volumes = [];
  k = fakeKomodo();
  k.api.executeTerminal.mockImplementation(async (_s?: string, command?: string) => (command?.startsWith('docker volume ls')
    ? { lines: volumes ? ['\u001b[?2004l', '', ...volumes] : [], exitCode: volumes ? 0 : 1 }
    : { lines: ['ok'], exitCode: 0 }));
  db = openDb(':memory:');
  app = await buildApp(config, db, komodoStub() as never, () => k.api as never);
  cookie = await loginCookie(app);
});
afterEach(() => app.close());

const reads = () => k.api.executeTerminal.mock.calls.map((c) => (c as unknown as string[])[1]).filter((c) => c.startsWith('docker volume'));

describe('Variable, которой нет', () => {
  it('первое применение на чистом контроллере проходит, повторный план пуст', async () => {
    await draft(singleServer());
    expect(await apply()).toBe('succeeded');
    expect([...new Set(reads())]).toEqual(["docker volume ls -q --filter 'name=^panel-db$'"]);
    expect((await plan()).steps).toEqual([]);
  });

  it('удалённая Variable формы и маркер без Variable: отказ с названием поля', async () => {
    const t = singleServer();
    t.servers[0].roles.push('test-secret');
    t.modules['test-secret'] = { config: { bot_token: 'value-1', certs: { 'panel.example.com': { key: 'pem' } } } };
    await draft(t);
    expect(await apply()).toBe('succeeded');
    k.variables.delete('TEST_SECRET_BOT_TOKEN');
    const p = await plan();
    expect(p.code).toBe(422);
    expect(p.message).toContain('test-secret: «Токен бота»');
  });

  it('ссылка без маркера: отказ', async () => {
    const t = singleServer();
    t.servers[0].roles.push('test-secret');
    t.modules['test-secret'] = {};
    await draft(t);
    expect((await plan()).message).toContain('test-secret: «Токен бота»');
  });

  it('введённый в черновике секрет (после кандидата) проходит до плана', async () => {
    const t = singleServer();
    t.servers[0].roles.push('test-secret');
    t.modules['test-secret'] = { config: { bot_token: 'value-1', certs: { 'panel.example.com': { key: 'pem' } } } };
    await draft(t);
    expect((await plan()).code).toBe(200);
  });
});

describe('сервера нет в Komodo', () => {
  it('создание отклоняется, удаление идёт', async () => {
    await draft(singleServer());
    k.api.listServers.mockImplementation(async () => []);
    expect((await plan()).message).toContain('main: подключите');
  });
});

describe('данные без секретов', () => {
  it.each(['со стеком', 'без стека'])('том без секрета, %s: отказ, ввод секрета, затем план', async (how) => {
    await draft(singleServer());
    if (how === 'со стеком') {
      expect(await apply()).toBe('succeeded');
      k.variables.delete('TEST_PANEL_APP_SECRET');
    }
    volumes = ['panel-db'];
    const p = await plan();
    expect(p.code).toBe(422);
    expect(p.secrets).toEqual([{ name: 'TEST_PANEL_APP_SECRET', module: 'test-panel', role: 'test-panel', server: 'main', secret: 'APP_SECRET' }]);
    expect((await send('POST', '/api/plan/secrets', { name: 'OTHER', value: 'x' })).statusCode).toBe(409);
    const ok = await send('POST', '/api/plan/secrets', { name: 'TEST_PANEL_APP_SECRET', value: 'old-password' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.body).not.toContain('old-password');
    expect(k.variables.get('TEST_PANEL_APP_SECRET')).toBe('old-password');
    expect(JSON.stringify([db.prepare('SELECT * FROM revisions').all(), db.prepare('SELECT * FROM procedures').all()])).not.toContain('old-password');
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary = 'Введён секрет TEST_PANEL_APP_SECRET'").get()).toEqual({ n: 1 });
    // существующая Variable не перезаписывается
    expect((await send('POST', '/api/plan/secrets', { name: 'TEST_PANEL_APP_SECRET', value: 'z' })).statusCode).toBe(409);
    expect((await plan()).code).toBe(200);
  });

  it('роль создаётся заново, секрет есть, том остался: деплой опасный', async () => {
    k.variables.set('TEST_PANEL_APP_SECRET', 'v');
    volumes = ['panel-db'];
    await draft(singleServer());
    const step = (await plan()).steps.find((s) => s.id === 'main-test-panel:stack.deploy')!;
    expect(step.dangerous).toBe(true);
    expect(step.summary).toContain('panel-db');
  });

  it('тома не прочитаны: отказ; сервер недоступен: шаги пропущены', async () => {
    await draft(singleServer());
    volumes = null;
    expect((await plan()).message).toContain('Неизвестно, остались ли');
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: 'NotOk' } }]);
    expect((await plan()).code).toBe(200);
  });

  it('обрыв после выпуска секрета и после создания тома: повтор не отклоняется', async () => {
    await draft(singleServer());
    k.api.createStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await apply()).toBe('unknown');
    expect(k.variables.has('TEST_PANEL_APP_SECRET')).toBe(true);
    k.api.deployStack.mockImplementationOnce(async () => {
      volumes = ['panel-db'];
      throw new TypeError('fetch failed');
    });
    expect(await apply()).toBe('unknown');
    expect(await apply()).toBe('succeeded');
  });
});

describe('общий секрет и недоступные серверы', () => {
  const registry = loadModules(modules);
  const two = (role: string): Topology => {
    const t = singleServer();
    t.servers = ['node1', 'node2'].map((id) => ({ id, address: '203.0.113.20', roles: [role] }));
    t.modules = { [role]: {} };
    return t;
  };
  const build = (topology: Topology, extra: object = {}) => buildPlan({ topology, applied: null, registry, volumes: { node1: new Set(), node2: new Set() }, unreachable: { node1: 'NotOk' }, komodo: { stacks: {}, variables: [] }, ...extra });

  it('секрет выпускает первая доступная роль', () => {
    expect(build(two('test-panel')).steps.filter((s) => s.kind === 'variable.create').map((s) => s.server)).toEqual(['node2']);
  });

  it('и grant', () => {
    const t = two('test-consumer');
    t.servers.push({ id: 'main', address: '203.0.113.11', roles: ['test-panel'] });
    t.modules['test-panel'] = {};
    expect(build(t, { volumes: { main: new Set() } }).steps.filter((s) => s.id.includes(':hook:grant')).map((s) => s.server)).toEqual(['node2']);
  });

  it('Variable роли на недоступном сервере и модуля без ролей план не закрывают', () => {
    const t = singleServer();
    t.servers = [{ id: 'node1', address: '203.0.113.20', roles: ['test-secret'] }];
    t.modules = { 'test-secret': { config: { bot_token: { $secret: 'set', rev: 1 } } } };
    expect(() => build(t)).not.toThrow();
    t.servers[0].roles = [];
    expect(() => build(t, { unreachable: {} })).not.toThrow();
  });

  it('обновление модуля: пропавший core_secret это отказ, токен бота нет', () => {
    const real = loadModules(resolve(import.meta.dirname, '../../../modules'));
    const t = singleServer();
    t.servers = [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'monitoring'], ingress: 'nginx' }];
    t.modules = { 'monitoring-gatus': {} };
    const update = (stacks = ['main-monitoring', 'main-backup']) => buildPlan({ topology: t, applied: t, registry: real, viaUpdate: stacks, komodo: { stacks: {}, variables: [] } });
    expect(update).toThrow('Секреты пропали из Komodo');
    // стек другого модуля в обновлении не участвует
    expect(() => update(['main-ingress'])).not.toThrow();
    t.servers[0].roles = ['controller'];
    t.modules = { backup: {} };
    expect(update).not.toThrow();
  });
});

describe('requires.min', () => {
  it('версия поставщика ниже: отказ; закрепление подходящей версии пропускает; несравнимая даёт предупреждение', async () => {
    await draft(singleServer());
    const pin = (tag: string) => {
      db.prepare('DELETE FROM image_pins').run();
      db.prepare("INSERT INTO image_pins (module, role, image, tag, digest, verified, author, created_at) VALUES ('test-panel', 'test-panel', 'example/panel', ?, 'sha256:bb', 1, 'a', 'x')").run(tag);
    };
    expect((await plan()).code).toBe(200);
    pin('1.9.9');
    expect((await plan()).message).toContain('не ниже 2.0.0');
    pin('latest');
    expect((await plan()).warnings?.join()).toContain('не сравнима');
  });
});
