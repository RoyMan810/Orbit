import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Encrypter, generateIdentity, identityToRecipient } from 'age-encryption';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { KM_IMAGE } from '../backup/controller.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import type { KomodoDeps } from '../auth/index.ts';
import { loadModules } from '../modules/registry.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { checkArchive, extractArchive, finalizeRestore, normalizeKmCounts, RestoreRefusal, resetPrepared, restoreDir } from './controller-restore.ts';
import type { WizardDeps } from './index.ts';

const root = resolve(import.meta.dirname, '../../..');
const registry = loadModules(join(root, 'modules'));
const FILE = 'main-ctl-daily-20261217T060000Z.tar.gz.age';
const cfg = { komodoPublicUrl: 'https://komodo.test' };
const TAG = KM_IMAGE.match(/komodo-cli:([^@]+)@/)![1];

const topo = (): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'monitoring'], ingress: 'caddy' }, { id: 'sub', address: '203.0.113.12', roles: [] }],
  modules: { backup: {}, 'ingress-caddy': {}, 'monitoring-gatus': {} },
  domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
});

interface Opts { scope?: string; keys?: boolean; dump?: boolean; tag?: string; host?: string; counts?: string[] | null }
/** Каталог архива контроллера (backup/...) в work; SQLite со применённой топологией. */
function buildTree(work: string, o: Opts = {}) {
  const b = join(work, 'backup');
  const put = (p: string, data = 'x') => { mkdirSync(dirname(join(b, p)), { recursive: true }); writeFileSync(join(b, p), data); };
  put('manifest.json', JSON.stringify({ scope: o.scope ?? 'ctl', ...(o.counts === null ? {} : { km_backed_up: o.counts ?? ['Backed up 12 items [Server]', 'Backed up 3 items [Stack]'] }) }));
  if (o.dump !== false) put('km/20261217T060000/Server.gz');
  if (o.keys !== false) { put('volumes/komodo.keys/core.key'); put('volumes/komodo.keys/periphery.pub'); }
  put('files/komodo.config/compose.env', `COMPOSE_KOMODO_IMAGE_TAG="${o.tag ?? TAG}"\nKOMODO_HOST=${o.host ?? 'https://komodo.test'}\nKOMODO_DATABASE_PASSWORD=secret-db\n`);
  for (const s of ['db-password', 'jwt-secret', 'webhook-secret']) put(`files/komodo.config/secrets/${s}`);
  put('files/orbit.secrets/komodo-service.json');
  put('files/ingress-caddy.ingress/Caddyfile');
  put('files/monitoring-gatus.monitoring/compose.yaml');
  const dbFile = join(b, 'files/orbit.data/orbit.db');
  mkdirSync(dirname(dbFile), { recursive: true });
  const src = openDb(':memory:');
  src.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(topo()));
  src.exec(`VACUUM INTO '${dbFile.replaceAll('\\', '/')}'`);
  src.close();
}

/** Шифрует каталог work/backup в файл age; возвращает путь и ключ. */
async function encrypt(work: string, dest: string) {
  const tgz = join(work, 'a.tar.gz');
  const r = spawnSync('tar', ['-czf', 'a.tar.gz', 'backup'], { cwd: work });
  if (r.status !== 0) throw new Error(String(r.stderr));
  const priv = await generateIdentity();
  const e = new Encrypter();
  e.addRecipient(await identityToRecipient(priv));
  writeFileSync(dest, await e.encrypt(readFileSync(tgz)));
  return priv;
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'orbit-crestore-')); resetPrepared(); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function inspect(o: Opts = {}) {
  const work = join(dir, 'w'); mkdirSync(work);
  buildTree(work, o);
  const file = join(dir, FILE);
  const key = await encrypt(work, file);
  const out = join(dir, 'out');
  await extractArchive(file, key, out);
  return checkArchive(out, FILE, cfg, registry);
}
const refusalOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof RestoreRefusal ? e.code : String(e)));

describe('проверка архива контроллера', () => {
  it('полный архив: ключи, стеки ingress и Gatus по топологии из архива, счётчики km', async () => {
    const info = await inspect();
    expect(info).toMatchObject({ hasKeys: true, komodoHostMatches: true, komodoVersion: TAG, warnings: [] });
    expect(info.entries).toEqual([
      { role: 'ingress', path: '/opt/orbit/ingress-caddy', name: 'ingress-caddy.ingress' },
      { role: 'monitoring', path: '/opt/orbit/gatus', name: 'monitoring-gatus.monitoring' },
    ]);
    expect(info.kmExpect).toEqual(['12 [Server]', '3 [Stack]']);
  });
  it('без keys: можно, но предупреждение', async () => {
    const info = await inspect({ keys: false });
    expect(info.hasKeys).toBe(false);
    expect(info.warnings.join(' ')).toMatch(/подключить заново/);
  });
  it('другой домен Komodo: предупреждение; без счётчиков km: предупреждение', async () => {
    const info = await inspect({ host: 'https://other.test', counts: null });
    expect(info.komodoHostMatches).toBe(false);
    expect(info.warnings).toHaveLength(2);
  });
  it('без дампа km: отказ', async () => expect(await refusalOf(inspect({ dump: false }))).toBe('no_dump'));
  it('копия сервиса (scope svc): отказ', async () => expect(await refusalOf(inspect({ scope: 'svc' }))).toBe('wrong_scope'));
  it('другая версия Komodo: отказ с версиями в сообщении', async () => {
    const e = await inspect({ tag: '2.0.0' }).catch((x: unknown) => x as RestoreRefusal);
    expect(e).toMatchObject({ code: 'komodo_version' });
    expect((e as Error).message).toContain('2.0.0');
  });
  it('неверный ключ и не-ключ: отказ без расшифровки', async () => {
    const work = join(dir, 'w'); mkdirSync(work);
    buildTree(work);
    const file = join(dir, FILE);
    await encrypt(work, file);
    expect(await refusalOf(extractArchive(file, await generateIdentity(), join(dir, 'o1')))).toBe('wrong_key');
    expect(await refusalOf(extractArchive(file, 'not-a-key', join(dir, 'o2')))).toBe('bad_key');
  });
  it('распакованные данные: каталог 700', async () => {
    await inspect();
    if (process.platform !== 'win32') expect(statSync(join(dir, 'out')).mode & 0o777).toBe(0o700);
  });
});

describe('счётчики km', () => {
  it('Backed up и Restored разбираются одинаково, ANSI снимается, шум игнорируется', () => {
    const backed = normalizeKmCounts(['\x1b[32mBacked up 12 items\x1b[0m [Server]', 'other']);
    const restored = normalizeKmCounts(['INFO  Restored 12 items [Server]  ', 'Finished restoring database']);
    expect(backed).toEqual(['12 [Server]']);
    expect(restored).toEqual(backed);
    expect(normalizeKmCounts(['Restored 1 item [X]'])).toEqual(['1 [X]']);
  });
});

describe('итог восстановления после перезапуска', () => {
  let db: Db;
  beforeEach(() => { db = openDb(':memory:'); });
  const cfgDir = () => ({ dataDir: dir });
  const write = (name: string, data: string) => { mkdirSync(restoreDir(cfgDir()), { recursive: true }); writeFileSync(join(restoreDir(cfgDir()), name), data); };

  it('ok: журнал, restore.last, каталог со временными данными удалён', async () => {
    write('result.json', JSON.stringify({ state: 'ok', started: 'a', updated: 'b', steps: [{ step: 'down', ok: true, at: 'a' }], error: null }));
    write('restore.env', 'HAS_KEYS=0\n');
    write('backup-secret', 'открытые секреты');
    expect(await finalizeRestore(db, cfgDir())).toBe(false);
    expect(existsSync(restoreDir(cfgDir()))).toBe(false);
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'controller.restore'").get()).toEqual({ status: 'succeeded' });
    expect(JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'restore.last'").get() as { value: string }).value)).toMatchObject({ state: 'ok', hasKeys: false });
  });
  it('running: ничего не удаляется, ждём; failed: в журнале сбой; каталог без итога удаляется', async () => {
    write('result.json', JSON.stringify({ state: 'running', started: 'a', updated: 'b', steps: [], error: null }));
    expect(await finalizeRestore(db, cfgDir())).toBe(true);
    expect(existsSync(restoreDir(cfgDir()))).toBe(true);
    write('result.json', JSON.stringify({ state: 'failed', started: 'a', updated: 'b', steps: [], error: 'km: ошибка' }));
    expect(await finalizeRestore(db, cfgDir())).toBe(false);
    expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'controller.restore'").get()).toEqual({ status: 'failed', error: 'km: ошибка' });
    write('backup-secret', 'x');
    expect(await finalizeRestore(db, cfgDir())).toBe(false);
    expect(existsSync(restoreDir(cfgDir()))).toBe(false);
  });
});

describe('маршруты мастера', () => {
  const KEYLOG: string[] = [];
  let app: Awaited<ReturnType<typeof buildApp>>;
  let db: Db;
  let secrets: string;
  let term: ReturnType<typeof vi.fn>;
  let cookies: Record<string, string>;
  const req = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object | Buffer) =>
    app.inject({ method, url, payload, cookies, remoteAddress: '127.0.0.1', headers: { origin: 'https://orbit.test', ...(Buffer.isBuffer(payload) ? { 'content-type': 'application/octet-stream' } : {}) } });

  beforeEach(async () => {
    secrets = join(dir, 'secrets'); mkdirSync(secrets);
    writeFileSync(join(secrets, 'wizard-code'), 'CODE\n');
    writeFileSync(join(secrets, 'bootstrap-admin'), 'boot-pass\n');
    term = vi.fn().mockResolvedValue({ lines: [], exitCode: 0 });
    const wiz = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'J' }), client: () => ({ executeTerminal: term }), fetch: vi.fn() } as unknown as WizardDeps;
    const config = {
      ...loadConfig({ KOMODO_URL: 'https://komodo.test', ORBIT_DOMAIN: 'orbit.test', ORBIT_CONTROLLER_SERVER: 'main', ORBIT_CERT_MODE: 'custom' }),
      dataDir: join(dir, 'data'), consoleDir: process.cwd(), secretsDir: secrets, komodoPublicUrl: 'https://komodo.test',
    };
    mkdirSync(config.dataDir);
    db = openDb(':memory:');
    app = await buildApp(config, db, { getUser: vi.fn() } as unknown as KomodoDeps, undefined, wiz);
    const res = await app.inject({ method: 'POST', url: '/api/setup/start', payload: { code: 'CODE' }, remoteAddress: '127.0.0.1', headers: { origin: 'https://orbit.test' } });
    cookies = { orbit_setup: res.cookies.find((c) => c.name === 'orbit_setup')!.value };
  });
  afterEach(() => app.close());

  async function upload() {
    const work = join(dir, 'w'); mkdirSync(work);
    buildTree(work);
    const file = join(dir, 'enc');
    const key = await encrypt(work, file);
    const r = await req('PUT', `/api/setup/restore/upload?name=${FILE}`, readFileSync(file));
    return { key, status: r.statusCode };
  }

  it('загрузка, проверка, план, подтверждение, запуск юнита; ключ нигде не светится', async () => {
    const { key, status } = await upload();
    expect(status).toBe(201);
    const ins = await req('POST', '/api/setup/restore/inspect', { file: FILE, key });
    KEYLOG.push(ins.body);
    expect(ins.statusCode, ins.body).toBe(200);
    expect(ins.json()).toMatchObject({ hasKeys: true, komodoVersion: TAG });
    expect(ins.json().replaced.join(' ')).toMatch(/orbit.db/);
    // зашифрованный файл удалён сразу после распаковки; распакованное лежит в каталоге восстановления
    expect(existsSync(join(dir, 'data/transfer', FILE))).toBe(false);
    expect(existsSync(join(dir, 'data/restore/backup/manifest.json'))).toBe(true);

    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: false })).statusCode).toBe(400);
    const apply = await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true });
    KEYLOG.push(apply.body);
    expect(apply.statusCode).toBe(202);
    expect(term).toHaveBeenCalledOnce();
    expect(term.mock.calls[0][0]).toBe('main');
    // команда: nsenter хоста, отдельный юнит
    const cmd = Buffer.from(String(term.mock.calls[0][1]).match(/echo ([A-Za-z0-9+/=]+) \|/)![1], 'base64').toString();
    expect(cmd).toContain('systemd-run --unit orbit-restore --collect');
    const d = join(dir, 'data/restore');
    expect(readFileSync(join(d, 'restore.env'), 'utf8')).toContain('HAS_KEYS=1');
    expect(readFileSync(join(d, 'entries.tsv'), 'utf8')).toContain('ingress\t/opt/orbit/ingress-caddy\tingress-caddy.ingress');
    expect(readFileSync(join(d, 'km-expect.txt'), 'utf8')).toBe('12 [Server]\n3 [Stack]\n');
    expect(existsSync(join(d, 'controller-restore.sh'))).toBe(true);
    const st = await req('GET', '/api/setup/restore/status');
    expect(st.json().result.state).toBe('running');
    // ключ не попал ни в ответы, ни в файлы восстановления, ни в журнал
    for (const b of [...KEYLOG, st.body]) expect(b).not.toContain(key);
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain(key);
    for (const f of ['restore.env', 'km-expect.txt', 'entries.tsv']) expect(readFileSync(join(d, f), 'utf8')).not.toContain(key);
  });

  it('apply без проверки: 409; чужой scope и неверный ключ: 422, каталог убран', async () => {
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(409);
    expect((await req('PUT', '/api/setup/restore/upload?name=main-svc-daily-20261217T060000Z.tar.gz.age', Buffer.from('x'))).statusCode).toBe(422);
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key: await generateIdentity() })).json()).toMatchObject({ error: 'wrong_key' });
    expect(existsSync(join(dir, 'data/restore'))).toBe(false);
    // файл остаётся для повторного ввода ключа; с верным ключом проверка проходит
    expect(existsSync(join(dir, 'data/transfer', FILE))).toBe(true);
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key })).statusCode).toBe(200);
    expect(term).not.toHaveBeenCalled();
  });

  it('после начала шага 2 мастера восстановление недоступно', async () => {
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('setup.admin_username_pending', 'root', 'x')").run();
    expect((await req('PUT', `/api/setup/restore/upload?name=${FILE}`, Buffer.from('x'))).statusCode).toBe(409);
  });

  it('мастер завершён: все маршруты восстановления закрыты (410)', async () => {
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('setup.completed', 'true', 'x')").run();
    for (const [m, u] of [['PUT', `/api/setup/restore/upload?name=${FILE}`], ['POST', '/api/setup/restore/inspect'], ['POST', '/api/setup/restore/apply'], ['GET', '/api/setup/restore/status']] as const) {
      expect((await req(m, u, m === 'PUT' ? Buffer.from('x') : m === 'POST' ? {} : undefined)).statusCode, `${m} ${u}`).toBe(410);
    }
  });

  it('без сессии мастера: 401', async () => {
    cookies = {};
    expect((await req('GET', '/api/setup/restore/status')).statusCode).toBe(401);
  });
});
