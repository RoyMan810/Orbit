// CR-30: секреты хуков обновления в фоне берутся из файла роли; без файла автообновление отказывается до любых изменений.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { loadRoleSecrets, runApply } from '../apply/apply.ts';
import { startProcedure } from '../journal.ts';
import { openDb, type Db } from '../db/index.ts';
import { loadModules, ModuleLoadError, type ModuleRegistry } from '../modules/registry.ts';
import { clearRotated, collectRoleSecrets, readRotated, readRoleSecrets, recordRotation, staleRoleSecrets, syncRoleSecrets } from '../monitoring/role-secrets.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { planUpdate, UpdateRefusal, type UpdateDeps } from './module-update.ts';
import { runAutoUpdates } from './scheduler.ts';

const fixtures = resolve(import.meta.dirname, '../../test/fixtures/update-modules');
const hookOut = join(fixtures, 'test-upd/hooks/out.json');
const D1 = `sha256:${'c'.repeat(64)}`;
const OLD = `sha256:${'a'.repeat(64)}`;
const MASK = '#########';

let db: Db;
let registry: ModuleRegistry;
let k: ReturnType<typeof fakeKomodo>;
let dir: string;
const log = { warn: vi.fn(), error: vi.fn() };
const topo = (): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'web', 'core'] }],
  modules: { 'test-upd': { auto_update: true } },
  domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
});
const rolesDir = () => join(dir, 'roles');
const file = () => join(rolesDir(), 'main.test-upd.web.json');
const deps = (): UpdateDeps => ({
  db, config: { secretsDir: dir, dataDir: dir, komodoUrl: 'https://k' }, registry, log, client: k.api as never, poll: { intervalMs: 1 },
  healthWatchMs: 0, sleep: async () => {}, backup: async () => ({ ok: true, backupId: 7 }), backupController: async () => ({ ok: true, backupId: 8 }),
});
const req = { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1, auto: true };

beforeEach(() => {
  db = openDb(':memory:');
  registry = loadModules(fixtures);
  k = fakeKomodo();
  dir = mkdtempSync(join(tmpdir(), 'orbit-upd-secrets-'));
  const web = registry.get('test-upd')!.roles.web;
  web.stack!.hook_secrets = ['ADMIN_PASSWORD', 'API_TOKEN', 'OTHER'];
  web.update_secrets = ['ADMIN_PASSWORD', 'API_TOKEN'];
  db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(topo()));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  rmSync(hookOut, { force: true });
});

describe('схема и реестр', () => {
  it('update_secrets не из secrets/hook_secrets: ошибка загрузки реестра', () => {
    const d = mkdtempSync(join(tmpdir(), 'orbit-mods-'));
    try {
      const src = resolve(fixtures, 'test-upd');
      mkdirSync(join(d, 'test-upd/templates'), { recursive: true });
      for (const f of ['compat.yaml', 'images.lock']) writeFileSync(join(d, 'test-upd', f), readFileSync(join(src, f)));
      for (const f of ['web.yaml.hbs', 'core.yaml.hbs']) writeFileSync(join(d, 'test-upd/templates', f), readFileSync(join(src, 'templates', f)));
      writeFileSync(join(d, 'test-upd/module.yaml'), readFileSync(join(src, 'module.yaml'), 'utf8').replace('  web:\n', '  web:\n    update_secrets: [NOT_DECLARED]\n'));
      expect(() => loadModules(d)).toThrow(ModuleLoadError);
      expect(() => loadModules(d)).toThrow(/NOT_DECLARED/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('запись при применении', () => {
  it('в файл роли попадает объединение checks_secrets и update_secrets, без лишних секретов', async () => {
    registry.get('test-upd')!.roles.web.checks_secrets = ['OTHER'];
    for (const n of ['ADMIN_PASSWORD', 'API_TOKEN', 'OTHER', 'UNDECLARED']) await k.api.createVariable({ name: `TEST_UPD_${n}`, value: `v-${n}` });
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir });
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ ADMIN_PASSWORD: 'v-ADMIN_PASSWORD', API_TOKEN: 'v-API_TOKEN', OTHER: 'v-OTHER' });
    // роль убрана из топологии: файл удаляется
    await syncRoleSecrets({ client: k.api as never, registry, topology: { ...topo(), servers: [] }, secretsDir: dir });
    expect(existsSync(file())).toBe(false);
  });
});

describe('loadRoleSecrets', () => {
  it('в фоне берёт update_secrets из файла, остальные ключи и маску не отдаёт; без фона маска отбрасывается', async () => {
    mkdirSync(rolesDir());
    writeFileSync(file(), JSON.stringify({ ADMIN_PASSWORD: 'pw', API_TOKEN: MASK, OTHER: 'x' }));
    expect(await loadRoleSecrets(k.api as never, registry, 'test-upd', 'web', { secretsDir: dir, server: 'main' })).toEqual({ ADMIN_PASSWORD: 'pw' });
    await k.api.createVariable({ name: 'TEST_UPD_API_TOKEN', value: MASK });
    await k.api.createVariable({ name: 'TEST_UPD_OTHER', value: 'real' });
    expect(await loadRoleSecrets(k.api as never, registry, 'test-upd', 'web')).toEqual({ OTHER: 'real' });
  });
});

describe('автообновление', () => {
  const seed = () => db.prepare("INSERT OR REPLACE INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'web', 'example/web', '1.0.0', ?, '1.1.0', ?, 1, 'x')").run(OLD, D1);

  it('без файла (и с маской в нём): отказ до изменений, тег остаётся доступным для повтора', async () => {
    seed();
    // Variables секретов в Komodo нет вовсе: отказ называет секрет и что сделать, а не отправляет к пустому плану
    await expect(planUpdate(deps(), req)).rejects.toThrow(/Секрета ADMIN_PASSWORD, API_TOKEN.*нет в Komodo.*TEST_UPD_ADMIN_PASSWORD/);
    for (const n of ['ADMIN_PASSWORD', 'API_TOKEN']) await k.api.createVariable({ name: `TEST_UPD_${n}`, value: MASK });
    await expect(planUpdate(deps(), req)).rejects.toThrow(/примените план от имени администратора/);
    mkdirSync(rolesDir());
    writeFileSync(file(), JSON.stringify({ ADMIN_PASSWORD: 'pw', API_TOKEN: MASK }));
    await expect(planUpdate(deps(), req)).rejects.toBeInstanceOf(UpdateRefusal);
    // вручную (администратор) секреты из Variables, отказа нет
    await expect(planUpdate(deps(), { ...req, auto: false })).resolves.toBeTruthy();

    k.calls.length = 0;
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(k.calls.filter((c) => /deploy|createStack|updateStack/i.test(c))).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedures').get()).toMatchObject({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM maintenance_windows').get()).toMatchObject({ n: 0 });
    expect(db.prepare('SELECT auto_tried_tag AS t FROM versions').get()).toMatchObject({ t: null });
  });

  it('с файлом роли хук получает значения из файла (маска Variable и лишние ключи не передаются)', async () => {
    seed();
    registry.get('test-upd')!.hooks = { upgrade_pre: 'hooks/probe.ts' };
    await k.api.createVariable({ name: 'TEST_UPD_ADMIN_PASSWORD', value: MASK });
    mkdirSync(rolesDir());
    writeFileSync(file(), JSON.stringify({ ADMIN_PASSWORD: 'from-file', API_TOKEN: 'tok', OTHER: 'no' }));
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(db.prepare("SELECT COUNT(*) AS n FROM procedures WHERE kind = 'module.update'").get()).toMatchObject({ n: 1 });
    expect(JSON.parse(readFileSync(hookOut, 'utf8'))).toEqual({ ADMIN_PASSWORD: 'from-file', API_TOKEN: 'tok' });
  });

  it('отказ виден: пометка для экрана, запись в журнале, одно сообщение в сутки на модуль', async () => {
    seed();
    const run = () => runAutoUpdates({ ...deps(), client: async () => k.api as never });
    await run();
    await run();
    const r = JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'updates.auto_refusal.test-upd'").get() as { value: string }).value);
    expect(r).toMatchObject({ code: 'role_secrets_missing', tag: '1.1.0', image: 'example/web' });
    expect(r.message).toContain('ADMIN_PASSWORD');
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE 'Автообновление test-upd%'").get()).toMatchObject({ n: 2 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM notify_queue WHERE kind = 'update.refused'").get()).toMatchObject({ n: 1 });
    // через сутки сообщение повторяется
    db.prepare("UPDATE settings SET value = ? WHERE key = 'updates.auto_refusal_notified.test-upd'").run(new Date(Date.now() - 25 * 3_600_000).toISOString());
    await run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM notify_queue WHERE kind = 'update.refused'").get()).toMatchObject({ n: 2 });
  });

  it('тот же digest под другим тегом: процедура не запускается, отказа нет', async () => {
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'web', 'example/web', 'stable', ?, '1.1.0', ?, 1, 'x')").run(D1, D1);
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(db.prepare("SELECT COUNT(*) AS n FROM procedures").get()).toMatchObject({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE 'Автообновление%'").get()).toMatchObject({ n: 0 });
    expect(db.prepare('SELECT auto_tried_tag AS t FROM versions').get()).toMatchObject({ t: null });
  });
});

describe('файлы ролей без мониторинга и ротация токена', () => {
  it('точек мониторинга нет, файла нет: план предлагает шаг записи (Variable есть)', async () => {
    for (const n of ['ADMIN_PASSWORD', 'API_TOKEN']) await k.api.createVariable({ name: `TEST_UPD_${n}`, value: `v-${n}` });
    const args = { db, client: k.api as never, registry, topology: topo(), secretsDir: dir };
    expect(await collectRoleSecrets(args)).toEqual(['main.test-upd.web.json']);
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir });
    expect(await collectRoleSecrets(args)).toEqual([]);
  });

  it('токен, выпущенный в фоне: значение в файле, Variable не тронута; администратор переносит файл в Variable и снимает пометку', async () => {
    for (const n of ['ADMIN_PASSWORD', 'API_TOKEN']) await k.api.createVariable({ name: `TEST_UPD_${n}`, value: `old-${n}` });
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir });
    await recordRotation(db, dir, { server: 'main', module: 'test-upd', role: 'web', key: 'API_TOKEN' }, 'NEW-TOKEN');
    expect(await readRoleSecrets(dir, 'main', 'test-upd', 'web')).toEqual({ ADMIN_PASSWORD: 'old-ADMIN_PASSWORD', API_TOKEN: 'NEW-TOKEN' });
    expect((await k.api.getVariable('TEST_UPD_API_TOKEN')).value).toBe('old-API_TOKEN');
    // набор ключей прежний, но пометка делает файл устаревшим
    const args = { db, client: k.api as never, registry, topology: topo(), secretsDir: dir };
    expect(await collectRoleSecrets(args)).toEqual(['main.test-upd.web.json']);
    const save = async (name: string, value: string) => void (await k.api.updateVariableValue({ name, value }));
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir, rotated: readRotated(db), save });
    clearRotated(db);
    expect((await k.api.getVariable('TEST_UPD_API_TOKEN')).value).toBe('NEW-TOKEN');
    expect(await readRoleSecrets(dir, 'main', 'test-upd', 'web')).toMatchObject({ API_TOKEN: 'NEW-TOKEN' });
    expect(await collectRoleSecrets(args)).toEqual([]);
    expect(await staleRoleSecrets({ registry, topology: topo(), secretsDir: dir, variables: ['TEST_UPD_API_TOKEN', 'TEST_UPD_ADMIN_PASSWORD'] })).toEqual([]);
  });
});

describe('перенос токена, выпущенного фоном, до хуков администратора', () => {
  it('хук в сеансе администратора видит токен из файла, а не отозванный из Variable; пометка снимается только у перенесённых', async () => {
    for (const n of ['ADMIN_PASSWORD', 'API_TOKEN']) await k.api.createVariable({ name: `TEST_UPD_${n}`, value: `old-${n}` });
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir });
    await recordRotation(db, dir, { server: 'main', module: 'test-upd', role: 'web', key: 'API_TOKEN' }, 'NEW1');
    registry.get('test-upd')!.hooks = { upgrade_pre: 'hooks/probe.ts' };
    const step = { id: 'web:hook', server: 'main', stack: 'web', kind: 'hook' as const, summary: 'h', restarts: [], dangerous: false, data: { hook: 'upgrade_pre', module: 'test-upd', role: 'web' } };
    const plan = { steps: [step], hash: '' };
    const procedure = startProcedure(db, 'apply', 'a');
    const status = await runApply({ db, client: k.api as never, registry, topology: topo(), applied: topo(), plan, replan: async () => plan, author: 'a', procedure, emit: () => {}, poll: { intervalMs: 1 }, secretsDir: dir });
    expect(status).toBe('succeeded');
    expect(JSON.parse(readFileSync(hookOut, 'utf8'))).toMatchObject({ API_TOKEN: 'NEW1' });
    expect((await k.api.getVariable('TEST_UPD_API_TOKEN')).value).toBe('NEW1');
    expect(await readRoleSecrets(dir, 'main', 'test-upd', 'web')).toMatchObject({ API_TOKEN: 'NEW1' });
    expect(readRotated(db)).toEqual([]);
  });

  it('clearRotated со списком не трогает пометку, появившуюся позже', async () => {
    const a = { server: 'main', module: 'test-upd', role: 'web', key: 'API_TOKEN' };
    await recordRotation(db, dir, a, 't1');
    const seen = readRotated(db);
    await recordRotation(db, dir, { ...a, key: 'ADMIN_PASSWORD' }, 'p2');
    clearRotated(db, seen);
    expect(readRotated(db)).toEqual([{ ...a, key: 'ADMIN_PASSWORD' }]);
  });
});

describe('пометка rotated для ключа вне declared и для роли без файла', () => {
  const save = async (name: string, value: string) => void (await k.api.updateVariableValue({ name, value }));
  it('ключ вне declared переносится в Variable и снимается; в файле роли остаются только объявленные', async () => {
    for (const n of ['ADMIN_PASSWORD', 'API_TOKEN', 'OTHER']) await k.api.createVariable({ name: `TEST_UPD_${n}`, value: `old-${n}` });
    await recordRotation(db, dir, { server: 'main', module: 'test-upd', role: 'web', key: 'OTHER' }, 'NEW-OTHER');
    expect(await readRoleSecrets(dir, 'main', 'test-upd', 'web')).toMatchObject({ OTHER: 'NEW-OTHER' });
    const synced: ReturnType<typeof readRotated> = [];
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir, rotated: readRotated(db), save, onSynced: (r) => synced.push(r) });
    clearRotated(db, synced);
    expect((await k.api.getVariable('TEST_UPD_OTHER')).value).toBe('NEW-OTHER');
    expect(Object.keys((await readRoleSecrets(dir, 'main', 'test-upd', 'web'))!).sort()).toEqual(['ADMIN_PASSWORD', 'API_TOKEN']);
    expect(readRotated(db)).toEqual([]);
  });
  it('роль без файла в топологии: значение переносится, файл удаляется, повторный план пуст', async () => {
    const r = { server: 'main', module: 'test-upd', role: 'core', key: 'API_TOKEN' };
    await recordRotation(db, dir, r, 'NEW-CORE');
    const args = { db, client: k.api as never, registry, topology: topo(), secretsDir: dir };
    expect(await collectRoleSecrets(args)).toContain('main.test-upd.core.json');
    const synced: typeof r[] = [];
    await syncRoleSecrets({ client: k.api as never, registry, topology: topo(), secretsDir: dir, rotated: readRotated(db), save, onSynced: (x) => synced.push(x) });
    clearRotated(db, synced);
    expect((await k.api.getVariable('TEST_UPD_API_TOKEN')).value).toBe('NEW-CORE');
    expect(existsSync(join(rolesDir(), 'main.test-upd.core.json'))).toBe(false);
    expect(readRotated(db)).toEqual([]);
  });
});

describe('loadRoleSecrets: ключи с пометкой rotated берутся из файла роли', () => {
  it('перекрывают Variable; без пометки значение из Variable', async () => {
    await k.api.createVariable({ name: 'TEST_UPD_API_TOKEN', value: 'old' });
    await k.api.createVariable({ name: 'TEST_UPD_OTHER', value: 'o' });
    const fresh = { db, secretsDir: dir };
    expect(await loadRoleSecrets(k.api as never, registry, 'test-upd', 'web', undefined, fresh)).toMatchObject({ API_TOKEN: 'old' });
    await recordRotation(db, dir, { server: 'main', module: 'test-upd', role: 'web', key: 'API_TOKEN' }, 'fresh-token');
    expect(await loadRoleSecrets(k.api as never, registry, 'test-upd', 'web', undefined, fresh)).toMatchObject({ API_TOKEN: 'fresh-token', OTHER: 'o' });
    expect(await loadRoleSecrets(k.api as never, registry, 'test-upd', 'web')).toMatchObject({ API_TOKEN: 'old' });
  });
});
