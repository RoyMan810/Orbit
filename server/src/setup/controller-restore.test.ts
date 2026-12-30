import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { installerKomodoTag } from '../updates/controller-compat.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import type { KomodoDeps } from '../auth/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { loadModules } from '../modules/registry.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { checkArchive, extractArchive, finalizeRestore, parseKmCounts, PREPARED_TTL_MS, RUNNING_TIMEOUT_MS, RestoreRefusal, resetPrepared, restoreDir, unitActive, UNIT_GRACE_MS } from './controller-restore.ts';
import type { WizardDeps } from './index.ts';

const root = resolve(import.meta.dirname, '../../..');
const registry = loadModules(join(root, 'modules'));
const FILE = 'main-ctl-daily-20261217T060000Z.tar.gz.age';
const cfg = { komodoPublicUrl: 'https://komodo.test', orbitDomain: 'orbit.example.com' };
const TAG = installerKomodoTag();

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
  put('manifest.json', JSON.stringify({ scope: o.scope ?? 'ctl', ...(o.counts === null ? {} : { km_backed_up: o.counts ?? ['2026-12-17T16:46:45Z  INFO [Server]: Backed up 12 items', '2026-12-17T16:46:45Z  INFO [Stack]: Backed up 3 items'] }) }));
  if (o.dump !== false) put('km/20261217T060000/Server.gz');
  if (o.keys !== false) { put('volumes/komodo.keys/core.key'); put('volumes/komodo.keys/encryption.key'); }
  put('files/komodo.config/compose.env', `KOMODO_HOST=${o.host ?? 'https://komodo.test'}\nKOMODO_DATABASE_PASSWORD=secret-db\n`);
  put('files/komodo.config/ferretdb.compose.yaml', `services:\n  core:\n    image: ghcr.io/moghtech/komodo-core:${o.tag ?? TAG}@sha256:x\n`);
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
  const priv = await generateX25519Identity();
  const e = new Encrypter();
  e.addRecipient(await identityToRecipient(priv));
  writeFileSync(dest, await e.encrypt(readFileSync(tgz)));
  return priv;
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'orbit-crestore-')); resetPrepared(); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function inspect(o: Opts = {}, config = cfg) {
  const work = join(dir, 'w'); mkdirSync(work);
  buildTree(work, o);
  const file = join(dir, FILE);
  const key = await encrypt(work, file);
  const out = join(dir, 'out');
  await extractArchive(file, key, out);
  return checkArchive(out, FILE, config, registry, TAG);
}
const refusalOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof RestoreRefusal ? e.code : String(e)));

describe('проверка архива контроллера', () => {
  it('полный архив: ключи, стеки ingress и Gatus по топологии из архива, счётчики km', async () => {
    const info = await inspect();
    expect(info).toMatchObject({ komodoHostMatches: true, komodoVersion: TAG, warnings: [] });
    expect(info.entries).toEqual([
      { role: 'ingress', path: '/opt/orbit/ingress-caddy', name: 'ingress-caddy.ingress' },
      { role: 'monitoring', path: '/opt/orbit/gatus', name: 'monitoring-gatus.monitoring' },
    ]);
    expect(info.kmExpect).toEqual([{ name: 'Server', count: 12 }, { name: 'Stack', count: 3 }]);
  });
  it('без ключа шифрования Komodo: отказ', async () => expect(await refusalOf(inspect({ keys: false }))).toBe('no_komodo_keys'));
  it('другой домен Komodo: предупреждение; без счётчиков km: предупреждение', async () => {
    const info = await inspect({ host: 'https://other.test', counts: null });
    expect(info.komodoHostMatches).toBe(false);
    expect(info.warnings).toHaveLength(2);
    // как исправить: домены задаются только при установке
    expect(info.warnings[0]).toContain('--orbit-domain orbit.example.com --komodo-domain other.test');
    expect(info.warnings[0]).toContain('/opt/orbit/ingress/.orbit-installed');
    expect(info.warnings[0]).not.toContain('Войти');
  });
  it('другой домен Orbit: предупреждение о входе; копия с одним доменом не советует --komodo-domain', async () => {
    const info = await inspect({ host: 'https://orbit.example.com' }, { komodoPublicUrl: 'https://new.test', orbitDomain: 'new.test' });
    expect(info.warnings).toHaveLength(1);
    expect(info.warnings[0]).toContain('Войти в Orbit');
    expect(info.warnings[0]).toContain('--orbit-domain orbit.example.com');
    expect(info.warnings[0]).not.toContain('--komodo-domain');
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
    expect(await refusalOf(extractArchive(file, await generateX25519Identity(), join(dir, 'o1')))).toBe('wrong_key');
    expect(await refusalOf(extractArchive(file, 'not-a-key', join(dir, 'o2')))).toBe('bad_key');
    const typo = 'AGE-SECRET-KEY-1' + 'Q'.repeat(58);
    const e = await extractArchive(file, typo, join(dir, 'o3')).catch((x: unknown) => x as Error);
    expect(e).toMatchObject({ code: 'bad_key' });
    expect((e as Error).message).not.toContain(typo);
  });
  it('файла копии нет: file_missing, а не неверный ключ', async () => {
    expect(await refusalOf(extractArchive(join(dir, 'gone'), await generateX25519Identity(), join(dir, 'o')))).toBe('file_missing');
  });
  it('распакованные данные: каталог 700', async () => {
    await inspect();
    if (process.platform !== 'win32') expect(statSync(join(dir, 'out')).mode & 0o777).toBe(0o700);
  });
});

describe('счётчики km', () => {
  it.each([
    ['реальная строка Backed up (Komodo 2.3.4)', ['2026-12-17T16:46:45.976576Z  INFO [Server]: Backed up 6 items'], [{ name: 'Server', count: 6 }], 0],
    ['реальная строка Restored, ANSI снят', ['\x1b[32m2026-12-17T16:47:04.178162Z\x1b[0m  INFO [Stack]: Restored 3 items'], [{ name: 'Stack', count: 3 }], 0],
    ['имя после числа (запасной вид)', ['Restored 1 item [X]'], [{ name: 'X', count: 1 }], 0],
    ['шум без счётчиков', ['INFO Backing up to "/backups/x"...', 'Finished restoring database ✅', 'No backups to prune'], [], 0],
    ['нет имени: неразобрана', ['INFO: Restored 5 items'], [], 1],
    ['нет числа: неразобрана', ['INFO [Server]: Restored many items'], [], 1],
  ])('%s', (_n, lines, counts, unparsed) => {
    const r = parseKmCounts(lines);
    expect(r.counts).toEqual(counts);
    expect(r.unparsed).toHaveLength(unparsed);
  });
  it('Backed up и Restored одной коллекции дают одно и то же', () => {
    expect(parseKmCounts(['INFO [Server]: Restored 6 items']).counts).toEqual(parseKmCounts(['INFO [Server]: Backed up 6 items']).counts);
  });
  it('нераспознанная строка в manifest: предупреждение при проверке архива, не отказ', async () => {
    const info = await inspect({ counts: ['INFO [Server]: Backed up 12 items', 'Backed up lots'] });
    expect(info.kmExpect).toEqual([{ name: 'Server', count: 12 }]);
    expect(info.warnings.join(' ')).toMatch(/не удалось разобрать/);
  });
});

describe('итог восстановления после перезапуска', () => {
  let db: Db;
  beforeEach(() => { db = openDb(':memory:'); });
  const cfgDir = () => ({ dataDir: dir });
  const write = (name: string, data: string) => { mkdirSync(restoreDir(cfgDir()), { recursive: true }); writeFileSync(join(restoreDir(cfgDir()), name), data); };

  it('ok: журнал, restore.last, каталог со временными данными удалён', async () => {
    write('result.json', JSON.stringify({ state: 'ok', started: 'a', updated: 'b', steps: [{ step: 'down', ok: true, at: 'a' }], error: null }));
    write('backup-secret', 'открытые секреты');
    expect(await finalizeRestore(db, cfgDir())).toBe(false);
    expect(existsSync(restoreDir(cfgDir()))).toBe(false);
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'controller.restore'").get()).toEqual({ status: 'succeeded' });
    expect(JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'restore.last'").get() as { value: string }).value)).toMatchObject({ state: 'ok' });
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
    expect(existsSync(restoreDir(cfgDir()))).toBe(true); // свежий каталог без итога: мог быть создан только что
    expect(await finalizeRestore(db, cfgDir(), { now: Date.now() + PREPARED_TTL_MS + 1000 })).toBe(false);
    expect(existsSync(restoreDir(cfgDir()))).toBe(false);
  });
});

describe('сверка: prepared, running, юнит', () => {
  let db: Db;
  beforeEach(() => { db = openDb(':memory:'); });
  const c = () => ({ dataDir: dir });
  const result = (state: string, updated: string, extra: object = {}) => {
    mkdirSync(restoreDir(c()), { recursive: true });
    writeFileSync(join(restoreDir(c()), 'result.json'), JSON.stringify({ state, started: updated, updated, steps: [], error: null, ...extra }));
  };
  const last = () => db.prepare("SELECT value FROM settings WHERE key = 'restore.last'").get() as { value: string } | undefined;

  it('prepared свежий: каталог и файл копии остаются; просроченный: удаляются вместе с файлом этого восстановления', async () => {
    mkdirSync(join(dir, 'transfer'));
    for (const f of [FILE, 'main-ctl-daily-20250101T000000Z.tar.gz.age']) writeFileSync(join(dir, 'transfer', f), 'x');
    result('prepared', new Date().toISOString(), { file: FILE });
    expect(await finalizeRestore(db, c())).toBe(false);
    expect(existsSync(restoreDir(c()))).toBe(true);
    expect(await finalizeRestore(db, c(), { now: Date.now() + PREPARED_TTL_MS + 1000 })).toBe(false);
    expect(existsSync(restoreDir(c()))).toBe(false);
    expect(existsSync(join(dir, 'transfer', FILE))).toBe(false);
    expect(existsSync(join(dir, 'transfer', 'main-ctl-daily-20250101T000000Z.tar.gz.age'))).toBe(true); // чужой файл цел
    expect(last()).toBeUndefined();
  });
  it('скрипт дописал итог, пока проверялся юнит: ok, а не «исход неизвестен»', async () => {
    const t0 = Date.now();
    result('running', new Date(t0).toISOString());
    const unitActive = async () => { result('ok', new Date(t0 + 1000).toISOString()); return false; };
    expect(await finalizeRestore(db, c(), { now: t0 + 600_000, unitActive })).toBe(false);
    expect(JSON.parse(last()!.value)).toMatchObject({ state: 'ok' });
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'controller.restore'").all()).toEqual([{ status: 'succeeded' }]);
  });
  it('running: юнит активен или неизвестен — ждём; юнит исчез после паузы или таймаут — исход неизвестен, каталог очищен', async () => {
    const t0 = Date.now();
    result('running', new Date(t0).toISOString());
    expect(await finalizeRestore(db, c(), { now: t0 + 600_000, unitActive: async () => true })).toBe(true);
    expect(await finalizeRestore(db, c(), { now: t0 + 600_000, unitActive: async () => null })).toBe(true);
    expect(await finalizeRestore(db, c(), { now: t0 + 10_000, unitActive: async () => false })).toBe(true); // свежий: юнит мог ещё не стартовать
    expect(await finalizeRestore(db, c(), { now: t0 + 600_000, unitActive: async () => false })).toBe(false);
    expect(JSON.parse(last()!.value)).toMatchObject({ state: 'unknown' });
    expect(existsSync(restoreDir(c()))).toBe(false);
    result('running', new Date(t0).toISOString());
    expect(await finalizeRestore(db, c(), { now: t0 + RUNNING_TIMEOUT_MS + 1000 })).toBe(false);
    expect(db.prepare("SELECT status FROM procedures WHERE kind = 'controller.restore'").all()).toHaveLength(2);
  });
  it('сервер был выключен дольше таймаута: Orbit только запустился, архив не удаляется, скрипт продолжает', async () => {
    result('running', new Date(Date.now() - 3 * RUNNING_TIMEOUT_MS).toISOString());
    const o = { unitActive: async () => false };
    expect(await finalizeRestore(db, c(), { ...o, uptimeMs: 1000 })).toBe(true);
    expect(existsSync(restoreDir(c()))).toBe(true);
    expect(await finalizeRestore(db, c(), { ...o, uptimeMs: UNIT_GRACE_MS + 1000 })).toBe(false);
  });
  it('юнит в паузе перед перезапуском (activating) считается работающим', async () => {
    const term = (line: string) => ({ executeTerminal: vi.fn().mockResolvedValue({ lines: [line], exitCode: 0 }) });
    const t = term('ORBIT_UNIT=activating');
    expect(await unitActive(t, 'main')).toBe(true);
    expect(await unitActive(term('ORBIT_UNIT=active'), 'main')).toBe(true);
    expect(await unitActive(term('ORBIT_UNIT=failed'), 'main')).toBe(false);
    expect(await unitActive(term('ORBIT_UNIT=inactive'), 'main')).toBe(false);
    expect(await unitActive(term(''), 'main')).toBeNull();
  });
  it('failed: recovery и предупреждения попадают в restore.last', async () => {
    result('failed', 'b', { error: 'km: x', recovery: 'installer_restored', warnings: ['w'] });
    await finalizeRestore(db, c());
    expect(JSON.parse(last()!.value)).toMatchObject({ state: 'failed', recovery: 'installer_restored', warnings: ['w'] });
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
    expect(ins.json()).toMatchObject({ komodoVersion: TAG });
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
    expect(cmd).toContain('/etc/systemd/system/orbit-restore.service');
    expect(cmd).toContain('Restart=on-failure');
    expect(cmd).toContain('systemctl enable --quiet orbit-restore');
    const d = join(dir, 'data/restore');
    expect(readFileSync(join(d, 'restore.env'), 'utf8')).toContain('KM_IMAGE=');
    expect(readFileSync(join(d, 'entries.tsv'), 'utf8')).toContain('ingress\t/opt/orbit/ingress-caddy\tingress-caddy.ingress');
    expect(readFileSync(join(d, 'km-expect.txt'), 'utf8')).toBe('Server\t12\nStack\t3\n');
    expect(existsSync(join(d, 'controller-restore.sh'))).toBe(true);
    const st = await req('GET', '/api/setup/restore/status');
    expect(st.json().result.state).toBe('running');
    // ключ не попал ни в ответы, ни в файлы восстановления, ни в журнал
    for (const b of [...KEYLOG, st.body]) expect(b).not.toContain(key);
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain(key);
    for (const f of ['restore.env', 'km-expect.txt', 'entries.tsv']) expect(readFileSync(join(d, f), 'utf8')).not.toContain(key);
  });

  it('inspect, тик сверки, apply: архив не удаляется до apply (маркер prepared)', async () => {
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key })).statusCode).toBe(200);
    expect(JSON.parse(readFileSync(join(dir, 'data/restore/result.json'), 'utf8')).state).toBe('prepared');
    expect(await finalizeRestore(db, { dataDir: join(dir, 'data') })).toBe(false);
    expect(existsSync(join(dir, 'data/restore/backup/manifest.json'))).toBe(true);
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(202);
    // повторный apply при running: 409, юнит второй раз не запускается
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(409);
    expect(term).toHaveBeenCalledOnce();
  });

  it('загрузка новой копии сбрасывает прежнюю проверенную', async () => {
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key })).statusCode).toBe(200);
    expect((await req('PUT', `/api/setup/restore/upload?name=${FILE}`, readFileSync(join(dir, 'enc')))).statusCode).toBe(201);
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).json()).toMatchObject({ error: 'not_inspected' });
  });

  it('обрыв потока терминала после запуска (Core остановлен скриптом): 202, итог за сверкой', async () => {
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key })).statusCode).toBe(200);
    term.mockRejectedValueOnce(new TypeError('terminated'));
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(202);
    expect((await req('GET', '/api/setup/restore/status')).json().result.state).toBe('running');
  });

  it.each([
    ['код 1', () => Promise.resolve({ lines: [], exitCode: 1 })],
    ['ошибка HTTP', () => Promise.reject(new KomodoError('/terminal/execute', 500, 'agent offline'))],
  ])('определённый отказ запуска (%s): маркер снова prepared, архив цел, повтор сразу возможен', async (_n, fail) => {
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key })).statusCode).toBe(200);
    term.mockImplementationOnce(fail);
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).not.toBe(202);
    expect((await req('GET', '/api/setup/restore/status')).json().result.state).toBe('prepared');
    expect(existsSync(join(dir, 'data/restore/backup/manifest.json'))).toBe(true);
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(202);
  });

  it('код выхода неизвестен: маркер остаётся running', async () => {
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key })).statusCode).toBe(200);
    term.mockResolvedValueOnce({ lines: [], exitCode: null });
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(422);
    expect((await req('GET', '/api/setup/restore/status')).json().result.state).toBe('running');
  });

  it('apply без проверки: 409; чужой scope и неверный ключ: 422, каталог убран', async () => {
    expect((await req('POST', '/api/setup/restore/apply', { confirm_dangerous: true })).statusCode).toBe(409);
    expect((await req('PUT', '/api/setup/restore/upload?name=main-svc-daily-20261217T060000Z.tar.gz.age', Buffer.from('x'))).statusCode).toBe(422);
    const { key } = await upload();
    expect((await req('POST', '/api/setup/restore/inspect', { file: FILE, key: await generateX25519Identity() })).json()).toMatchObject({ error: 'wrong_key' });
    expect(existsSync(join(dir, 'data/restore/backup'))).toBe(false); // остался только маркер prepared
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
