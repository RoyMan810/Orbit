// Обновление контроллера: план и отказы, запуск (копия, юнит), итог, загрузка образа Orbit, periphery серверов, версии.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { emptyTopology } from '../topology/types.ts';
import { ControllerRefusal, finalizeUpgrade, FREE_SPACE, listHostImages, planController, removeOldImages, readImages, startControllerUpdate, startUpgradeWatcher, updateServers, peripheryCommand, uploadOrbitImage, type ControllerDeps, type UpgradeResult } from './controller.ts';
import { loadControllerCompat, requireKomodoCliImage } from './controller-compat.ts';
import { applyLock } from '../apply/apply.ts';
import { startUpdate } from './module-update.ts';
import { checkController, checkVersions } from './versions.ts';

const D = (c: string) => `sha256:${c.repeat(64)}`;
const registry = loadModules(join(import.meta.dirname, '../../../modules'));
const log = { warn: vi.fn(), error: vi.fn() };
const hasTar = spawnSync('tar', ['--version']).status === 0;

let db: Db, dir: string;
let servers: { name: string; info: { state?: string; version?: string } }[];
let terminal: ReturnType<typeof vi.fn>;
let version: string;

const fetchStub = (async (url: string) => {
  if (url.includes('/releases?')) return new Response(JSON.stringify([{ tag_name: 'v2.3.5' }]));
  if (url.includes('api.github.com')) return new Response(JSON.stringify({ tag_name: 'v2.3.5' }));
  if (url.includes('/token')) return new Response(JSON.stringify({ token: 'T' }));
  return new Response('', { headers: { 'docker-content-digest': url.includes('periphery') ? D('b') : D('a') } });
}) as unknown as typeof fetch;

const deps = (over: Partial<ControllerDeps> = {}): ControllerDeps => ({
  db, registry, log, fetch: fetchStub, version: '0.5.0', retryMs: 1, poll: { intervalMs: 1, timeoutMs: 200 },
  config: { secretsDir: '/nonexistent', dataDir: dir, komodoUrl: 'https://k', controller: { serverName: 'main', certMode: 'acme_http01' } },
  client: { executeTerminal: terminal, listServers: async () => servers, getVersion: async () => ({ version }) } as never,
  backup: async () => ({ ok: true, backupId: 5 }), ...over,
});
const proc = (id: number) => db.prepare('SELECT * FROM procedures WHERE id = ?').get(id) as { status: string; error: string | null; details: string };
const windows = () => (db.prepare('SELECT COUNT(*) AS n FROM maintenance_windows').get() as { n: number }).n;
const notified = () => (db.prepare("SELECT payload FROM notify_queue WHERE kind = 'controller.update'").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
const decode = (cmd: string) => Buffer.from(/echo ([A-Za-z0-9+/=]+) \|/.exec(cmd)?.[1] ?? '', 'base64').toString();

beforeEach(() => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'orbit-ctl-'));
  version = '2.3.4';
  servers = [{ name: 'main', info: { state: 'Ok', version: '2.3.4' } }];
  // проверка «юнит активен» (systemctl is-active) по умолчанию отвечает «не активен» (код 3)
  terminal = vi.fn(async (_s: string, cmd: string) => ({ lines: decode(cmd).includes('ORBIT_FREE_KB') ? ['ORBIT_FREE_KB=20000000'] : [] as string[], exitCode: decode(cmd) === 'systemctl is-active --quiet orbit-upgrade' ? 3 : 0 }));
  const t = { ...emptyTopology(['198.51.100.7']), modules: { backup: {} }, servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller'] }, { id: 'n2', address: '203.0.113.12', roles: [] }, { id: 'n3', address: '203.0.113.13', roles: [] }, { id: 'n4', address: '203.0.113.14', roles: [] }] };
  db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));
  setSetting(db, 'backup.age_public', 'age1main');
  setSetting(db, 'backup.age_service_public', 'age1service');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const code = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e as ControllerRefusal).code);

describe('место на диске', () => {
  it.skipIf(spawnSync('bash', ['-c', 'true']).status !== 0)('скрипт берёт наименьшее из каталогов; df не ответил: строки нет', () => {
    const run = (df: string) => spawnSync('bash', ['-s'], { input: `docker() { echo /var; }; [() { return 0; }; df() { echo Filesystem; ${df}; }\n${FREE_SPACE}`, encoding: 'utf8' }).stdout.trim();
    expect(run('case "$2" in /opt/orbit) echo "/dev/b 1 1 5000 1% /opt" ;; *) echo "/dev/a 1 1 70000 1% /" ;; esac')).toBe('ORBIT_FREE_KB=5000');
    expect(run('return 1')).toBe('');
  });
  const free = (lines: string[]) => terminal.mockImplementation(async () => ({ lines, exitCode: 0 }));
  it('мало места: отказ до скачивания; ответа нет: предупреждение в плане, а не «всё хорошо»', async () => {
    free(['ORBIT_FREE_KB=1048576']);
    await expect(planController(deps(), { komodo_tag: '2.4.0' })).rejects.toMatchObject({ code: 'no_space', message: expect.stringContaining('свободно 1.0 ГБ') as string });
    expect(terminal).toHaveBeenCalledTimes(1);
    free([]);
    expect((await planController(deps(), { komodo_tag: '2.4.0' })).steps.map((s) => s.id)).toContain('disk');
    free(['ORBIT_FREE_KB=3145728']);
    expect((await planController(deps(), { komodo_tag: '2.4.0' })).steps.map((s) => s.id)).not.toContain('disk');
  });
});

describe('образы Orbit на диске', () => {
  const REPO = 'ghcr.io/royman810/orbit';
  const img = (x: string, day: number, o: object = {}) => `ORBIT_IMG=${JSON.stringify({ id: D(x), created: `2026-12-0${day}T00:00:00Z`, size: 100, tags: [], digests: [`${REPO}@${D(x)}`], labels: { 'org.opencontainers.image.version': `1.${day}.0` }, ...o })}`;
  const RUN = `ORBIT_RUNNING=${REPO}:1.4.0@${D('d')} ${D('d')}`;
  const host = [RUN, img('a', 1, { tags: ['orbit:x', `${REPO}:1.1.0`] }), img('b', 2), img('c', 3), img('d', 4), img('e', 5), img('f', 1, { tags: ['ghcr.io/royman810/orbit-probe:1'], digests: [], labels: null })];
  /** Успешные обновления Orbit в журнале, от старого к новому. */
  const ran = (...ids: string[]) => ids.forEach((x) => db.prepare("INSERT INTO procedures (kind, status, started_at, author, details) VALUES ('controller.update', 'succeeded', 'x', 'a', ?)").run(JSON.stringify({ plan: { komodo: null, orbit: { image_id: D(x) } } })));
  const keeps = async () => Object.fromEntries((await listHostImages(deps())).map((i) => [i.version, i.keep]));
  const scripts = () => terminal.mock.calls.map((c) => decode((c as [string, string])[1]));
  const reply = (lines: string[], removed: string[] = []) => terminal.mockImplementation(async (_s: string, cmd: string) => ({ lines: decode(cmd).includes('docker rmi') ? removed : lines, exitCode: 0 }));

  it('работающий, предыдущий и более новый остаются, чужие образы не показываются', async () => {
    ran('c', 'd');
    reply(host);
    expect(await keeps()).toEqual({ '1.5.0': 'newer', '1.4.0': 'running', '1.3.0': 'previous', '1.2.0': null, '1.1.0': null });
  });
  it('предыдущий тот, что работал, а не последний по дате: 1.3.0 только скачан планом', async () => {
    ran('b', 'd');
    reply(host);
    expect(await keeps()).toMatchObject({ '1.3.0': null, '1.2.0': 'previous', '1.1.0': null });
  });
  it('предыдущий неизвестен (одно обновление, образ сменён в обход Orbit, образа нет на диске): ничего не удаляется', async () => {
    reply(host);
    expect(Object.values(await keeps())).not.toContain(null);
    ran('d');
    expect(Object.values(await keeps())).not.toContain(null);
    ran('c');
    expect(Object.values(await keeps())).not.toContain(null);
    ran('9', 'd');
    expect(Object.values(await keeps())).not.toContain(null);
    expect(await code(removeOldImages(deps(), [D('a')], 'admin'))).toBe('nothing');
  });
  it('вывод оборван: исход неизвестен, а не «остались»; удалённое записано в журнал', async () => {
    ran('c', 'd');
    terminal.mockImplementation(async (_s: string, cmd: string) => (decode(cmd).includes('docker rmi') ? { lines: [`ORBIT_REMOVED=${D('a')}`], exitCode: null } : { lines: host, exitCode: 0 }));
    expect(await code(removeOldImages(deps(), [D('a'), D('b')], 'admin'))).toBe('outcome_unknown');
    expect((db.prepare('SELECT summary FROM revisions').all() as { summary: string }[]).map((r) => r.summary).join()).toContain('удалены старые образы Orbit (1)');
  });
  it('удаляются только старые, даже если передан id работающего; занятый образ в left', async () => {
    ran('c', 'd');
    reply(host, [`ORBIT_REMOVED=${D('a')}`]);
    const r = await removeOldImages(deps(), ['a', 'b', 'c', 'd', 'e', 'f'].map(D), 'admin');
    expect(r).toEqual({ removed: ['orbit:x'], left: [`${REPO}@${D('b')}`] });
    const script = scripts().at(-1)!;
    expect(script).toContain("docker rmi 'orbit:x'");
    for (const x of ['c', 'd', 'e', 'f']) expect(script).not.toContain(D(x));
  });
  it('работающий образ не определён или удалять нечего: отказ, docker rmi не запускается', async () => {
    reply(host.slice(1));
    expect(await code(removeOldImages(deps(), [D('a')], 'admin'))).toBe('images_unknown');
    reply(host);
    expect(await code(removeOldImages(deps(), [D('d')], 'admin'))).toBe('nothing');
    expect(scripts().join()).not.toContain('docker rmi');
  });
});

describe('план', () => {
  it('отказы: ничего не выбрано, та же версия, непроверенная, нет образа', async () => {
    expect(await code(planController(deps(), {}))).toBe('nothing');
    expect(await code(planController(deps(), { komodo_tag: '2.3.4' }))).toBe('same_version');
    expect(await code(planController(deps(), { komodo_tag: '2.3.5' }))).toBe('unverified');
    expect(await code(planController(deps(), { orbit_image: 'x' }))).toBe('no_image');
  });
  it('версия ниже текущей отклоняется даже с confirm_unverified', async () => {
    expect(await code(planController(deps(), { komodo_tag: '2.3.3', confirm_unverified: true }))).toBe('downgrade');
  });
  it('непроверенная minor несовместима даже с confirm_unverified; та же minor требует подтверждения', async () => {
    expect(await code(planController(deps(), { komodo_tag: '2.5.0', confirm_unverified: true }))).toBe('incompatible');
    expect(await code(planController(deps(), { komodo_tag: '2.5.0' }))).toBe('incompatible');
    expect(await code(planController(deps(), { komodo_tag: '2.3.9' }))).toBe('unverified');
  });
  it('2.3.4 -> 2.4.0: проверенный переход на новую minor, дамп снимает km прежней версии', async () => {
    expect((await planController(deps(), { komodo_tag: '2.4.0' })).komodo).toMatchObject({ from: '2.3.4', verified: true, km_image: requireKomodoCliImage('2.3.4') });
  });
  it('проверенная версия Komodo: digest из compat.yaml, а не из реестра', async () => {
    const images = loadControllerCompat().verified.find((v) => String(v.komodo) === '2.4.0')!.images!;
    expect((await planController(deps(), { komodo_tag: '2.4.0' })).komodo!.to).toEqual({ tag: '2.4.0', core: images.core, periphery: images.periphery });
    await checkController({ db, registry: undefined as never, log: { warn: vi.fn() } }, '2.3.4', (async () => new Response(null, { status: 500 })) as never);
    expect(db.prepare("SELECT available_digest FROM versions WHERE module = 'controller'").get()).toEqual({ available_digest: images.core });
  });
  it('непроверенная версия с флагом: digest обоих образов в плане, шаги опасные, hash стабилен', async () => {
    const p = await planController(deps(), { komodo_tag: 'v2.3.5', confirm_unverified: true });
    expect(p.komodo).toMatchObject({ from: '2.3.4', verified: false, to: { tag: '2.3.5', core: D('a'), periphery: D('b') } });
    expect(p.steps.map((s) => s.id)).toEqual(['backup', 'komodo', 'after']);
    expect(p.steps.find((s) => s.id === 'komodo')!.dangerous).toBe(true);
    expect((await planController(deps(), { komodo_tag: '2.3.5', confirm_unverified: true })).hash).toBe(p.hash);
  });
  it('версии Core нет в compat: план отказывает (образ km для дампа неизвестен)', async () => {
    version = '2.3.0';
    expect(await code(planController(deps(), { komodo_tag: '2.3.5', confirm_unverified: true }))).toBe('compat_unknown');
  });
  it('образ km в плане и в upgrade.env берётся по версии работающего Core, версия цели и исходная передаются скрипту', async () => {
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    expect(plan.komodo!.km_image).toBe(requireKomodoCliImage('2.3.4'));
    expect(plan.steps.find((s) => s.id === 'komodo')!.summary).toContain('нет в compat.yaml');
    await startControllerUpdate(d, plan, 'admin').done;
    const env = readFileSync(join(dir, 'upgrade/upgrade.env'), 'utf8');
    expect(env).toContain(`KM_IMAGE='${requireKomodoCliImage('2.3.4')}'`);
    expect(env).toContain("CORE_VERSION='2.3.5'");
    expect(env).toContain("FROM_VERSION='2.3.4'");
  });
  it('Komodo недоступен: версия Core неизвестна, план не строится', async () => {
    const d = deps({ client: { ...deps().client, getVersion: async () => { throw new Error('down'); } } as never });
    expect(await code(planController(d, { komodo_tag: '2.3.5', confirm_unverified: true }))).toBe('komodo_unavailable');
  });
});

describe('копия перед обновлением', () => {
  it('нет ключа или роли backup на контроллере: отказ уже в плане, на сервер ничего не идёт', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
    expect(await code(planController(deps(), { komodo_tag: '2.4.0' }))).toBe('no_backup_key');
    db.prepare("UPDATE drafts SET body = json_set(body, '$.modules', json('{}')) WHERE id = 'applied'").run();
    await expect(planController(deps(), { komodo_tag: '2.4.0' })).rejects.toMatchObject({ code: 'no_backup_role', message: expect.stringContaining('«Делать бэкапы»') as string });
    expect(terminal).not.toHaveBeenCalled();
  });
});

describe('запуск', () => {
  it('без копии контроллера юнит не запускается, окно закрыто, процедура failed, уведомление ушло', async () => {
    const d = deps({ backup: async () => ({ ok: false, error: 'нет места' }) });
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    terminal.mockClear();
    const { id, done } = startControllerUpdate(d, plan, 'admin');
    await done;
    expect(proc(id)).toMatchObject({ status: 'failed' });
    expect(proc(id).error).toContain('нет места');
    // итог для экрана: без него опрос интерфейса не узнал бы, что процедура закончилась
    expect(JSON.parse(getSetting(db, 'controller.upgrade_last')!)).toMatchObject({ state: 'failed', procedure_id: id, error: expect.stringContaining('нет места') });
    expect(terminal).not.toHaveBeenCalled();
    expect(windows()).toBe(0);
    expect(getSetting(db, 'controller.upgrade_pending')).toBeNull();
    expect(notified()[0]).toMatchObject({ result: 'failed' });
  });
  it('с копией: файлы скрипта, постоянный юнит systemd, окно открыто, процедура идёт; повторный запуск отказан', async () => {
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    terminal.mockClear();
    const { id, done } = startControllerUpdate(d, plan, 'admin');
    expect(await code((async () => startControllerUpdate(d, plan, 'admin'))())).toBe('busy');
    await done;
    expect(proc(id).status).toBe('running');
    expect(windows()).toBe(1);
    const env = readFileSync(join(dir, 'upgrade/upgrade.env'), 'utf8');
    expect(env).toContain(`CORE_IMAGE='ghcr.io/moghtech/komodo-core:2.3.5@${D('a')}'`);
    expect(env).toContain(`PERIPHERY_IMAGE='ghcr.io/moghtech/komodo-periphery:2.3.5@${D('b')}'`);
    expect(env).toContain('DO_ORBIT=0');
    const [server, cmd] = terminal.mock.calls[1] as [string, string]; // [0] — проверка юнита
    expect(server).toBe('main');
    const script = decode(cmd);
    expect(script).toContain('ExecStart=/bin/bash /opt/orbit/orbit/data/upgrade/controller-upgrade.sh /opt/orbit/orbit/data/upgrade');
    // после kill и перезагрузки скрипт запускается снова
    expect(script).toContain('Restart=on-failure');
    expect(script).toContain('systemctl enable --quiet orbit-upgrade');
    expect(script).toContain('systemctl start --no-block orbit-upgrade');
    expect(JSON.parse(readFileSync(join(dir, 'upgrade/result.json'), 'utf8')).state).toBe('running');
    expect(await finalizeUpgrade(db, d.config)).toBe(true); // скрипт ещё работает
  });
  it('отказ запуска юнита (код 1): ничего не менялось, окно закрыто, pending снят', async () => {
    terminal.mockResolvedValue({ lines: [], exitCode: 1 });
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    const { id, done } = startControllerUpdate(d, plan, 'admin');
    await done;
    expect(proc(id).status).toBe('failed');
    expect(windows()).toBe(0);
    expect(getSetting(db, 'controller.upgrade_pending')).toBeNull();
    expect(JSON.parse(getSetting(db, 'controller.upgrade_last')!)).toMatchObject({ state: 'failed', procedure_id: id });
  });
  it('юнит обновления уже активен: каталог не удаляется, отказ', async () => {
    terminal.mockResolvedValue({ lines: [], exitCode: 0 }); // is-active: 0 = активен
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    mkdirSync(join(dir, 'upgrade'));
    writeFileSync(join(dir, 'upgrade/marker'), 'x');
    terminal.mockClear();
    const { id, done } = startControllerUpdate(d, plan, 'admin');
    await done;
    expect(existsSync(join(dir, 'upgrade/marker'))).toBe(true);
    expect(proc(id).status).toBe('failed');
    expect(terminal).toHaveBeenCalledTimes(1);
  });
});

describe('итог после перезапуска Orbit', () => {
  const start = async () => {
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    const s = startControllerUpdate(d, plan, 'admin');
    await s.done;
    db.prepare("UPDATE procedures SET status = 'unknown', finished_at = NULL WHERE id = ?").run(s.id); // markInterruptedProcedures при старте
    return { d, id: s.id };
  };
  const writeResult = (d: ControllerDeps, r: Partial<UpgradeResult>) => writeFileSync(join(d.config.dataDir, 'upgrade/result.json'), JSON.stringify({ started: 'x', updated: new Date().toISOString(), steps: [], error: null, ...r }));
  it('ok: процедура succeeded, окно закрыто, версия записана, Telegram, каталог убран', async () => {
    const { d, id } = await start();
    writeResult(d, { state: 'ok', steps: [{ step: 'komodo', ok: true, at: 'x' }] });
    expect(await finalizeUpgrade(db, d.config)).toBe(false);
    expect(proc(id).status).toBe('succeeded');
    expect(windows()).toBe(0);
    expect(getSetting(db, 'controller.komodo_tag')).toBe('2.3.5');
    expect(notified()[0]).toMatchObject({ result: 'ok', komodo: '2.3.5' });
    expect(existsSync(join(dir, 'upgrade'))).toBe(false);
    expect(JSON.parse(getSetting(db, 'controller.upgrade_last')!)).toMatchObject({ state: 'ok' });
  });
  it('два параллельных finalize: процедура завершается и сообщение уходит один раз', async () => {
    const { d, id } = await start();
    writeResult(d, { state: 'ok', steps: [{ step: 'komodo', ok: true, at: 'x' }] });
    const [a, b] = await Promise.all([finalizeUpgrade(db, d.config, async () => '2.3.5'), finalizeUpgrade(db, d.config, async () => '2.3.5')]);
    expect([a, b]).toEqual([false, true]);
    expect(proc(id).status).toBe('succeeded');
    expect(notified()).toHaveLength(1);
  });
  it('версия Core после обновления: подтверждена или не подтверждена записывается в итог', async () => {
    for (const [got, ok] of [['2.3.5', true], ['2.3.4', false]] as const) {
      const { d, id } = await start();
      writeResult(d, { state: 'ok', steps: [{ step: 'komodo', ok: true, at: 'x' }] });
      await finalizeUpgrade(db, d.config, async () => got);
      const steps = (JSON.parse(proc(id).details) as { steps: { step: string; ok: boolean; note: string }[] }).steps;
      expect(steps.at(-1)).toMatchObject({ step: 'version', ok });
      expect(steps.at(-1)!.note).toContain(ok ? 'подтверждена' : 'не подтверждена');
      db.prepare('DELETE FROM procedures').run();
    }
  });
  it('GetVersion не ответил: версия не подтверждена, итог процедуры не меняется', async () => {
    const { d, id } = await start();
    writeResult(d, { state: 'ok', steps: [{ step: 'komodo', ok: true, at: 'x' }] });
    await finalizeUpgrade(db, d.config, async () => { throw new Error('down'); });
    expect(proc(id).status).toBe('succeeded');
    expect((JSON.parse(proc(id).details) as { steps: { ok: boolean }[] }).steps.at(-1)!.ok).toBe(false);
  });
  it('failed с откатом: процедура failed, версия Komodo не меняется', async () => {
    const { d, id } = await start();
    writeResult(d, { state: 'failed', error: 'komodo: откат', steps: [{ step: 'komodo', ok: false, at: 'x', rolled_back: true }] });
    await finalizeUpgrade(db, d.config);
    expect(proc(id)).toMatchObject({ status: 'failed', error: 'komodo: откат' });
    expect(getSetting(db, 'controller.komodo_tag')).toBeNull();
    expect(windows()).toBe(0);
  });
  it('Komodo обновлён, Orbit откатился: версия Komodo записывается по успешному шагу', async () => {
    const { d } = await start();
    writeResult(d, { state: 'failed', error: 'orbit', steps: [{ step: 'komodo', ok: true, at: 'x' }, { step: 'orbit', ok: false, at: 'x', rolled_back: true }] });
    await finalizeUpgrade(db, d.config);
    expect(getSetting(db, 'controller.komodo_tag')).toBe('2.3.5');
  });
  it('running свежий: ждём; running давно: исход неизвестен, не успех', async () => {
    const { d, id } = await start();
    writeResult(d, { state: 'running' });
    expect(await finalizeUpgrade(db, d.config)).toBe(true);
    writeResult(d, { state: 'running', updated: '2020-01-01T00:00:00.000Z' });
    expect(await finalizeUpgrade(db, d.config, undefined, 1000)).toBe(true); // Orbit только запустился: скрипт ещё продолжит
    expect(await finalizeUpgrade(db, d.config)).toBe(false);
    expect(proc(id).status).toBe('unknown');
  });
});

(hasTar ? describe : describe.skip)('загрузка образа Orbit', { timeout: 30_000 }, () => {
  const makeTar = (tags: string[] | null) => {
    const src = mkdtempSync(join(tmpdir(), 'orbit-img-'));
    writeFileSync(join(src, 'manifest.json'), JSON.stringify([{ Config: 'c.json', RepoTags: tags, Layers: [] }]));
    const out = join(src, 'image.tar');
    spawnSync('tar', ['-cf', 'image.tar', 'manifest.json'], { cwd: src });
    const buf = readFileSync(out);
    rmSync(src, { recursive: true, force: true });
    return buf;
  };
  const loaded = `ORBIT_IMAGE_ID=${D('c')}`;
  const inspected = ['ORBIT_VERSION=0.6.0', 'ORBIT_MODULES=remnawave ingress-nginx '];
  it('не tar отвергается, файл не остаётся', async () => {
    await expect(uploadOrbitImage(deps(), Readable.from([Buffer.alloc(2048, 1)]), 'admin')).rejects.toThrow(/не tar/);
    expect(terminal).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'orbit-images')) ? readdirSyncSafe(join(dir, 'orbit-images')) : []).toEqual([]);
  });
  it('tar без тега и с latest отвергаются', async () => {
    await expect(uploadOrbitImage(deps(), Readable.from([makeTar(null)]), 'admin')).rejects.toThrow(/нет тега/);
    await expect(uploadOrbitImage(deps(), Readable.from([makeTar(['orbit:latest'])]), 'admin')).rejects.toThrow(/плавающий/);
  });
  it('tar с тегом: docker load на хосте, ID и версия в записи, файл удалён', async () => {
    terminal.mockResolvedValue({ lines: ['Loaded image: orbit:0.6.0', loaded, ...inspected], exitCode: 0 });
    const row = await uploadOrbitImage(deps(), Readable.from([makeTar(['orbit:0.6.0'])]), 'admin');
    expect(row).toMatchObject({ tag: 'orbit:0.6.0', image_id: D('c'), version: '0.6.0' });
    expect(decode((terminal.mock.calls[1] as [string, string])[1])).toContain('docker load -i /opt/orbit/orbit/data/orbit-images/');
    expect(readImages(db)).toHaveLength(1);
    expect(readdirSyncSafe(join(dir, 'orbit-images'))).toEqual([]);
  });
  it('тот же тег, что у работающего образа: отказ до docker load', async () => {
    const d = deps(); d.config.orbitImage = 'orbit:0.6.0';
    await expect(uploadOrbitImage(d, Readable.from([makeTar(['orbit:0.6.0'])]), 'admin')).rejects.toThrow(/уже работает/);
    expect(terminal.mock.calls.map((c) => decode((c as [string, string])[1])).join('\n')).not.toContain('docker load');
  });
  it('старая установка без ORBIT_IMAGE: тег работающего контейнера берётся из docker inspect, отказ до docker load', async () => {
    terminal.mockResolvedValue({ lines: [`ORBIT_RUNNING=orbit:0.6.0 ${D('d')}`], exitCode: 0 });
    await expect(uploadOrbitImage(deps(), Readable.from([makeTar(['orbit:0.6.0'])]), 'admin')).rejects.toThrow(/уже работает/);
    expect(decode((terminal.mock.calls[0] as [string, string])[1])).toContain('docker inspect');
    expect(terminal).toHaveBeenCalledTimes(1);
  });
  it('другой тег, но тот же ID, что у работающего: отказ, лишний тег снимается, записи нет', async () => {
    const d = deps(); d.config.orbitImage = 'orbit:0.5.0';
    terminal.mockResolvedValue({ lines: ['ORBIT_PREV_ID=', loaded, `ORBIT_RUNNING_ID=${D('c')}`], exitCode: 0 });
    await expect(uploadOrbitImage(d, Readable.from([makeTar(['orbit:0.6.0'])]), 'admin')).rejects.toThrow(/тот же образ/);
    expect(decode((terminal.mock.calls[1] as [string, string])[1])).toContain("docker image inspect -f '{{.Id}}' 'orbit:0.5.0'");
    expect(decode((terminal.mock.calls[2] as [string, string])[1])).toContain("docker rmi 'orbit:0.6.0'");
    expect(readImages(db)).toEqual([]);
  });
  it('образ загружен, а проверка на хосте сорвалась: под тегом возвращается прежний образ, причина названа', async () => {
    terminal.mockResolvedValue({ lines: [`ORBIT_PREV_ID=${D('e')}`, loaded], exitCode: 1 });
    await expect(uploadOrbitImage(deps(), Readable.from([makeTar(['orbit:0.6.0'])]), 'admin')).rejects.toThrow(/загружен, но проверить/);
    expect(decode((terminal.mock.calls.at(-1) as [string, string])[1])).toContain(`docker tag ${D('e')} 'orbit:0.6.0'`);
    expect(readImages(db)).toEqual([]);
  });
  it('старт Orbit убирает файл прерванной загрузки', async () => {
    mkdirSync(join(dir, 'orbit-images'), { recursive: true });
    writeFileSync(join(dir, 'orbit-images/x.tar.part'), 'x');
    startUpgradeWatcher(db, deps().config, { warn: () => undefined }).stop();
    await vi.waitFor(() => expect(existsSync(join(dir, 'orbit-images'))).toBe(false));
  });
  it('исход docker load неизвестен (обрыв): запись не создаётся', async () => {
    terminal.mockResolvedValue({ lines: [], exitCode: null });
    await expect(uploadOrbitImage(deps(), Readable.from([makeTar(['orbit:0.6.0'])]), 'admin')).rejects.toThrow(/неизвестен/);
    expect(readImages(db)).toEqual([]);
  });
});
const readdirSyncSafe = (p: string): string[] => (spawnSync('ls', ['-A', p.replaceAll('\\', '/')], { encoding: 'utf8' }).stdout ?? '').split('\n').filter(Boolean);

describe('periphery серверов', () => {
  it('по одному: недоступный пропущен, текущий не трогается, обрыв терминала не сбой, успех по версии; итог честный', async () => {
    servers = [
      { name: 'main', info: { state: 'Ok', version: '2.3.4' } },
      { name: 'n2', info: { state: 'Ok', version: '2.3.3' } },
      { name: 'n3', info: { state: 'NotOk', version: '2.3.3' } },
      { name: 'n4', info: { state: 'Ok', version: '2.3.4' } },
    ];
    terminal.mockImplementation(async (name: string) => {
      servers.find((s) => s.name === name)!.info.version = '2.3.4'; // агент перезапущен и переподключился
      throw new Error('terminal closed'); // терминал закрылся вместе с periphery
    });
    const { id, done } = await updateServers(deps(), 'admin');
    const out = await done;
    expect(out).toEqual([{ server: 'n2', state: 'updated' }, { server: 'n3', state: 'skipped', detail: expect.stringContaining('недоступен') }, { server: 'n4', state: 'current' }]);
    expect(terminal).toHaveBeenCalledTimes(1);
    const cmd = (terminal.mock.calls[0] as [string, string])[1];
    expect(cmd).toContain('/v2.3.4/scripts/setup-periphery.py');
    expect(cmd).toContain('python3 - --version v2.3.4');
    // пропуск = не полный успех
    expect(proc(id).status).toBe('failed');
    expect(proc(id).error).toContain('n3');
  });
  it('ответ терминала не закрылся после перезапуска агента: обновление не ждёт его', async () => {
    servers = [{ name: 'main', info: { state: 'Ok', version: '2.3.4' } }, { name: 'n2', info: { state: 'Ok', version: '2.3.3' } }, { name: 'n4', info: { state: 'Ok', version: '2.3.3' } }];
    terminal.mockImplementation((name: string) => {
      servers.find((s) => s.name === name)!.info.version = '2.3.4';
      return new Promise(() => undefined);
    });
    const { done } = await updateServers(deps(), 'admin');
    expect((await done).map((o) => o.state)).toEqual(['updated', 'skipped', 'updated']) // n3 в Komodo нет;
  });
  it('версия не подтвердилась: unknown, а не успех; ненулевой код скрипта: failed', async () => {
    servers = [{ name: 'main', info: { state: 'Ok', version: '2.3.4' } }, { name: 'n2', info: { state: 'Ok', version: '2.3.3' } }, { name: 'n3', info: { state: 'Ok', version: '2.3.3' } }];
    terminal.mockImplementation(async (name: string) => (name === 'n3' ? { lines: [], exitCode: 1 } : { lines: [], exitCode: null }));
    const { id, done } = await updateServers(deps(), 'admin');
    expect((await done).map((o) => o.state)).toEqual(['unknown', 'failed', 'skipped']);
    expect(proc(id).status).toBe('unknown');
  });
  it.skipIf(spawnSync('bash', ['-c', 'true']).status !== 0).each([
    ['curl не достучался', 'exit 6', false],
    ['curl ответил пусто с кодом 0', 'exit 0', false],
    ['скрипт получен', 'echo script', true],
  ])('команда агента, %s: код выхода это показывает', (_n, curl, ok) => {
    const stubs = [`curl() { ${curl}; }`, 'id() { echo 1000; }', 'sudo() { echo sudo; "$@"; }', 'python3() { cat; echo "args $*"; }'].join('; ');
    const r = spawnSync('bash', ['-c', `${stubs}; ${peripheryCommand('2.4.0')}`], { encoding: 'utf8' });
    expect(r.status === 0).toBe(ok);
    expect(r.stdout).toBe(ok ? 'sudo\nscript\nargs - --version v2.4.0\n' : '');
  });
  it('во время обновления контроллера серверы и модули не обновляются', async () => {
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    await startControllerUpdate(d, plan, 'admin').done;
    expect(await code(updateServers(d, 'admin'))).toBe('busy');
    expect(() => startUpdate({ db } as never, { module: 'm' } as never, 'a')).toThrow(/обновление контроллера/);
  });
  it('идёт применение: обновление контроллера отказывает', async () => {
    const d = deps();
    const plan = await planController(d, { komodo_tag: '2.3.5', confirm_unverified: true });
    applyLock.running = true;
    try { expect(() => startControllerUpdate(d, plan, 'a')).toThrow(/Идёт применение/); } finally { applyLock.running = false; }
    expect(windows()).toBe(0);
  });
  it('два запроса подряд: второй получает busy; после отказа Komodo запуск снова возможен', async () => {
    const bad = deps({ client: { ...deps().client, getVersion: async () => { throw new Error('down'); } } as never });
    expect(await code(updateServers(bad, 'a'))).toBe('komodo_unavailable');
    servers = [];
    const [a, b] = await Promise.allSettled([updateServers(deps(), 'a'), updateServers(deps(), 'a')]);
    expect([a.status, b.status]).toEqual(['fulfilled', 'rejected']);
    await (a as PromiseFulfilledResult<{ done: Promise<unknown> }>).value.done;
  });
});

describe('версии контроллера', () => {
  const newer = (async (url: string, init?: RequestInit) => (url.includes('/releases?') ? new Response(JSON.stringify([{ tag_name: 'v2.4.1' }])) : fetchStub(url, init))) as typeof fetchStub;
  it('checkVersions: строка controller с доступной версией, проверенность по compat.yaml, одно уведомление', async () => {
    await checkVersions({ db, registry, log, fetch: newer, komodoVersion: async () => '2.4.0' });
    const row = db.prepare("SELECT * FROM versions WHERE module = 'controller'").get() as Record<string, unknown>;
    expect(row).toMatchObject({ image: 'ghcr.io/moghtech/komodo-core', current_tag: '2.4.0', available_tag: '2.4.1', available_digest: D('a'), verified: 0, error: null });
    await checkVersions({ db, registry, log, fetch: newer, komodoVersion: async () => '2.4.0' });
    expect((db.prepare("SELECT payload FROM notify_queue WHERE kind = 'update.available'").all() as { payload: string }[]).filter((r) => r.payload.includes('"controller"'))).toHaveLength(1);
  });
  it('сбой GitHub: «неизвестно» с ошибкой, прежняя доступная версия остаётся', async () => {
    await checkVersions({ db, registry, log, fetch: newer, komodoVersion: async () => '2.4.0' });
    await checkVersions({ db, registry, log, fetch: (async () => new Response('', { status: 500 })) as never });
    expect(db.prepare("SELECT available_tag, error FROM versions WHERE module = 'controller'").get()).toMatchObject({ available_tag: '2.4.1', error: expect.stringContaining('500') });
  });
});

describe('образ km по версии (compat.yaml)', () => {
  it('известная версия даёт cli по digest, неизвестная отказ с причиной', () => {
    expect(requireKomodoCliImage('v2.3.4')).toMatch(/^ghcr\.io\/moghtech\/komodo-cli:2\.3\.4@sha256:[0-9a-f]{64}$/);
    expect(() => requireKomodoCliImage('2.9.9')).toThrow(/нет в installer\/compat\.yaml/);
  });
});
