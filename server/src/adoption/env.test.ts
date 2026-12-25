// Параметры .env принятой установки: dotenv.sh работает в настоящем bash над временным каталогом, сервер вокруг него подделан.
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { openDb, type Db } from '../db/index.ts';
import { UpdateFailedError } from '../komodo/client.ts';
import { loadModules } from '../modules/registry.ts';
import { adoptedStackName, emptyTopology, type Topology } from '../topology/types.ts';
import type { UpdateDeps } from '../updates/module-update.ts';
import { registerAdoptedEnv } from './env.ts';
import { setSetting } from '../setup/index.ts';
import { readAdoptedEnv } from './stacks.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const FIXTURE = readFileSync(join(import.meta.dirname, 'fixtures/stand-main.txt'), 'utf8');
const STACK = adoptedStackName('main', 'remnawave');
const URL = `/api/adoption/env/${STACK}`;
const TOKEN = '1234567:AAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ENV = `# панель\nAPP_PORT=3000\nIS_TELEGRAM_NOTIFICATIONS_ENABLED=false # уведомления\nTELEGRAM_BOT_TOKEN="change_me"\nDATABASE_URL="postgresql://u:p$x@db"\n`;
const topo = (level: 'observe' | 'manage'): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['panel'], ingress: 'external', adopted: [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level, roles: { panel: { containers: ['remnawave', 'remnawave-db', 'remnawave-redis'], database: { container: 'remnawave-db', database: 'postgres', user: 'postgres', image: 'postgres:18.4' } } } }] }],
  modules: { remnawave: {} }, domains: { panel: 'panel.example.com' },
});

let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let dir: string;
/** env, с которым запущен контейнер. */
let container: string;
let starts: number;
/** env соседнего контейнера remnawave-db. */
let dbEnv: string;
let broken: (env: string) => boolean;
/** Чужой docker-compose.override.yml, с которым запущен проект. */
let foreign: boolean;
let ips: () => [name: string, ip: string][];
/** Скрипты, которыми Orbit перезапускал контейнеры ради прежних адресов. */
let restarted: string[];
/** Порядок обращений: health и перезапуск ради адресов. */
let order: string[];
/** Ответ на перезапуск ради адресов и зависимости compose. */
let restart: { lines: string[]; exitCode: number | null };
let deps: Record<string, string>;
let netns: string;
let app: ReturnType<typeof Fastify>;
const file = (name = '.env') => join(dir, name);
const env = () => readFileSync(file(), 'utf8');
/** env контейнера из .env, как его прочёл бы compose (значений в несколько строк проверка не касается). */
const started = (text: string) => text.split(/\r?\n/).flatMap((l) => { const m = /^(?:export )?(\w+) *= *(.*?)(?: +#.*)?$/.exec(l); return m ? [`${m[1]}=${m[2].replace(/^(['"])(.*)\1$/, '$2')}`] : []; }).join('\n');
const bash = (script: string) => spawnSync('bash', ['-s'], { input: script, encoding: 'utf8' });

beforeEach(() => {
  db = openDb(':memory:');
  k = fakeKomodo();
  dir = mkdtempSync(join(tmpdir(), 'orbit-env-'));
  writeFileSync(file(), ENV);
  container = ENV;
  starts = 0;
  dbEnv = 'POSTGRES_USER=postgres';
  broken = () => false;
  foreign = false;
  ips = () => [];
  restarted = [];
  order = [];
  restart = { lines: [], exitCode: 0 };
  netns = 'remnawave-network';
  deps = { 'remnawave-db': '', remnawave: 'remnawave-db:service_healthy:false,remnawave-redis:service_healthy:false' };
  db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(topo('manage')));
  k.stacks.set(STACK, { config: {}, files: new Map(), running: true });
  k.api.executeTerminal.mockImplementation(async (_s?: string, command = '') => {
    const b64 = /echo ([A-Za-z0-9+/=]+) \|/.exec(command.replaceAll("'", ''))?.[1];
    const script = b64 ? Buffer.from(b64, 'base64').toString('utf8') : command;
    if (script.includes('### orbit:')) return { lines: (foreign ? FIXTURE.replaceAll('/opt/remnawave/docker-compose.yml"', '/opt/remnawave/docker-compose.yml,/opt/remnawave/docker-compose.override.yml"') : FIXTURE).split('\n'), exitCode: 0 };
    if (script.includes('MODE=')) {
      const docker = `docker() { if [ "$1" = ps ]; then echo remnawave; echo remnawave-db; elif [ "\${!#}" = remnawave ]; then echo ${Buffer.from(started(container)).toString('base64')} | base64 -d; else echo ${Buffer.from(dbEnv).toString('base64')} | base64 -d; fi; }\n`;
      const r = bash(docker + script.replace("'/opt/remnawave'", `'${dir.replaceAll('\\', '/')}'`));
      return { lines: r.stdout.split('\n'), exitCode: r.status };
    }
    if (script.includes('orbit-tag:')) return { lines: ['orbit-tag: sha256:9d9daee55df5756da254a0209f322e12fb9e8b64a3187045c04db89c899cec80', 'orbit-env: ', ...(foreign ? ['orbit: в каталоге проекта есть docker-compose.override.yml, созданный или исправленный не Orbit'] : [])], exitCode: foreign ? 1 : 0 };
    if (script.includes('orbit-checked')) {
      const r = bash(script.replace(/env=\$\(docker[^\n]*/, () => `env=$(echo ${Buffer.from(started(container)).toString('base64')} | base64 -d)`));
      return { lines: r.stdout.split('\n'), exitCode: r.status };
    }
    if (script.includes('compose.project=')) return { lines: [`c /remnawave id${starts} t t 0 running`, `c /remnawave-db id${dbEnv.includes('APP_PORT') ? starts : ''} t t 0 running`], exitCode: 0 };
    if (script.includes('orbit-ip:')) return { lines: ips().map(([n, ip]) => `orbit-ip: remnawave-network /${n} ${ip}`), exitCode: 0 };
    if (script.includes('orbit-dep:')) return { lines: Object.entries(deps).map(([n, on]) => `orbit-dep: /${n} ${n} [${on}]`).concat(`orbit-net: ${netns}`), exitCode: 0 };
    if (script.includes('docker stop')) { restarted.push(script); order.push('restart'); return restart; }
    if (script.includes('RestartCount')) order.push('health');
    if (script.includes('docker inspect')) return { lines: [`/remnawave ${broken(container) ? 'restarting' : 'running'} 0`], exitCode: 0 };
    return { lines: [], exitCode: 0 };
  });
  k.api.deployStack.mockImplementation(async () => { container = env(); starts++; return { status: 'Complete', success: true } as never; });
  app = Fastify();
  app.addHook('onRequest', async (req: object) => { Object.assign(req, { session: { username: 'admin', jwt: 'j', checkedAt: 0 } }); });
  registerAdoptedEnv(app, { db, registry, config: { secretsDir: '/nonexistent', dataDir: '/nonexistent', komodoUrl: 'https://k' }, log: { warn: vi.fn(), error: vi.fn() } as never, clientFor: () => k.api as never, poll: { intervalMs: 1 }, healthWatchMs: 0, sleep: async () => {} } satisfies Omit<UpdateDeps, 'client'> & { clientFor: unknown });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const post = async (body: object) => { const r = await app.inject({ method: 'POST', url: URL, payload: body }); return { code: r.statusCode, body: r.json() as { plan?: { hash: string; notes: string[]; steps: { summary: string; diff: string }[] }; procedure_id?: number; message?: string } }; };
async function apply(set: Record<string, string>) {
  const { plan, message } = (await post({ set })).body;
  expect(plan, message).toBeDefined();
  const { body } = await post({ set, confirm: true, confirm_dangerous: true, hash: plan!.hash });
  const row = () => db.prepare('SELECT status, error, details FROM procedures WHERE id = ?').get(body.procedure_id!) as { status: string; error: string | null; details: string };
  await vi.waitFor(() => expect(row().status).not.toBe('running'), { timeout: 15_000 });
  return { plan: plan!, ...row() };
}

describe.skipIf(spawnSync('bash', ['-c', 'true']).status !== 0)('параметры .env', { timeout: 60_000 }, () => {
  it('смена параметров создаёт ревизию со снимком, секрет в неё не попадает', async () => {
    await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true', TELEGRAM_BOT_TOKEN: TOKEN });
    const rows = db.prepare('SELECT summary, diff, topology, versions FROM revisions WHERE topology IS NOT NULL').all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
  });

  it('меняет только нужные строки, секрет не виден нигде, кроме Variable', async () => {
    const seen = (await app.inject({ url: URL })).json() as { params: object[] };
    expect(seen.params).toEqual([expect.objectContaining({ name: 'IS_TELEGRAM_NOTIFICATIONS_ENABLED', value: 'false', set: true }), expect.objectContaining({ name: 'TELEGRAM_BOT_TOKEN', value: null, set: true })]);
    expect(JSON.stringify(seen)).not.toContain('change_me');
    const r = await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true', TELEGRAM_BOT_TOKEN: TOKEN });
    expect(r.status, r.error ?? '').toBe('succeeded');
    expect(env()).toBe(ENV.replace('=false #', '=true #').replace('"change_me"', TOKEN));
    expect(readFileSync(file('.env.orbit-backup'), 'utf8')).toBe(ENV);
    expect(readdirSync(dir).sort()).toEqual(['.env', '.env.orbit-backup']);
    expect(r.plan.steps[0].diff).toContain('-IS_TELEGRAM_NOTIFICATIONS_ENABLED=false');
    expect(r.plan.notes.join()).toContain('нужен TELEGRAM_BOT_TOKEN');
    expect(JSON.stringify([r, readAdoptedEnv(db)])).not.toContain(TOKEN);
    expect(readAdoptedEnv(db)[STACK]).toEqual({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true', TELEGRAM_BOT_TOKEN: null });
    expect(k.variables.get('REMNAWAVE_TELEGRAM_BOT_TOKEN')).toBe(TOKEN);
    expect((await post({ set: { IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' } })).body.message).toContain('менять нечего');
    expect(db.prepare('SELECT COUNT(*) AS n FROM maintenance_windows').get()).toEqual({ n: 0 });
  });

  it('сосед читает тот же .env: план называет оба контейнера', async () => {
    expect((await post({ set: { TELEGRAM_BOT_TOKEN: TOKEN } })).body.plan!.steps[0].summary).toContain('контейнер remnawave будет пересоздан');
    dbEnv = started(ENV);
    const r = await apply({ TELEGRAM_BOT_TOKEN: TOKEN });
    expect(r.plan.steps[0].summary).toContain('контейнеры remnawave, remnawave-db будут пересозданы');
    expect(r).toMatchObject({ status: 'succeeded', error: null });
  });

  it('контейнеры поменялись адресами: запускаются по прежнему порядку, иначе итог предупреждает', async () => {
    const at = (db: string, app: string): [string, string][] => [['remnawave-db', db], ['remnawave', app]];
    ips = () => (starts && !restarted.length ? at('172.19.0.10', '172.19.0.9') : at('172.19.0.9', '172.19.0.10'));
    const r = await apply({ TELEGRAM_BOT_TOKEN: TOKEN });
    expect(r).toMatchObject({ status: 'succeeded', error: null });
    expect(restarted).toHaveLength(1);
    expect(restarted[0]).toContain("docker stop 'remnawave-db' 'remnawave'"); // 9 раньше 10: сравниваются числа
    // до проверки здоровья приложение может мигрировать базу; после перезапуска здоровье проверяется снова
    expect(order).toEqual(['health', 'health', 'restart', 'health', 'health']);
    ips = () => (starts > 1 ? at('172.19.0.10', '172.19.0.9') : at('172.19.0.9', '172.19.0.10'));
    expect((await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' })).error).toContain('502');
  });

  it('перезапуск ради адресов небезопасен или адреса не прочитаны: контейнеры не тронуты, причина в итоге', async () => {
    const at = (db: string, app: string): [string, string][] => [['remnawave-db', db], ['remnawave', app]];
    ips = () => (starts ? at('172.19.0.3', '172.19.0.2') : at('172.19.0.2', '172.19.0.3'));
    const set = async (v: string) => { starts = 0; const r = await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: v }); expect(r.status).toBe('succeeded'); return r.error; };
    netns = 'container:0123456789ab'; // сосед в сети remnawave остался бы без неё
    expect(await set('true')).toContain('сменился внутренний адрес контейнеров remnawave-db, remnawave');
    ips = () => (starts ? [['remnawave-db', '172.19.0.2']] : at('172.19.0.2', '172.19.0.3'));
    expect(await set('false')).toContain('у контейнеров remnawave нет адреса');
    ips = () => { if (starts) throw new Error('обрыв'); return at('172.19.0.2', '172.19.0.3'); };
    expect(await set('true')).toContain('проверить не удалось');
    expect(restarted).toEqual([]);
  });

  it('прежний адрес приложения меньше адреса базы: запускаются сразу все, готовность ждут потом', async () => {
    const at = (db: string, app: string): [string, string][] => [['remnawave-db', db], ['remnawave', app]];
    ips = () => (starts && !restarted.length ? at('172.19.0.6', '172.19.0.7') : at('172.19.0.7', '172.19.0.6'));
    expect(await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' })).toMatchObject({ status: 'succeeded', error: null });
    expect(restarted[0]).toMatch(/docker stop 'remnawave' 'remnawave-db'.*docker start 'remnawave' 'remnawave-db'.*for c in.*while/);
  });

  it('контейнер не запустился после перезапуска ради адресов: отката нет, сказано, что делать', async () => {
    const at = (db: string, app: string): [string, string][] => [['remnawave-db', db], ['remnawave', app]];
    ips = () => (starts ? at('172.19.0.3', '172.19.0.2') : at('172.19.0.2', '172.19.0.3'));
    restart = { lines: ['remnawave-db', 'remnawave'].map((n) => `orbit: контейнер ${n} остановлен Orbit и не запустился, запустите его командой docker start ${n}`), exitCode: 1 };
    const r = await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' });
    expect(r).toMatchObject({ status: 'unknown', error: expect.stringMatching(/деплой прошёл проверку.*docker start remnawave-db; .*docker start remnawave$/) });
    expect(starts).toBe(1);
    expect(readAdoptedEnv(db)[STACK]).toEqual({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' }); // новый .env работает: это не расхождение
  });

  it('приложение не поднялось: прежний файл возвращён и задеплоен', async () => {
    broken = (e) => e.includes('ENABLED=true');
    const r = await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' });
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('Прежний .env возвращён') });
    expect(env()).toBe(ENV);
    expect([container, starts]).toEqual([ENV, 2]);
    expect(readAdoptedEnv(db)).toEqual({});
  });

  it('«Вернуть»: значения Orbit, в том числе секрет из Variable; чего Orbit не задавал, вернуть нельзя', async () => {
    setSetting(db, 'adoption.baseline', JSON.stringify({ projects: { [STACK]: { containers: {}, files: {}, env: {} } }, ufw: {} }));
    const NAMES = ['IS_TELEGRAM_NOTIFICATIONS_ENABLED', 'TELEGRAM_BOT_TOKEN'];
    expect(await post({ restore: [NAMES[0]] })).toMatchObject({ code: 422, body: { message: expect.stringContaining('возвращать нечего') } });
    await apply({ [NAMES[0]]: 'true', [NAMES[1]]: TOKEN });
    const ours = env();
    writeFileSync(file(), ENV);
    container = ENV;
    const { plan, message } = (await post({ restore: NAMES })).body;
    expect(plan, message).toBeDefined();
    expect(JSON.stringify(plan)).not.toContain(TOKEN);
    const { body } = await post({ restore: NAMES, confirm: true, confirm_dangerous: true, hash: plan!.hash });
    await vi.waitFor(() => expect(db.prepare('SELECT status FROM procedures WHERE id = ?').get(body.procedure_id!)).toEqual({ status: 'succeeded' }), { timeout: 15_000 });
    expect(env()).toBe(ours);
    k.variables.set('REMNAWAVE_TELEGRAM_BOT_TOKEN', 'other');
    expect(await post({ restore: [NAMES[1]] })).toMatchObject({ code: 422, body: { message: expect.stringContaining('задайте его заново') } });
    k.variables.delete('REMNAWAVE_TELEGRAM_BOT_TOKEN');
    expect(await post({ restore: [NAMES[1]] })).toMatchObject({ code: 422, body: { message: expect.stringContaining('задайте его заново') } });
    expect((await post({})).code).toBe(400);
    expect((await post({ set: { A: 'x' }, restore: NAMES })).code).toBe(400);
  });

  it('деплой не удался, контейнер прежний: возвращён только файл', async () => {
    k.api.deployStack.mockRejectedValue(new UpdateFailedError({ logs: [{ stage: 'up', stderr: 'DATABASE_URL=secret' }] } as never));
    const r = await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' });
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('не менялся') });
    expect(r.error).not.toContain('secret');
    expect([env(), starts]).toEqual([ENV, 0]);
  });

  it('compose задаёт параметр сам: это сбой, а не успех', async () => {
    k.api.deployStack.mockImplementation(async () => { starts++; return { status: 'Complete', success: true } as never; });
    expect(await apply({ IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' })).toMatchObject({ status: 'failed', error: expect.stringContaining('не получил IS_TELEGRAM_NOTIFICATIONS_ENABLED') });
    expect(env()).toBe(ENV);
  });

  it('файл изменили после плана: план устарел, файл не тронут', async () => {
    const set = { IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' };
    const { plan } = (await post({ set })).body;
    writeFileSync(file(), `${ENV}NEW=1\n`);
    expect(await post({ set, confirm: true, hash: plan!.hash })).toMatchObject({ code: 409 });
    expect(env()).toBe(`${ENV}NEW=1\n`);
  });

  it.each<[string, Record<string, string>, string]>([
    ['чужой параметр', { DATABASE_URL: 'x' }, 'DATABASE_URL Orbit не меняет'],
    ['не из списка', { IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'yes' }, 'недопустимое значение'],
    ['перевод строки', { TELEGRAM_BOT_TOKEN: `${TOKEN}\nA=1` }, 'недопустимое значение'],
  ])('%s: отказ', async (_n, set, message) => {
    expect(await post({ set })).toMatchObject({ code: 422, body: { message: expect.stringContaining(message) } });
  });

  it('уровень «Наблюдение»: отказ', async () => {
    db.prepare("UPDATE drafts SET body = ? WHERE id = 'applied'").run(JSON.stringify(topo('observe')));
    expect((await post({ set: { IS_TELEGRAM_NOTIFICATIONS_ENABLED: 'true' } })).body.message).toContain('«Наблюдение»');
  });

  const NAME = 'IS_TELEGRAM_NOTIFICATIONS_ENABLED';
  const ON = { [NAME]: 'true' };
  const failDeploy = () => new UpdateFailedError({ logs: [{ stage: 'up', stderr: 'x' }] } as never);

  it('проект запущен с чужим override, которого нет в принятых файлах: отказ, деплой его снял бы', async () => {
    foreign = true;
    expect(await post({ set: ON })).toMatchObject({ code: 422, body: { message: expect.stringContaining('docker-compose.override.yml появился') } });
    expect((await app.inject({ url: URL })).json()).toMatchObject({ refusal: expect.stringContaining('override') });
  });

  it('деплой упал, но сосед уже пересоздан: прежний файл не только возвращён, но и задеплоен', async () => {
    dbEnv = started(ENV);
    k.api.deployStack.mockImplementationOnce(async () => { starts++; dbEnv = started(env()); throw failDeploy(); });
    k.api.executeTerminal.mockImplementation(((real) => async (s?: string, command = '') => {
      const r = await real(s, command);
      return { ...r, lines: r.lines.map((l: string) => l.replace(/^c \/remnawave id\d+/, 'c /remnawave id')) };
    })(k.api.executeTerminal.getMockImplementation()!) as never);
    const r = await apply(ON);
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('Прежний .env возвращён') });
    expect([env(), starts]).toEqual([ENV, 2]);
  });

  it('исход неизвестен: форма видит, что контейнер работает с прежним значением, повтор доделывает', async () => {
    k.api.deployStack.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await apply(ON)).toMatchObject({ status: 'unknown' });
    expect((await app.inject({ url: URL })).json().params[0]).toMatchObject({ value: 'true', stale: true });
    const r = await apply(ON);
    expect(r.plan.steps[0].diff).toContain('в контейнере другое значение');
    expect(r.status, r.error ?? '').toBe('succeeded');
    expect((await app.inject({ url: URL })).json().params[0]).toMatchObject({ value: 'true', stale: false });
  });

  it('.env изменили во время процедуры: возврат не затирает чужую правку', async () => {
    broken = (e) => e.includes('ENABLED=true');
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockImplementationOnce(async (s: string) => { const r = await deploy(s); appendFileSync(file(), 'ADMIN=1\n'); return r; });
    expect(await apply(ON)).toMatchObject({ status: 'failed', error: expect.stringContaining('изменили во время процедуры') });
    expect(env()).toContain('ADMIN=1');
    expect(readFileSync(file('.env.orbit-backup'), 'utf8')).toBe(ENV);
  });

  it('секрет не сохранился в Komodo: правка в силе, итог это называет без значения', async () => {
    k.api.createVariable.mockRejectedValue(new Error(`bad ${TOKEN}`));
    const r = await apply({ TELEGRAM_BOT_TOKEN: TOKEN });
    expect(r).toMatchObject({ status: 'succeeded', error: expect.stringContaining('не сохранён в Komodo') });
    expect(r.error).not.toContain(TOKEN);
  });

  it('без отдельного подтверждения опасного шага не запускается', async () => {
    const { plan } = (await post({ set: ON })).body;
    expect(await post({ set: ON, confirm: true, hash: plan!.hash })).toMatchObject({ code: 400 });
    expect(env()).toBe(ENV);
  });

  it.skipIf(process.platform === 'win32')('права файла и копии прежние, ссылка вместо .env: отказ', async () => {
    chmodSync(file(), 0o640);
    await apply(ON);
    expect(['.env', '.env.orbit-backup'].map((f) => statSync(file(f)).mode & 0o777)).toEqual([0o640, 0o640]);
    rmSync(file());
    symlinkSync(file('.env.orbit-backup'), file());
    expect((await post({ set: ON })).body.message).toContain('нет обычного файла');
  });
  it.each<[string, string, string]>([
    ['параметра нет, файл без перевода строки в конце', 'A=1', `A=1\n${NAME}=true\n`],
    ['комментарий вплотную к кавычке', `${NAME}="false"#c\n`, `${NAME}=true #c\n`],
    ['CRLF', `A=1\r\n${NAME}=false\r\nB=2\r\n`, `A=1\r\n${NAME}=true\r\nB=2\r\n`],
    ['export, пробелы и одинарные кавычки', `export ${NAME} = 'false'  # c\nB=2`, `export ${NAME} = true  # c\nB=2`],
    ['пустое значение и закомментированный пример', `#${NAME}=false\n${NAME}=\n`, `#${NAME}=false\n${NAME}=true\n`],
    ['похожая строка внутри многострочного значения', `K="a\n${NAME}=false\nb"\n${NAME}=false\n`, `K="a\n${NAME}=false\nb"\n${NAME}=true\n`],
    ['спецсимволы оболочки', `P='$(id)\`x\`\\'\nQ="a\\"b $HOME *"\n${NAME}=false\n`, `P='$(id)\`x\`\\'\nQ="a\\"b $HOME *"\n${NAME}=true\n`],
  ])('построчно: %s', async (_n, before, after) => {
    writeFileSync(file(), before);
    const r = await apply({ [NAME]: 'true' });
    expect(env()).toBe(after);
    expect(r.status, r.error ?? '').toBe('succeeded');
  });

  it.each<[string, string, string]>([
    ['параметр задан дважды', `${NAME}=false\n${NAME}=true\n`, 'несколько раз'],
    ['текст после кавычки', `${NAME}="false"x\n`, 'лишний текст'],
    ['кавычка не закрыта', `${NAME}=false\nB="x\n`, 'не закрыта кавычка'],
  ])('%s: отказ, файл не тронут', async (_n, before, message) => {
    writeFileSync(file(), before);
    expect((await post({ set: { [NAME]: 'true' } })).body.message).toContain(message);
    expect(env()).toBe(before);
  });
});
