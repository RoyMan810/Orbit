// CR-30: секреты хуков обновления в фоне берутся из файла роли; без файла автообновление отказывается до любых изменений.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { loadRoleSecrets } from '../apply/apply.ts';
import { openDb, type Db } from '../db/index.ts';
import { loadModules, ModuleLoadError, type ModuleRegistry } from '../modules/registry.ts';
import { syncRoleSecrets } from '../monitoring/role-secrets.ts';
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
});
