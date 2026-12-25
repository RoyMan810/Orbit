// Расхождения принятых установок: вывод скрипта чтения со стенда меняется так, как его изменил бы администратор на сервере.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { buildApp } from '../app.ts';
import { applyLock } from '../apply/apply.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { adoptedStackName, emptyTopology, type Topology } from '../topology/types.ts';
import { startDriftChecker } from './drift-check.ts';
import { acceptDrift, driftOf, fillBaseline, noteEnv, noteFirewall, type DriftItem, type ServerDrift } from './drift.ts';
import { OVERRIDE, readAdoptedEnv, readAdoptedPins, readDiscovered, writeAdoptedEnv, writeAdoptedPin, writeDiscovered } from './stacks.ts';
import { overrideFile } from './version.ts';

const modulesDir = resolve(import.meta.dirname, '../../../modules');
const registry = loadModules(modulesDir);
const FIXTURE = readFileSync(join(import.meta.dirname, 'fixtures/stand-main.txt'), 'utf8');
const STACK = adoptedStackName('main', 'remnawave');
const PANEL = 'remnawave/backend';
const OLD = 'sha256:9d9daee55df5756da254a0209f322e12fb9e8b64a3187045c04db89c899cec80';
const topo = (level: 'observe' | 'manage' = 'observe'): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['panel'], ingress: 'external', adopted: [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level, roles: { panel: { containers: ['remnawave', 'remnawave-db', 'remnawave-redis'], database: { container: 'remnawave-db', database: 'postgres', user: 'postgres', image: 'postgres:18.4' }, paths: { '.env': '/opt/remnawave/.env' } } } }] }],
  modules: { remnawave: {} }, domains: { panel: 'panel.example.com' },
});

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
let host: string;
/** Вывод чтения UFW; без него правила «не прочитаны». */
let ufwOut: string;
const UFW = readFileSync(join(modulesDir, 'firewall-ufw/test/fixtures/ubuntu-24.04-inactive.txt'), 'utf8');
let secretsDir: string;
const send = (method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const apply = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));
const check = async (): Promise<ServerDrift> => { const r = await send('POST', '/api/adoption/drift/check'); expect(r.statusCode, r.body).toBe(200); return r.json().servers[0] as ServerDrift; };
const accept = (d: ServerDrift, i: DriftItem) => send('POST', '/api/adoption/drift/accept', { server: d.server, project: i.project, id: i.id, at: d.at });
const line = (name: string) => host.split('\n').find((l) => l.startsWith('{') && l.includes(`"name":"/${name}"`))!;
const edit = (name: string, f: (l: string) => string) => { host = host.replace(line(name), f(line(name))); };
const H = (c: string) => c.repeat(64);

beforeEach(async () => {
  k = fakeKomodo();
  host = FIXTURE;
  ufwOut = UFW;
  k.api.executeTerminal.mockImplementation(async (...a: unknown[]) => (a[2] === 'orbit-discover' ? { lines: host.split('\n'), exitCode: 0 } : { lines: ufwOut.split('\n'), exitCode: 0 }));
  k.api.listServers.mockImplementation(async () => [{ id: 'id-main', name: 'main', info: { state: 'Ok' } }]);
  db = openDb(':memory:');
  secretsDir = mkdtempSync(join(tmpdir(), 'orbit-drift-'));
  const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
  app = await buildApp({ ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), adminAllow: ['198.51.100.7'], modulesDir, secretsDir }, db, komodo as never, () => k.api as never);
  cookie = `orbit_session=${(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } })).cookies[0].value}`;
  apply(topo());
});
afterEach(async () => { await app.close(); rmSync(secretsDir, { recursive: true, force: true }); });

describe('сверка', () => {
  it('без изменений расхождений нет; риски: плавающий тег и порты в обход UFW, но не 443', async () => {
    expect((await check()).items).toEqual([]);
    const d = await check();
    expect(d).toMatchObject({ error: null, items: [] });
    expect(d.risks.join('\n')).toContain('panel (проект remnawave)');
    expect(d.risks.join('\n')).not.toContain('443/tcp');
  });

  it('.env, compose и образ: показаны без значений, «Принять» убирает по одному и пишет в журнал', async () => {
    await check();
    host = host.replace(/(\tAPP_SECRET\t)3d50\w+/, `$1${H('a')}`).replace(/^\/opt\/remnawave\tPANEL_DOMAIN\t\w+$/m, `/opt/remnawave\tNEW_ONE\t${H('b')}`).replace(/(\/opt\/remnawave\/docker-compose.yml\t)\w+/, `$1${H('c')}`);
    edit('remnawave-db', (l) => l.replace(/"image_id":"[^"]+"/, `"image_id":"sha256:${H('d')}"`));
    let d = await check();
    expect(d.items.map((i) => i.id)).toEqual(['image:remnawave-db', 'compose:docker-compose.yml', 'env:APP_SECRET', 'env:NEW_ONE', 'env:PANEL_DOMAIN']);
    expect(d.items.every((i) => i.accept === 'record' && i.restore === null)).toBe(true);
    expect(d.items.map((i) => i.text).join('\n')).toMatch(/APP_SECRET изменён[\s\S]*NEW_ONE добавлен[\s\S]*PANEL_DOMAIN удалён/);
    for (const i of [...d.items]) expect((await accept(d, i)).statusCode).toBe(200);
    expect((await send('GET', '/api/adoption/drift')).json().servers[0].items).toEqual([]);
    d = await check();
    expect(d.items).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE 'Принято расхождение%'").get()).toEqual({ n: 5 });
  });

  it('состав проекта: принимается новой записью топологии с прежним уровнем', async () => {
    apply(topo('manage'));
    await check();
    host = host.replaceAll('"files":"/opt/remnawave/docker-compose.yml"', '"files":"/opt/remnawave/docker-compose.yml,/opt/remnawave/prod.yml"').replace(/(^\/opt\/remnawave\t)\/opt\/remnawave\/docker-compose.yml\t\w+$/m, (l) => `${l}\n/opt/remnawave\t/opt/remnawave/prod.yml\t${H('e')}`);
    const d = await check();
    expect(d.items).toEqual([expect.objectContaining({ id: 'structure', accept: 'draft', entry: expect.objectContaining({ level: 'manage', files: ['docker-compose.yml', 'prod.yml'] }) })]);
    expect((await accept(d, d.items[0])).statusCode).toBe(409);
    const t = topo('manage');
    t.servers[0].adopted = [d.items[0].entry!];
    apply(t);
    expect((await check()).items).toEqual([]);
    // принятый файл тоже под сверкой
    host = host.replace(H('e'), H('f'));
    expect((await check()).items.map((i) => i.id)).toEqual(['compose:prod.yml']);
  });

  it('проекта нет на сервере: сказано прямо, принять нельзя', async () => {
    await check();
    host = host.replaceAll('"project":"remnawave"', '"project":"other"');
    expect((await check()).items).toEqual([expect.objectContaining({ id: 'status', accept: null, restore: null })]);
  });

  it('проверка не удалась: это ошибка, а не «расхождений нет»; прежний итог остаётся и ошибку снимает удачная проверка', async () => {
    const first = await check();
    host = 'обрыв';
    const d = await check();
    expect(d.error?.message).toBe('вывод обрезан: нет ### orbit:end');
    expect(d.at).toBe(first.at);
    host = FIXTURE;
    expect((await check()).error).toBeNull();
  });

  it('список устарел или идёт процедура: принять нельзя', async () => {
    await check();
    host = host.replace(/(\tAPP_SECRET\t)3d50\w+/, `$1${H('a')}`);
    const d = await check();
    expect((await accept({ ...d, at: 'x' }, d.items[0])).statusCode).toBe(409);
    applyLock.running = true;
    try {
      expect((await accept(d, d.items[0])).statusCode).toBe(409);
      expect((await send('POST', '/api/adoption/drift/check')).statusCode).toBe(409);
    } finally { applyLock.running = false; }
    expect((await accept(d, d.items[0])).statusCode).toBe(200);
  });
});

describe('заданное Orbit', () => {
  it('параметр .env: свою запись Orbit расхождением не считает, чужую предлагает вернуть, после «Принять» больше не предлагает', async () => {
    apply(topo('manage'));
    await check();
    noteEnv(db, { stack: STACK, server: 'main', project: 'remnawave' }, { APP_SECRET: 'v1' });
    writeAdoptedEnv(db, STACK, { APP_SECRET: 'v1' });
    expect(driftOf(db, registry, topo('manage'))[0].items).toEqual([]);
    // на сервере по-прежнему значение из снятого вывода: его и поставили мимо Orbit
    let d = await check();
    expect(d.items).toEqual([expect.objectContaining({ id: 'env:APP_SECRET', restore: 'env', text: expect.stringContaining('задавал Orbit') })]);
    expect((await accept(d, d.items[0])).statusCode).toBe(200);
    expect(readAdoptedEnv(db)).toEqual({});
    host = host.replace(/(\tAPP_SECRET\t)3d50\w+/, `$1${H('a')}`);
    d = await check();
    expect(d.items).toEqual([expect.objectContaining({ id: 'env:APP_SECRET', restore: null })]);
  });

  it('закрепление: совпадает образ и файл; изменённый файл, другой образ и запуск без файла видны', async () => {
    apply(topo('manage'));
    const pin = { image: PANEL, tag: '3.4.11', digest: OLD };
    writeAdoptedPin(db, STACK, pin);
    edit('remnawave', (l) => l.replace('"image":"remnawave/backend:3"', `"image":"${PANEL}:3.4.11@${OLD}"`));
    await check();
    const disc = readDiscovered(db).main;
    const print = disc.projects.find((p) => p.name === 'remnawave')!.print!;
    const { envHash } = await import('./drift.ts');
    let at = '2000-01-01T00:00:00Z';
    const items = (file: string | null | undefined, image = `${PANEL}:3.4.11@${OLD}`) => {
      if (file === undefined) delete print.files[OVERRIDE]; else print.files[OVERRIDE] = file;
      print.containers.remnawave.image = image;
      writeDiscovered(db, { main: { ...disc, at } });
      return driftOf(db, registry, topo('manage'))[0].items;
    };
    const good = envHash(db, overrideFile('remnawave', PANEL, pin));
    // проверка до закрепления: своё закрепление расхождением не выглядит
    expect(items(null, `${PANEL}:3`)).toEqual([]);
    at = '2100-01-01T00:00:00Z';
    expect(items(good)).toEqual([]);
    expect(items(good, `${PANEL}:3`)).toEqual([expect.objectContaining({ id: 'pin', accept: 'repin', restore: 'pin', pin: { module: 'remnawave', image: PANEL } })]);
    expect(items(H('0'))[0].text).toContain('изменён');
    expect(items(null)[0].text).toContain('удалён');
    expect(items(undefined)[0].text).toContain('запущен без файла');
    // «Наблюдение»: Orbit образ не меняет, принять = перестать считать версию закреплённой
    expect(driftOf(db, registry, topo('observe'))[0].items[0]).toMatchObject({ id: 'pin', accept: 'record', restore: null });
    expect(acceptDrift(db, registry, topo('observe'), 'main', 'remnawave', 'pin', at)).toBeNull();
    expect(readAdoptedPins(db)).toEqual({});
    expect(driftOf(db, registry, topo('observe'))[0].items).toEqual([]);
  });

  it('принятие пропавшего закрепления пишет ревизию со снимком', async () => {
    writeAdoptedPin(db, STACK, { image: PANEL, tag: '3.4.11', digest: OLD });
    await new Promise((r) => setTimeout(r, 5));
    const d = await check();
    expect((await accept(d, d.items.find((i) => i.id === 'pin')!)).statusCode).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE versions IS NOT NULL').get()).toEqual({ n: 1 });
  });

  it('UFW: чужие правила принимаются, правила Orbit возвращает план, применение Orbit расхождением не становится', async () => {
    ufwOut = '';
    await check();
    const t = topo('manage');
    t.firewall.per_server = { main: { manage: true, delete_foreign: ['ufw allow 9'] } };
    const see = (foreign: string[], orbit: string[], enabled = true, closed: { port: number; proto: string }[] = [], docker: string[] = [], docker_refused: string | null = null) => { writeDiscovered(db, { main: { ...readDiscovered(db).main, ufw: { enabled, foreign, orbit, closed, docker, docker_refused } } }); return driftOf(db, registry, t)[0].items; };
    expect(see(['ufw allow 9', 'ufw allow 80'], ['ufw allow 22'])).toEqual([]); // эталона ещё нет
    fillBaseline(db, t);
    expect(see(['ufw allow 80', 'ufw allow 81'], [], false)).toEqual([
      expect.objectContaining({ id: 'ufw:enabled', accept: 'record', restore: 'plan' }),
      expect.objectContaining({ id: 'ufw:foreign', accept: 'record', restore: null }),
      expect.objectContaining({ id: 'ufw:orbit', accept: 'record', restore: 'plan', text: expect.stringContaining('удалено «ufw allow 22»') }),
    ]);
    expect(acceptDrift(db, registry, t, 'main', null, 'ufw:foreign', readDiscovered(db).main.at)).toBeNull();
    noteFirewall(db, t, 'main', null);
    // принятие другого проекта до новой проверки не должно взять эталон из прочитанного до применения
    fillBaseline(db, t);
    expect(see(['ufw allow 80', 'ufw allow 81'], ['ufw allow 23'])).toEqual([]);
    fillBaseline(db, t);
    expect(see(['ufw allow 80', 'ufw allow 81'], ['ufw allow 22'])).toHaveLength(1);
    // блок DOCKER-USER сняли на сервере
    expect(see(['ufw allow 80', 'ufw allow 81'], ['ufw allow 23'], true, [], ['+ Docker 8080/tcp: закрыт для всех'])).toEqual([expect.objectContaining({ id: 'ufw:docker', restore: 'plan', accept: null })]);
    expect(see(['ufw allow 80', 'ufw allow 81'], ['ufw allow 23'], true, [], [], 'чужие правила')).toEqual([]);
    expect(driftOf(db, registry, t)[0].risks.join()).toContain('Orbit не закрывает: чужие правила');
    // закрытый порт перестаёт быть риском
    writeDiscovered(db, { main: { ...readDiscovered(db).main, published: [{ container: 'x', port: 8080, proto: 'tcp' }] } });
    see([], []);
    expect(driftOf(db, registry, t)[0].risks.join()).toContain('8080/tcp');
    see([], [], true, [{ port: 8080, proto: 'tcp' }]);
    expect(driftOf(db, registry, t)[0].risks.join()).not.toContain('8080/tcp');
  });
});

describe('после своих действий', () => {
  const state = (rules: [string, string | null][]) => ({ installed: true, enabled: true, ipv6: true, rules: rules.map(([raw, comment]) => ({ raw, comment })), docker: null }) as never;
  it('UFW: перемеченное и удалённое Orbit не расхождение, а вернувшееся удалённое правило видно', async () => {
    ufwOut = '';
    await check();
    const t = topo('manage');
    t.firewall.per_server = { main: { manage: true, delete_foreign: ['ufw allow 9'] } };
    writeDiscovered(db, { main: { ...readDiscovered(db).main, ufw: { enabled: true, foreign: ['ufw allow 443/tcp', 'ufw allow 9'], orbit: [], closed: [], docker: [], docker_refused: null } } });
    fillBaseline(db, t);
    const mine: [string, string | null] = ["ufw allow 443/tcp comment 'orbit:ingress'", 'orbit:ingress'];
    noteFirewall(db, t, 'main', state([mine]));
    expect(driftOf(db, registry, t)[0].items).toEqual([]);
    const d = readDiscovered(db).main;
    writeDiscovered(db, { main: { ...d, ufw: { ...d.ufw!, foreign: ['ufw allow 9'] } } });
    expect(driftOf(db, registry, t)[0].items).toEqual([expect.objectContaining({ id: 'ufw:foreign', text: expect.stringContaining('добавлено «ufw allow 9»') })]);
  });

  it('процедура прошла посреди чтения: итог не сохраняется, список прежний', async () => {
    await check();
    const before = getSetting(db, 'adoption.discovered');
    const real = k.api.executeTerminal.getMockImplementation()!;
    k.api.executeTerminal.mockImplementation(async (...a) => {
      db.prepare("INSERT INTO procedures (kind, status, started_at, finished_at, author, details) VALUES ('adopted.env', 'succeeded', 'x', ?, 'a', '{}')").run(new Date(Date.now() + 1000).toISOString());
      return real(...a);
    });
    expect((await send('POST', '/api/adoption/drift/check')).statusCode).toBe(409);
    expect((await send('POST', '/api/adoption/discover', { servers: ['main'] })).statusCode).toBe(409);
    expect(getSetting(db, 'adoption.discovered')).toBe(before);
    expect(driftOf(db, registry, topo())[0].error).toBeNull();
  });

  it('UFW не прочитан: ошибка, а прежние сведения о правилах остаются', async () => {
    await check();
    ufwOut = 'обрыв';
    const ufw = { enabled: true, foreign: ['ufw allow 1'], orbit: [], closed: [], docker: [], docker_refused: null };
    writeDiscovered(db, { main: { ...readDiscovered(db).main, ufw } });
    const d = await check();
    expect(d.error?.message).toContain('правила UFW не прочитаны');
    expect(readDiscovered(db).main.ufw).toEqual(ufw);
  });

  it('контейнер вне ролей: появился и исчез', async () => {
    await check();
    const extra = line('remnawave-redis').replace('"name":"/remnawave-redis"', '"name":"/adminer"').replace(/"image":"[^"]+"/, '"image":"adminer:5"').replace(/"id":"[^"]+"/, `"id":"${H('9')}"`);
    host = host.replace(line('remnawave-redis'), `${line('remnawave-redis')}\n${extra}`);
    let d = await check();
    expect(d.items).toEqual([expect.objectContaining({ id: 'image:adminer', accept: 'record', text: expect.stringContaining('новый контейнер adminer') })]);
    expect((await accept(d, d.items[0])).json().servers[0].items).toEqual([]);
    host = host.replace(`\n${extra}`, '');
    d = await check();
    expect(d.items).toEqual([expect.objectContaining({ id: 'image:adminer', text: expect.stringContaining('больше нет') })]);
    expect((await accept(d, d.items[0])).json().servers[0].items).toEqual([]);
  });

  it('Komodo не ответил на ручную проверку: это видно, прежний итог не выдаётся за свежий', async () => {
    await check();
    k.api.listServers.mockRejectedValueOnce(new Error('нет связи'));
    expect((await send('POST', '/api/adoption/drift/check')).statusCode).toBeGreaterThanOrEqual(500);
    expect(driftOf(db, registry, topo())[0].error?.message).toBe('нет связи');
  });
});

describe('суточная проверка', () => {
  const start = (client = async () => k.api as never) => startDriftChecker({ db, registry, log: { warn: vi.fn() }, client, tickMs: 5, firstMs: 1 });
  it('идёт сама не чаще раза в сутки и без принятых установок не запускается', async () => {
    const reads = () => k.api.executeTerminal.mock.calls.filter((c) => (c as unknown[])[2] === 'orbit-discover').length;
    apply({ ...topo(), servers: [] });
    let c = start();
    await new Promise((r) => setTimeout(r, 40));
    c.stop();
    expect(reads()).toBe(0);
    apply(topo());
    c = start();
    await vi.waitFor(() => expect(driftOf(db, registry, topo())[0].at).not.toBeNull(), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 40));
    c.stop();
    expect(reads()).toBe(1);
    expect(getSetting(db, 'incidents')).toBeNull();
  });
  it('Komodo недоступен: сервер помечен непроверенным', async () => {
    setSetting(db, 'adoption.last_check', '2020-01-01T00:00:00Z');
    const c = start(async () => { throw new Error('нет ключа'); });
    await vi.waitFor(() => expect(driftOf(db, registry, topo())[0].error?.message).toBe('нет ключа'), { timeout: 5000 });
    c.stop();
  });
});
