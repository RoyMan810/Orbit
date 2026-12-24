// Маршруты мастера принятия с настоящими модулями: вывод скрипта чтения со стенда -> записи топологии -> черновик -> план.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { buildApp } from '../app.ts';
import { applyLock } from '../apply/apply.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import type { Candidate } from './routes.ts';

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const TOKEN = 'panel-token-value';
let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
let secretsDir: string;
let outputs: Record<string, string>;
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
interface Found { server: string; error?: string; projects: Candidate[]; published: { container: string; port: number }[]; firewall: { error: string | null } }
const discover = async (...servers: string[]) => { const r = await send('POST', '/api/adoption/discover', { servers }); expect(r.statusCode, r.body).toBe(200); return r.json().servers as Found[]; };
const byName = (f: Found, name: string) => f.projects.find((p) => p.project === name)!;

function topo(entries: Candidate[]): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'main', address: '203.0.113.11', ingress: 'external', roles: entries.flatMap((e) => Object.keys(e.entry!.roles)), adopted: entries.map((e) => e.entry!) }],
    modules: Object.fromEntries(entries.flatMap((e) => e.roles.map((r) => [r.module, {}]))),
    domains: { panel: 'panel.example.com', subscription: 'sub.example.com' },
  };
}

beforeEach(async () => {
  k = fakeKomodo();
  outputs = { main: fixture('stand-main.txt'), node1: fixture('stand-node.txt') };
  k.api.executeTerminal.mockImplementation(async (...a: unknown[]) => (a[2] === 'orbit-discover' ? { lines: outputs[a[0] as string].split('\n'), exitCode: 0 } : { lines: ['ok'], exitCode: 0 }));
  k.api.listServers.mockImplementation(async () => [...['main', 'node1'].map((n) => ({ id: `id-${n}`, name: n, info: { state: 'Ok' } })), { id: 'id-off', name: 'off', info: { state: 'NotOk' } }]);
  db = openDb(':memory:');
  secretsDir = mkdtempSync(join(tmpdir(), 'orbit-adopt-'));
  const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
  const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), adminAllow: ['198.51.100.7'], modulesDir: resolve(import.meta.dirname, '../../../modules'), secretsDir };
  app = await buildApp(config, db, komodo as never, () => k.api as never);
  cookie = `orbit_session=${(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } })).cookies[0].value}`;
});
afterEach(async () => { await app.close(); rmSync(secretsDir, { recursive: true, force: true }); });

describe('обнаружение', () => {
  it('готовые записи проходят проверку черновика; план показывает отличия, остальные проекты и открытые порты', async () => {
    const [main, off] = await discover('main', 'off');
    expect(off.error).toContain('недоступен');
    expect(main.firewall.error).toBeTruthy(); // «не прочитан», а не «правил нет»
    const panel = byName(main, 'remnawave');
    expect(panel).toMatchObject({ state: 'new', status: 'recognized', refusal: null, domains: { panel: ['panel.example.com'] }, entry: { level: 'observe', roles: { panel: { containers: ['remnawave', 'remnawave-db', 'remnawave-redis'], database: { container: 'remnawave-db' } } } } });
    expect(byName(main, 'nginx')).toMatchObject({ status: 'unrecognized', entry: null });
    const bot = main.projects.find((p) => p.entry?.roles.bot)!;
    const draft = await send('PUT', '/api/draft', topo([panel, bot]));
    expect(draft.statusCode, draft.body).toBe(200);
    const plan = await send('GET', '/api/plan');
    expect(plan.statusCode, plan.body).toBe(200);
    const { warnings, steps } = plan.json() as { warnings: string[]; steps: { kind: string }[] };
    expect(steps.filter((s) => s.kind === 'stack.adopt')).toHaveLength(2);
    expect(warnings.join('\n')).toMatch(/Проект remnawave на сервере main: .*плавающий тег: remnawave\/backend:3/);
    expect(warnings.join('\n')).toMatch(/вне управления Orbit остаются .*nginx/);
    expect(warnings.join('\n')).toContain('443/tcp (remnawave-nginx)');
    expect(warnings.join('\n')).toMatch(/по обнаружению от \d{4}-/);
    // повторное обнаружение после применения: проект уже принят
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(topo([panel, bot])));
    expect(byName((await discover('main'))[0], 'remnawave').state).toBe('adopted');
  });

  it('путь с пробелом и compose-файл вне каталога: причина вместо записи', async () => {
    outputs.main = outputs.main.replaceAll('/opt/remnawave-bedolaga-telegram-bot', '/opt/my bot');
    const [main] = await discover('main');
    const bot = main.projects.find((p) => p.roles.some((r) => r.role === 'bot'))!;
    expect(bot.entry).toBeNull();
    expect(bot.refusal).toMatch(/run_directory.*\/opt\/my bot.*пробелы/);
  });

  it('скрипт чтения не сработал: ошибка сервера, прежний итог сохраняется; соль постоянна', async () => {
    await discover('main');
    const salts = () => k.api.executeTerminal.mock.calls.filter((c) => (c as unknown[])[2] === 'orbit-discover').map((c) => /SALT='([^']+)'/.exec(Buffer.from(/echo ([A-Za-z0-9+/=]+) \|/.exec(c[1]!)![1], 'base64').toString('utf8'))![1]);
    outputs.main = 'обрыв';
    expect((await discover('main'))[0].error).toContain('не удалось проверить');
    expect((await send('GET', '/api/adoption')).json().servers.main.projects.length).toBeGreaterThan(0);
    expect(new Set(salts()).size).toBe(1);
  });

  it('частично распознанный проект нельзя перевести на «Управление»', async () => {
    outputs.main = outputs.main.replaceAll('/var/lib/postgresql', '/data/pg');
    const [main] = await discover('main');
    const panel = byName(main, 'remnawave');
    expect(panel.status).toBe('partial');
    panel.entry!.level = 'manage';
    expect((await send('PUT', '/api/draft', topo([panel]))).statusCode).toBe(200);
    const plan = await send('GET', '/api/plan');
    expect(plan.statusCode).toBe(422);
    expect(plan.json().message).toContain('доступно только «Наблюдение»');
  });
});

describe('секрет модуля', () => {
  it('сохраняется в Variable и не попадает в ответы, журнал и базу; ввод виден как «задан»', async () => {
    const before = (await send('GET', '/api/adoption')).json().secrets;
    expect(before).toEqual([expect.objectContaining({ module: 'remnawave', set: false })]);
    const r = await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: TOKEN });
    expect(r.statusCode, r.body).toBe(200);
    expect(k.variables.get('REMNAWAVE_API_TOKEN')).toBe(TOKEN);
    const after = await send('GET', '/api/adoption');
    expect(after.json().secrets[0].set).toBe(true);
    const stored = JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()]);
    expect(r.body + after.body + stored).not.toContain(TOKEN);
  });
  it('перевод строки и чужой модуль отклоняются', async () => {
    expect((await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: 'a\nb' })).statusCode).toBe(400);
    expect((await send('PUT', '/api/adoption/secret', { module: 'bedolaga', value: 'a' })).statusCode).toBe(404);
    expect(k.variables.size).toBe(0);
  });
  it('панель развернул Orbit: замена отклонена; панель принята: файл секретов роли обновлён сразу', async () => {
    const save = (t: Topology) => db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x') ON CONFLICT(id) DO UPDATE SET body = excluded.body").run(JSON.stringify(t));
    const t = topo([byName((await discover('main'))[0], 'remnawave')]);
    const own = structuredClone(t);
    delete own.servers[0].adopted;
    save(own);
    expect((await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: TOKEN })).statusCode).toBe(409);
    expect(k.variables.size).toBe(0);
    // первое применение оборвалось: applied ещё нет, но стек Orbit уже создан
    db.prepare("DELETE FROM drafts WHERE id = 'applied'").run();
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('topology', ?, 'a', 'x') ON CONFLICT(id) DO UPDATE SET body = excluded.body").run(JSON.stringify(own));
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('orbit_stacks', ?, 'a', 'x')").run(JSON.stringify(['main-panel']));
    expect((await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: TOKEN })).statusCode).toBe(409);
    db.prepare("DELETE FROM drafts WHERE id = 'orbit_stacks'").run();
    save(t);
    const file = join(secretsDir, 'roles/main.remnawave.panel.json');
    mkdirSync(join(secretsDir, 'roles'), { recursive: true });
    writeFileSync(file, JSON.stringify({ API_TOKEN: 'old' }));
    expect((await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: TOKEN })).statusCode).toBe(200);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ API_TOKEN: TOKEN });
    applyLock.running = true;
    const busy = await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: 'next' });
    applyLock.running = false;
    expect(busy.statusCode).toBe(409);
    expect(k.variables.get('REMNAWAVE_API_TOKEN')).toBe(TOKEN);
    // файл не записался: Variable уже новая, администратор узнаёт, что повторить
    mkdirSync(`${file}.tmp`);
    const half = await send('PUT', '/api/adoption/secret', { module: 'remnawave', value: 'next' });
    expect(half.statusCode).toBe(500);
    expect(half.json().message).toMatch(/сохранён в Komodo.*ещё раз/);
    expect(half.body).not.toContain('next');
  });
});

it('проверка доступа: без токена отказ с причиной, хук ничего не меняет', async () => {
  const panel = byName((await discover('main'))[0], 'remnawave');
  expect((await send('PUT', '/api/draft', topo([panel]))).statusCode).toBe(200);
  const r = await send('POST', '/api/adoption/check');
  expect(r.json().checks).toEqual([{ server: 'main', role: 'panel', status: 'fail', message: expect.stringContaining('Не задан API-токен') }]);
});
