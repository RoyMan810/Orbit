// Закрепление, обновление и откат принятых ролей. Сервер подделан по записанному выводу сервера:
// деплой применяет файл закрепления, как compose, остальное (манифесты, хуки discover, разбор) настоящее.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { openDb, type Db } from '../db/index.ts';
import { UpdateFailedError } from '../komodo/client.ts';
import { loadModules } from '../modules/registry.ts';
import { adoptedStackName, emptyTopology, type AdoptedProject, type Topology } from '../topology/types.ts';
import { planUpdate, rollbackDeploy, startUpdate, type UpdateDeps, type UpdateRequest } from '../updates/module-update.ts';
import { registerUpdates } from '../updates/routes.ts';
import { runAutoUpdates } from '../updates/scheduler.ts';
import { checkVersions, releaseDigest } from '../updates/versions.ts';
import { adoptionSteps, readAdoptedPins, writeAdoptedPin, writeDiscovered } from './stacks.ts';
import { knownVersions, manualCommand, overrideFile, overrideScript, stateScript, type AdoptedChange, type Addresses } from './version.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const FIXTURE = readFileSync(join(import.meta.dirname, 'fixtures/stand-main.txt'), 'utf8');
const PANEL = 'remnawave/backend';
const BOT = 'ghcr.io/bedolaga-dev/remnawave-bedolaga-telegram-bot';
const BOT_DIR = '/opt/remnawave-bedolaga-telegram-bot';
const RUNNING = 'sha256:84019d2af92918b923b37ee5f4d68930be444ae7624f8bb0efa44466eef3f1ac';
const BOT_DIGEST = 'sha256:285c5d38b277a58afd7ef6c513e1fdcf3655fdeae175e055a16c78e73e04c961';
const NEW = `sha256:${'d'.repeat(64)}`;
const S = { panel: adoptedStackName('main', 'remnawave'), bot: adoptedStackName('main', 'remnawave-bedolaga-telegram-bot') };

const entry = (project: string, run_directory: string, file: string, role: string, containers: string[], level: 'observe' | 'manage'): AdoptedProject => ({
  project, run_directory, files: [file], level, roles: { [role]: { containers, database: { container: containers[1], database: role === 'bot' ? 'remnawave_bot' : 'postgres', user: 'u', image: 'postgres:18' } } },
});
const topo = (level: 'observe' | 'manage' = 'manage'): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{
    id: 'main', address: '203.0.113.11', roles: ['panel', 'bot'], ingress: 'external',
    adopted: [entry('remnawave', '/opt/remnawave', 'docker-compose.yml', 'panel', ['remnawave', 'remnawave-db', 'remnawave-redis'], level), entry('remnawave-bedolaga-telegram-bot', BOT_DIR, 'docker-compose.local.yml', 'bot', ['remnawave_bot', 'remnawave_bot_db', 'remnawave_bot_redis'], level)],
  }],
  modules: { remnawave: {}, bedolaga: {} },
  domains: { panel: 'panel.example.com', bot: 'bot.example.com' },
});

let db: Db;
let k: ReturnType<typeof fakeKomodo>;
/** Вывод read.sh сервера; тест меняет его, чтобы изобразить другую установку. */
let host: string;
/** Каталог проекта -> файл закрепления Orbit. */
let files: Map<string, string>;
/** Образы, на которых приложение не работает. */
let broken: Set<string>;
let foreign: boolean;
/** Id образа под локальным тегом, если он не тот, что работает. */
let retagged: string | null;
/** Ошибка деплоя: образ не скачался, контейнеры прежние. */
let deployFails: string | null;
let envFile: string;
/** Внутренний адрес панели: Docker меняет его при деплое. */
let ip: string;
const line = (container: string) => host.split('\n').find((l) => l.startsWith('{') && l.includes(`"name":"/${container}"`))!;
const image = (container: string) => (JSON.parse(line(container)) as { image: string }).image;
const setApplied = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));

beforeEach(() => {
  db = openDb(':memory:');
  k = fakeKomodo();
  host = FIXTURE;
  files = new Map();
  broken = new Set();
  foreign = false;
  retagged = null;
  deployFails = null;
  envFile = '';
  ip = '172.19.0.5';
  setApplied(topo());
  for (const s of Object.values(S)) k.stacks.set(s, { config: {}, files: new Map(), running: true });
  const main = (project: string) => (project === 'remnawave' ? 'remnawave' : 'remnawave_bot');
  k.api.executeTerminal.mockImplementation(async (_s?: string, command = '') => {
    const b64 = /echo ([A-Za-z0-9+/=]+) \|/.exec(command)?.[1];
    const script = (b64 ? Buffer.from(b64, 'base64').toString('utf8') : command).replaceAll("'", '');
    if (script.includes('### orbit:')) return { lines: host.split('\n'), exitCode: 0 };
    if (script.includes('orbit-tag:')) {
      const dir = /^cd (\S+)/m.exec(script)![1];
      const name = dir === BOT_DIR ? 'remnawave_bot' : 'remnawave';
      const file = /image: (\S+)/.exec(files.get(dir) ?? '')?.[1];
      const tag = `orbit-tag: ${retagged ?? (JSON.parse(line(name)) as { image_id: string }).image_id}`;
      if (foreign) return { lines: [tag, 'orbit: в каталоге проекта есть docker-compose.override.yml, созданный или исправленный не Orbit'], exitCode: 1 };
      return { lines: [tag, `orbit-env: ${envFile}`, ...(file ? [`orbit-file: ${file}`] : [])], exitCode: 0 };
    }
    if (script.includes('orbit-ip:')) return { lines: [`orbit-ip: remnawave-network /remnawave ${ip}`], exitCode: 0 };
    if (script.includes('orbit-now:')) {
      const c = JSON.parse(line(/remnawave_bot/.test(script) ? 'remnawave_bot' : 'remnawave')) as { image: string; image_id: string };
      return { lines: [`orbit-now: ${c.image} ${c.image_id}`], exitCode: 0 };
    }
    if (script.includes('.orbit-pin.') || script.includes('rm -f docker-compose.override.yml')) {
      if (foreign) return { lines: ['orbit: в каталоге проекта уже есть docker-compose.override.yml, созданный не Orbit'], exitCode: 1 };
      const dir = /^cd (\S+)/.exec(script)![1];
      const body = /echo ([A-Za-z0-9+/=]+) \| base64 -d > "\$tmp"/.exec(script)?.[1];
      if (body) files.set(dir, Buffer.from(body, 'base64').toString('utf8')); else files.delete(dir);
      return { lines: [], exitCode: 0 };
    }
    const project = /compose\.project=([\w-]+)/.exec(script)?.[1];
    if (project) return { lines: [`c /${main(project)} ${image(main(project))} t t 0 running`, `c /${main(project)}_db id t t 0 running`], exitCode: 0 };
    if (command.includes('health=')) return { lines: ['health=healthy'], exitCode: 0 };
    if (command.includes('docker inspect')) {
      const [name] = ['remnawave_bot', 'remnawave'].filter((n) => script.includes(`${n} `));
      return { lines: [`/${name} ${broken.has(image(name)) ? 'restarting' : 'running'} 0`], exitCode: 0 };
    }
    return { lines: ['ok'], exitCode: 0 };
  });
  const deploy = k.api.deployStack.getMockImplementation()!;
  k.api.deployStack.mockImplementation(async (stack: string) => {
    if (deployFails) throw new UpdateFailedError({ logs: [{ stage: 'compose up', stderr: deployFails }] } as never);
    const c = k.stacks.get(stack)!.config as { run_directory: string; project_name: string; file_paths: string[] };
    const name = main(c.project_name);
    const pinned = c.file_paths.includes('docker-compose.override.yml') ? /image: (\S+)/.exec(files.get(c.run_directory)!)![1] : image0(name);
    host = host.replace(line(name), line(name).replace(`"image":"${image(name)}"`, `"image":"${pinned}"`));
    return deploy(stack);
  });
  const image0 = (name: string) => (name === 'remnawave' ? 'remnawave/backend:3' : 'remnawave-bedolaga-telegram-bot-bot');
});
afterEach(() => vi.unstubAllGlobals());

const deps = (over: Partial<UpdateDeps> = {}): UpdateDeps => ({
  db, registry, config: { secretsDir: '/nonexistent', dataDir: '/nonexistent', komodoUrl: 'https://k' }, log: { warn: vi.fn(), error: vi.fn() } as never, client: k.api as never,
  poll: { intervalMs: 1 }, healthWatchMs: 0, sleep: async () => {}, backup: async () => ({ ok: true, backupId: 7 }), ...over,
});
const pinPanel: UpdateRequest = { module: 'remnawave', image: PANEL, stack: S.panel };
const pinBot: UpdateRequest = { module: 'bedolaga', image: BOT, stack: S.bot };
const toNew: UpdateRequest = { module: 'remnawave', image: PANEL, tag: '3.5.0', digest: NEW, confirm_unverified: true };
async function run(req: UpdateRequest, over: Partial<UpdateDeps> = {}) {
  const d = deps(over);
  const plan = await planUpdate(d, req);
  const { id, done } = startUpdate(d, plan, 'admin');
  const result = await done;
  const row = db.prepare('SELECT error, details FROM procedures WHERE id = ?').get(id) as { error: string | null; details: string };
  return { plan, result, id, error: row.error, details: JSON.parse(row.details) as { stacks: { state: string; detail?: string }[]; adopted: Record<string, AdoptedChange>; addresses: Record<string, Addresses>; warnings: string[]; needs_restore?: boolean } };
}
const refusal = async (req: UpdateRequest) => planUpdate(deps(), req).then(() => 'план построен', (e: Error) => e.message);

describe('закрепление', { timeout: 60_000 }, () => {
  it('пишет работающий digest, один деплой своего проекта, стек Komodo получает файл закрепления', async () => {
    const r = await run(pinPanel);
    expect(r.result, r.error ?? '').toBe('succeeded');
    expect(r.plan).toMatchObject({ to: { tag: '3.4.11', digest: RUNNING }, backup_servers: ['main'], stacks: [{ stack: S.panel, migrates_on_start: false }] });
    expect(r.plan.steps).toEqual([expect.objectContaining({ dangerous: true, diff: expect.stringContaining(`+    image: ${PANEL}:3.4.11@${RUNNING}`) })]);
    expect(image('remnawave')).toBe(`${PANEL}:3.4.11@${RUNNING}`);
    expect(k.calls.filter((c) => c.startsWith('deployStack'))).toEqual([`deployStack:${S.panel}`]);
    expect(k.stacks.get(S.panel)!.config).toMatchObject({ file_paths: ['docker-compose.yml', 'docker-compose.override.yml'], environment: '', auto_pull: false, run_build: false });
    expect(readAdoptedPins(db)[S.panel]).toMatchObject({ image: PANEL, tag: '3.4.11', digest: RUNNING });
    expect(db.prepare('SELECT COUNT(*) AS n FROM image_pins').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM maintenance_windows').get()).toEqual({ n: 0 });
    expect(await refusal(pinPanel)).toContain('уже закреплена');
  });

  it('следующий план не предлагает убрать файл закрепления из стека', async () => {
    await run(pinPanel);
    k.stacks.get(S.bot)!.config = {}; // бот не принимался через план: его шаг здесь не проверяется
    const input = { topology: topo(), applied: topo(), registry, komodo: { stacks: Object.fromEntries([...k.stacks].map(([n, s]) => [n, { name: n, config: s.config }])), variables: [], servers: [] } };
    const mine = (adoptedPins?: object) => adoptionSteps({ ...input, adoptedPins } as never, [], []).head.filter((s) => s.kind === 'stack.adopt' && s.stack === S.panel);
    expect(mine(readAdoptedPins(db))).toEqual([]);
    expect(mine()).toHaveLength(1);
  });

  it('бот, собранный на сервере, переходит на опубликованный образ той же версии', async () => {
    host = host.replaceAll('5.3.0', '5.4.0'); // версия из images.lock: digest берётся оттуда, без обращения к реестру
    const r = await run(pinBot);
    expect(r.result, r.error ?? '').toBe('succeeded');
    expect(r.plan).toMatchObject({ from: { tag: '5.4.0 (собран на сервере)' }, to: { tag: 'v5.4.0', digest: BOT_DIGEST }, verified: true });
    expect(r.plan.steps[0]).toMatchObject({ dangerous: true, summary: expect.stringContaining('опубликованным той же версии') });
    expect(r.plan.notes.join()).toContain('docker compose -f docker-compose.local.yml -f docker-compose.override.yml up -d');
    expect(files.get(BOT_DIR)).toContain('build: !reset null');
    expect(image('remnawave_bot')).toBe(`${BOT}:v5.4.0@${BOT_DIGEST}`);
  });

  it.each([
    ['правки в клоне', (h: string) => h.replace(`${BOT_DIR}\tref\tv5.3.0\tv5.3.0`, `$&\n${BOT_DIR}\tM\tapp/bot.py`), 'есть правки (app/bot.py)'],
    ['клон не на теге', (h: string) => h.replace('ref\tv5.3.0\tv5.3.0', 'ref\tv5.3.0-4-gabc\t'), 'клон не на теге'],
    ['каталог не клон', (h: string) => h.replace(`${BOT_DIR}\tref\tv5.3.0\tv5.3.0\n`, ''), 'не клон git'],
    ['клон обновлён, образ старый', (h: string) => h.replace('ref\tv5.3.0\tv5.3.0', 'ref\tv5.4.0\tv5.4.0'), 'работает образ версии 5.3.0, а клон на теге v5.4.0'],
    ['версия неизвестна', (h: string) => h.replace('"version_label":"v5.3.0"', '"version_label":""'), 'определить не удалось'],
  ])('бот: %s, отказ без изменений', async (_n, change, expected) => {
    host = change(host);
    expect(await refusal(pinBot)).toContain(expected);
    expect(k.calls.some((c) => /^(update|deploy)Stack/.test(c))).toBe(false);
  });

  it('digest работающего образа неизвестен, проект изменился, копию не сделать, уровень «Наблюдение»: отказ', async () => {
    host = host.replace(`["${PANEL}@${RUNNING}"]`, '[]');
    expect(await refusal(pinPanel)).toContain('digest работающего образа неизвестен');
    host = FIXTURE.replaceAll('"dir":"/opt/remnawave"', '"dir":"/opt/other"');
    expect(await refusal(pinPanel)).toContain('изменился после принятия');
    const t = topo();
    delete t.servers[0].adopted![0].roles.panel.database;
    setApplied(t);
    host = FIXTURE;
    expect(await refusal(pinPanel)).toContain('не может сделать копию');
    setApplied(topo('observe'));
    expect(await refusal(pinPanel)).toContain('«Наблюдение»');
  });

  it('чужой override: отказ при построении плана, с готовым фрагментом', async () => {
    foreign = true;
    const e = await refusal(pinPanel);
    expect(e).toContain('исправленный не Orbit');
    expect(e).toContain(`services: {"remnawave": {image: "${PANEL}:3.4.11@${RUNNING}", build: !reset null}}`);
  });

  it.each<[string, () => void, string]>([
    ['запущен с другими compose-файлами', () => { host = host.replaceAll('"files":"/opt/remnawave/docker-compose.yml"', '"files":"/opt/remnawave/docker-compose.yml,/opt/remnawave/prod.yml"'); }, 'compose-файлы (сейчас docker-compose.yml, prod.yml)'],
    ['часть контейнеров остановлена', () => { host = host.replace(line('remnawave-redis'), line('remnawave-redis').replace('"running"', '"exited"')); }, 'не работают контейнеры remnawave-redis'],
    ['запущен с --env-file', () => { envFile = '/root/prod.env'; }, '--env-file /root/prod.env'],
    ['образ скачан, но не запущен', () => { retagged = `sha256:${'9'.repeat(64)}`; }, 'указывает не на работающий образ'],
    ['база сменилась', () => { host = host.replace('POSTGRES_DB\tpostgres', 'POSTGRES_DB\tother'); }, 'изменился после принятия: база данных'],
  ])('%s: отказ', async (_n, change, expected) => {
    change();
    expect(await refusal(pinPanel)).toContain(expected);
  });

  it.each<[string, () => void, string]>([
    ['уровень вернули на «Наблюдение»', () => { setApplied(topo('observe')); }, '«Наблюдение»'],
    ['появился чужой override', () => { foreign = true; }, 'исправленный не Orbit'],
    ['контейнер пересоздан на другом образе', () => { host = host.replaceAll(RUNNING, NEW).replace(line('remnawave'), line('remnawave').replace(/"image_id":"[^"]+"/, '"image_id":"sha256:other"')); }, 'постройте его заново'],
  ])('после плана %s: ничего не меняется', async (_n, change, expected) => {
    const r = await run(pinPanel, { backup: async () => { change(); return { ok: true, backupId: 7 }; } });
    expect(r.result).toBe('failed');
    expect(r.error).toContain(expected);
    expect(k.calls.some((c) => /^(update|deploy)Stack/.test(c))).toBe(false);
    expect(files.size).toBe(0);
    expect(readAdoptedPins(db)).toEqual({});
  });

  it('Komodo не принял стек: файл убран, деплоя не было', async () => {
    k.api.updateStack.mockRejectedValueOnce(new Error('нет связи'));
    const r = await run(pinPanel);
    expect(r.result).toBe('failed');
    expect(r.error).toContain('Контейнер remnawave не менялся');
    expect(k.calls.some((c) => c.startsWith('deployStack'))).toBe(false);
    expect(files.size).toBe(0);
    expect(readAdoptedPins(db)).toEqual({});
  });

  it('деплой запустил не тот образ: это сбой, а не успех', async () => {
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockImplementationOnce(async (stack: string) => { files.set('/opt/remnawave', `image: ${PANEL}:3.4.11@${NEW}`); return deploy(stack); });
    const r = await run(pinPanel);
    expect(r.result).toBe('rolled_back');
    expect(r.error).toContain('не на том образе');
  });

  it('контейнер не поднялся с закреплением: Orbit убирает файл и возвращает прежний образ', async () => {
    broken.add(`${PANEL}:3.4.11@${RUNNING}`);
    const r = await run(pinPanel);
    expect(r.result).toBe('rolled_back');
    expect(image('remnawave')).toBe('remnawave/backend:3');
    expect(files.size).toBe(0);
    expect(k.stacks.get(S.panel)!.config.file_paths).toEqual(['docker-compose.yml']);
    expect(readAdoptedPins(db)).toEqual({});
  });

  it('копия не сделана: закрепления нет', async () => {
    const r = await run(pinPanel, { backup: async () => ({ ok: false, error: 'нет места' }) });
    expect(r.result).toBe('failed');
    expect(r.error).toContain('нет места');
    expect(files.size).toBe(0);
  });
});

describe('«Вернуть» закреплённую версию', { timeout: 60_000 }, () => {
  const restore: UpdateRequest = { ...pinPanel, restore: true };
  /** Администратор запустил проект без файла закрепления. */
  const manual = (img: string, id: string, version: string) => {
    files.clear();
    host = host.replace(line('remnawave'), line('remnawave').replace(/"image":"[^"]+"/, `"image":"${img}"`)).replaceAll(RUNNING, id).replaceAll('3.4.11', version);
  };

  it('работает более старая версия: возвращается закреплённая', async () => {
    await run(pinPanel);
    manual(`${PANEL}:3.4.0`, NEW, '3.4.0');
    const r = await run(restore);
    expect(r.result, r.error ?? '').toBe('succeeded');
    expect(r.plan).toMatchObject({ from: { tag: '3.4.0' }, to: { tag: '3.4.11', digest: RUNNING }, stacks: [{ migrates_on_start: true }] });
    expect(r.plan.steps[0].summary).toContain('Вернуть версию');
    expect(image('remnawave')).toBe(`${PANEL}:3.4.11@${RUNNING}`);
    expect(readAdoptedPins(db)[S.panel]).toMatchObject({ tag: '3.4.11', digest: RUNNING });
  });

  it('удалён только файл закрепления: возвращается без смены версии', async () => {
    await run(pinPanel);
    files.clear();
    const r = await run(restore);
    expect(r.result, r.error ?? '').toBe('succeeded');
    expect(files.get('/opt/remnawave')).toContain(`${PANEL}:3.4.11@${RUNNING}`);
  });

  it.each([['более новая', '3.5.0', 'сейчас работает 3.5.0'], ['предварительная', '3.5.0-rc.1', 'сейчас работает 3.5.0-rc.1'], ['неизвестная', '', 'номер которой неизвестен']])('%s версия могла изменить базу: отказ', async (_n, version, expected) => {
    await run(pinPanel);
    manual(`${PANEL}:3`, NEW, version);
    expect(await refusal(restore)).toContain(expected);
  });

  it('образ не скачался: учёт закрепления цел, повтор проходит', async () => {
    await run(pinPanel);
    manual(`${PANEL}:3.4.0`, NEW, '3.4.0');
    deployFails = 'toomanyrequests';
    expect((await run(restore)).result).toBe('failed');
    expect(files.size).toBe(0);
    expect(readAdoptedPins(db)[S.panel]).toMatchObject({ tag: '3.4.11', digest: RUNNING });
    deployFails = null;
    expect((await run(restore)).result).toBe('succeeded');
  });

  it('возвращать нечего, версия уже работает, чужой файл: отказ', async () => {
    expect(await refusal(restore)).toContain('возвращать нечего');
    await run(pinPanel);
    expect(await refusal(restore)).toContain('уже работает');
    files.clear();
    foreign = true;
    expect(await refusal(restore)).toContain('исправленный не Orbit');
  });
});

describe('обновление', { timeout: 60_000 }, () => {
  it('без закрепления отказ с причиной, после него меняется только версия', async () => {
    expect(await refusal(toNew)).toContain('сначала закрепите');
    await run(pinPanel);
    const r = await run(toNew);
    expect(r.result, r.error ?? '').toBe('succeeded');
    expect(r.plan).toMatchObject({ from: { tag: '3.4.11' }, stacks: [{ stack: S.panel, migrates_on_start: true }] });
    expect(r.plan.notes.join()).toContain('github.com/remnawave/backend/releases');
    expect(image('remnawave')).toBe(`${PANEL}:3.5.0@${NEW}`);
    expect(await refusal(toNew)).toContain('уже на этой версии');
  });

  it('сбой новой версии с миграциями: решение администратора, затем откат на прежний digest', async () => {
    await run(pinPanel);
    broken.add(`${PANEL}:3.5.0@${NEW}`);
    const r = await run(toNew);
    expect(r.result).toBe('needs_restore');
    expect(image('remnawave')).toBe(`${PANEL}:3.5.0@${NEW}`);
    const back = await rollbackDeploy(deps(), { module: 'remnawave', image: PANEL, before: null, st: { stack: S.panel, server: 'main', role: 'panel' }, outcomes: [], parent: r.id, author: 'admin', adopted: r.details.adopted[S.panel] });
    expect(back).toEqual({ ok: true, detail: '' });
    expect(image('remnawave')).toBe(`${PANEL}:3.4.11@${RUNNING}`);
    expect(readAdoptedPins(db)[S.panel]).toMatchObject({ tag: '3.4.11', digest: RUNNING });
  });

  it('адрес панели сменился: предупреждение есть после обновления и после отката с копией, сверка с адресом до первого деплоя', async () => {
    await run(pinPanel);
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockImplementation(async (stack: string) => { ip = '172.19.0.2'; return deploy(stack); });
    broken.add(`${PANEL}:3.5.0@${NEW}`);
    const r = await run(toNew);
    expect(r.result).toBe('needs_restore');
    const args = { module: 'remnawave', image: PANEL, before: null, st: { stack: S.panel, server: 'main', role: 'panel' }, outcomes: [], parent: r.id, author: 'admin', adopted: r.details.adopted[S.panel], addresses: r.details.addresses[S.panel] };
    expect(await rollbackDeploy(deps(), args)).toEqual({ ok: true, detail: expect.stringContaining('сменился внутренний адрес контейнеров remnawave') });
    broken.clear();
    ip = '172.19.0.5';
    const again = await run(toNew);
    expect([again.result, again.details.warnings.join()]).toEqual(['succeeded', expect.stringContaining('502')]);
  });

  it('образ не скачался: база не мигрировала, возвращены только файлы, строки .env не показаны', async () => {
    await run(pinPanel);
    const deploys = k.calls.filter((c) => c.startsWith('deployStack')).length;
    deployFails = 'toomanyrequests; invalid interpolation JWT_SECRET=abc';
    const r = await run(toNew);
    expect(r.result).toBe('failed');
    expect(r.details.needs_restore).toBeUndefined();
    expect(r.error).toContain('ограничил число загрузок');
    expect(JSON.stringify([r.error, r.details])).not.toContain('JWT_SECRET');
    expect(k.calls.filter((c) => c.startsWith('deployStack'))).toHaveLength(deploys);
    expect(files.get('/opt/remnawave')).toContain(`3.4.11@${RUNNING}`);
    expect(readAdoptedPins(db)[S.panel]).toMatchObject({ tag: '3.4.11' });
    deployFails = null;
    expect((await run(toNew)).result).toBe('succeeded');
  });

  it('учёт и файл ушли вперёд, работает прежняя версия: закрепление заново откатывается на неё, а не на исходный тег', async () => {
    await run(pinPanel);
    writeAdoptedPin(db, S.panel, { image: PANEL, tag: '3.5.0', digest: NEW });
    files.set('/opt/remnawave', overrideFile('remnawave', PANEL, { tag: '3.5.0', digest: NEW }));
    expect(await refusal(toNew)).toContain('закрепите работающую версию заново');
    const r = await run(pinPanel);
    expect(r.result).toBe('succeeded');
    expect(r.details.adopted[S.panel].before).toEqual({ tag: '3.4.11', digest: RUNNING });
    // то же, если администратор удалил файл
    files.clear();
    expect(await refusal(toNew)).toContain('закрепите работающую версию заново');
    expect((await run(pinPanel)).details.adopted[S.panel].before).toEqual({ tag: '3.4.11', digest: RUNNING });
  });

  it('понижения версии нет; автообновление принятую установку не меняет и называет причину', async () => {
    await run(pinPanel);
    expect(await refusal({ ...toNew, tag: '3.4.0' })).toContain('работает более новая версия 3.4.11');
    const t = topo();
    t.modules.remnawave = { auto_update: true };
    setApplied(t);
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('remnawave', 'panel', ?, '3.4.0', '', '3.4.11', ?, 1, 'x')").run(PANEL, NEW);
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'updates.auto_refusal.remnawave'").get()).toMatchObject({ value: expect.stringContaining('принятые установки не меняет') });
    expect(image('remnawave')).toBe(`${PANEL}:3.4.11@${RUNNING}`);
  });

  it('три ноды: меняется только отставшая принятая, более новая и стек Orbit на этой же версии остаются', async () => {
    const NODE = 'remnawave/node';
    const lock = { tag: '3.4.6', digest: 'sha256:3d5fde656a36920f53c5c080f2dc821df8318f453803b07c4e5242752a549d69' };
    const base = readFileSync(join(import.meta.dirname, 'fixtures/stand-node.txt'), 'utf8');
    const pins: Record<string, { tag: string; digest: string }> = { old: { tag: '3.4.0', digest: RUNNING }, fresh: { tag: '9.0.0', digest: NEW } };
    const node = (id: string, n: number, adopted = true) => ({ id, address: `203.0.113.${n}`, roles: ['node'], ...(adopted ? { adopted: [{ project: 'remnanode', run_directory: '/opt/remnanode', files: ['docker-compose.yml'], level: 'manage' as const, roles: { node: { containers: ['remnanode'] } } }] } : {}) });
    const t = topo();
    setApplied({ ...t, servers: [...t.servers, node('old', 21), node('fresh', 22), node('mine', 23, false)] });
    for (const [s, v] of Object.entries(pins)) writeAdoptedPin(db, adoptedStackName(s, 'remnanode'), { image: NODE, ...v });
    k.api.executeTerminal.mockImplementation(async (server?: string, command = '') => {
      const b64 = /echo ([A-Za-z0-9+/=]+) \|/.exec(command)?.[1];
      const script = b64 ? Buffer.from(b64, 'base64').toString('utf8') : command;
      const ref = `${NODE}:${pins[server!].tag}@${pins[server!].digest}`;
      return { lines: script.includes('### orbit:') ? base.replace('"image":"remnawave/node:latest"', `"image":"${ref}"`).split('\n') : [`orbit-file: ${ref}`], exitCode: 0 };
    });
    const plan = await planUpdate(deps(), { module: 'remnawave', image: NODE, ...lock });
    expect(plan.stacks.map((s) => s.server)).toEqual(['old']);
    expect(plan.notes.join()).toContain('работает более новая версия 9.0.0');
  });

  it('обнаружение новее закрепления и видит другую версию: экран не показывает её закреплённой', async () => {
    await run(pinPanel);
    const seen = (at: string, version: string) => {
      writeDiscovered(db, { main: { at, published: [], projects: [{ name: 'remnawave', status: 'recognized', orbit: false, notes: [], roles: [{ role: 'panel', version, built: false }] }] } });
      return knownVersions(db, registry, topo(), 'remnawave', PANEL)[0];
    };
    expect(seen('2000-01-01T00:00:00Z', '3.4.0')).toMatchObject({ drifted: false, current: { tag: '3.4.11' } });
    expect(seen('2999-01-01T00:00:00Z', '3.4.11')).toMatchObject({ drifted: false, seen_at: null });
    expect(seen('2999-01-01T00:00:00Z', '3.4.0')).toMatchObject({ drifted: true, pin: null, current: { tag: '3.4.0' }, seen_at: '2999-01-01T00:00:00Z' });
  });

  it('контейнер запустили вручную на другом образе: обновление просит закрепить заново', async () => {
    await run(pinPanel);
    host = FIXTURE.replaceAll(RUNNING, `sha256:${'e'.repeat(64)}`);
    expect(await refusal(toNew)).toContain('закрепите работающую версию заново');
    expect((await run(pinPanel)).result).toBe('succeeded');
  });

  it('проверка версий сравнивает с работающей версией, а не с images.lock', async () => {
    writeDiscovered(db, { main: { at: 'x', published: [], projects: [{ name: 'remnawave', status: 'recognized', orbit: false, notes: [], roles: [{ role: 'panel', version: '3.4.0', built: false }] }] } });
    const f = (async (url: string) => new Response(JSON.stringify(url.includes('/token') ? { token: 'T' } : url.includes('/tags') ? [{ name: '9.0.0' }] : { tag_name: '3.4.11' }), { headers: { 'docker-content-digest': NEW } })) as never;
    await checkVersions({ db, registry, log: { warn: vi.fn() }, fetch: f });
    // 3.4.11 есть в images.lock: digest из релиза, а не из реестра (NEW)
    expect(db.prepare('SELECT current_tag, available_tag, available_digest FROM versions WHERE image = ?').get(PANEL)).toEqual({ current_tag: '3.4.0', available_tag: '3.4.11', available_digest: releaseDigest(registry, 'remnawave', PANEL, '3.4.11') });
  });

  it('API: экран видит принятые установки, закрепление идёт через план и подтверждение', async () => {
    const app = Fastify();
    app.addHook('onRequest', async (req) => { Object.assign(req, { session: { username: 'admin', jwt: 'j', checkedAt: 0 } }); });
    registerUpdates(app, { ...deps(), clientFor: () => k.api as never });
    writeDiscovered(db, { main: { at: '2026-01-01T00:00:00Z', published: [], projects: [{ name: 'remnawave-bedolaga-telegram-bot', status: 'recognized', orbit: false, notes: [], roles: [{ role: 'bot', version: '5.3.0', built: true }] }] } });
    const row = async () => {
      const { modules } = (await app.inject({ url: '/api/updates' })).json() as { modules: { roles: { images: { image: string; current_tag: string | null; status: string; adopted: object[] }[] }[] }[] };
      return modules.flatMap((m) => m.roles.flatMap((r) => r.images)).find((i) => i.image === BOT)!;
    };
    expect(await row()).toMatchObject({ current_tag: null, status: 'unknown', adopted: [{ stack: S.bot, level: 'manage', pinned: false, built: true, tag: 'v5.3.0', outdated: false }] });
    const post = (extra: object) => app.inject({ method: 'POST', url: '/api/updates/pin', payload: { module: 'bedolaga', image: BOT, stack: S.bot, ...extra } });
    const first = (await post({})).json() as { plan: { hash: string; _adopted?: object }; needs_confirm: string[] };
    expect(first.needs_confirm).toContain('confirm_dangerous');
    expect(first.plan._adopted).toBeUndefined();
    expect((await post({ confirm: true, hash: first.plan.hash })).statusCode).toBe(400);
    const { procedure_id } = (await post({ confirm: true, hash: first.plan.hash, confirm_dangerous: true })).json() as { procedure_id: number };
    await vi.waitFor(() => expect(db.prepare('SELECT status FROM procedures WHERE id = ?').get(procedure_id)).toEqual({ status: 'succeeded' }), { timeout: 15_000 });
    expect(await row()).toMatchObject({ adopted: [{ pinned: true, built: false, tag: 'v5.3.0' }] });
  });

  it('снятие с управления стирает учёт закрепления, запись и удаление не задевают соседей', () => {
    writeAdoptedPin(db, 'a', { image: 'i', tag: '1', digest: NEW });
    writeAdoptedPin(db, 'b', { image: 'i', tag: '2', digest: NEW });
    writeAdoptedPin(db, 'a', null);
    expect(Object.keys(readAdoptedPins(db))).toEqual(['b']);
  });
});

describe.skipIf(spawnSync('bash', ['-c', 'true']).status !== 0)('скрипт закрепления в bash', { timeout: 60_000 }, () => {
  let dir: string;
  const posix = (p: string) => p.replaceAll('\\', '/');
  const contents = overrideFile('bot', BOT, { tag: 'v5.3.0', digest: BOT_DIGEST });
  const project = () => ({ project: "p'1", run_directory: posix(join(dir, 'pro ject')), files: ['compose.yaml'], level: 'manage' as const, roles: {} });
  const exec = (body: string | null, compose = 0, script = overrideScript(project(), 'bot', body)) => {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'docker'), `#!/bin/bash\necho "$*" >> '${posix(dir)}/calls'\necho 'SECRET из .env' >&2\nexit ${compose}\n`, { mode: 0o755 });
    // PATH дополняется внутри bash: у Windows и Git Bash разная запись путей
    return spawnSync('bash', ['-c', `export PATH="$(cd '${posix(bin)}' && pwd):$PATH"\n${script}`], { encoding: 'utf8' });
  };
  const override = () => join(dir, 'pro ject', 'docker-compose.override.yml');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-pin-'));
    mkdirSync(join(dir, 'pro ject'));
    writeFileSync(join(dir, 'pro ject', 'compose.yaml'), 'services: {}\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('создаёт, заменяет и убирает свой файл, временных не остаётся', () => {
    expect(exec(contents)).toMatchObject({ status: 0 });
    expect(readFileSync(override(), 'utf8')).toBe(contents);
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toMatch(/^compose -p p'1 -f compose\.yaml -f \.orbit-pin\.\w+ config -q\n$/);
    expect(exec(contents.replace('v5.3.0', 'v5.4.0')).status).toBe(0);
    expect(readFileSync(override(), 'utf8')).toContain('v5.4.0');
    expect(exec(null).status).toBe(0);
    expect(readdirSync(join(dir, 'pro ject'))).toEqual(['compose.yaml']);
  });

  it.each(['docker-compose.override.yml', 'compose.override.yaml'])('чужой %s не тронут', (name) => {
    writeFileSync(join(dir, 'pro ject', name), 'services: {}\n');
    for (const body of [contents, null]) {
      const r = exec(body);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain(`есть ${name}, созданный или исправленный не Orbit`);
    }
    expect(readFileSync(join(dir, 'pro ject', name), 'utf8')).toBe('services: {}\n');
  });

  it('в файл Orbit дописали своё: он не перезаписан и не удалён; чтение состояния видит версию', () => {
    exec(contents);
    const state = () => exec(null, 0, stateScript(project(), 'bot', 'c', 'i'));
    expect(state()).toMatchObject({ status: 0, stdout: expect.stringContaining(`orbit-file: ${BOT}:v5.3.0@${BOT_DIGEST}`) });
    writeFileSync(override(), `${contents}    ports: ["1:1"]\n`);
    for (const r of [exec(contents), exec(null), state()]) expect(r).toMatchObject({ status: 1, stdout: expect.stringContaining('исправленный не Orbit') });
    expect(readFileSync(override(), 'utf8')).toContain('ports');
  });

  it('compose не принял файлы: прежнее закрепление остаётся, текст ошибки не показан', () => {
    exec(contents);
    const r = exec(contents.replace('v5.3.0', 'v9'), 1);
    expect(r.status).toBe(1);
    expect(r.stdout + r.stderr).not.toContain('SECRET');
    expect(readFileSync(override(), 'utf8')).toBe(contents);
    expect(existsSync(join(dir, 'pro ject')) && readdirSync(join(dir, 'pro ject')).length).toBe(2);
  });
});

it('команда ручного запуска нужна, только если compose сам не найдёт файл закрепления', () => {
  const e = (files: string[]) => ({ project: 'p', run_directory: '/p', files, level: 'manage' as const, roles: {} });
  expect(manualCommand(e(['docker-compose.yml']))).toBeNull();
  expect(manualCommand(e(['compose.yaml', 'docker-compose.override.yml']))).toBeNull();
  expect(manualCommand(e(['docker-compose.yml', 'prod.yml']))).toBe('docker compose -f docker-compose.yml -f prod.yml -f docker-compose.override.yml up -d');
});
