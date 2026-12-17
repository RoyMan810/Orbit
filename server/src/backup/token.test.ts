import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { loadModules, type ModuleRegistry } from '../modules/registry.ts';
import { writeToken } from '../notifier/token.ts';
import { buildPlan } from '../plan/plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { applyBackupToken, collectBackupToken } from './token.ts';

const VAR = 'TEST_BACKUP_TELEGRAM_BOT_TOKEN';
const TOKEN = '123456:SECRET-VALUE';
let dir: string;
let db: Db;
let registry: ModuleRegistry;
const topo = (): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['bpanel'] }],
  modules: { 'test-bpanel': {}, 'test-backup': {} },
});
const client = (value: string | null) => ({
  getVariable: vi.fn(async () => {
    if (value === null) throw new KomodoError('/read', 500, 'no variable found');
    return { name: VAR, value, is_secret: true };
  }),
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-bt-'));
  db = openDb(':memory:');
  registry = loadModules(resolve(import.meta.dirname, '../../test/fixtures/backup-modules'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('токен бота для backup', () => {
  it('Variable нет: шаг создания, значения нет ни в шаге, ни в плане; стек backup в передеплой', async () => {
    await writeToken(dir, TOKEN);
    const info = (await collectBackupToken({ db, client: client(null), registry, topology: topo(), secretsDir: dir }))!;
    expect(info.step).toMatchObject({ kind: 'backup.token', id: 'backup:backup.token' });
    expect(info.redeploy).toEqual(['main-backup']);
    const plan = buildPlan({ topology: topo(), applied: null, registry, komodo: { stacks: {}, variables: [] }, backupToken: info });
    expect(plan.steps[0].kind).toBe('backup.token');
    expect(JSON.stringify(plan)).not.toContain('SECRET-VALUE');
    expect(plan.steps[0].summary).toContain(VAR);
  });

  it('значение в Variable совпало: шага нет, передеплоя нет', async () => {
    await writeToken(dir, TOKEN);
    const info = await collectBackupToken({ db, client: client(TOKEN), registry, topology: topo(), secretsDir: dir });
    expect(info).toEqual({ step: null, warnings: [], redeploy: [] });
  });

  it('значение сменилось: шаг обновления', async () => {
    await writeToken(dir, TOKEN);
    const info = (await collectBackupToken({ db, client: client('old'), registry, topology: topo(), secretsDir: dir }))!;
    expect(info.step?.summary).toContain('обновить');
    expect(info.step?.diff).not.toContain('old');
  });

  it('токена Orbit нет: предупреждение, Variable не создаётся', async () => {
    const c = client(null);
    const info = (await collectBackupToken({ db, client: c, registry, topology: topo(), secretsDir: dir }))!;
    expect(info.step).toBeNull();
    expect(info.warnings[0]).toMatch(/Токен бота Telegram не задан/);
    expect(c.getVariable).not.toHaveBeenCalled();
  });

  it('роли backup нет: null', async () => {
    const t = topo();
    delete t.modules['test-backup'];
    expect(await collectBackupToken({ db, client: client(null), registry, topology: t, secretsDir: dir })).toBeNull();
  });

  it('прочие ошибки Komodo не значат «Variable нет»', async () => {
    await writeToken(dir, TOKEN);
    const c = { getVariable: vi.fn(async () => { throw new KomodoError('/read', 500, 'boom'); }) };
    await expect(collectBackupToken({ db, client: c, registry, topology: topo(), secretsDir: dir })).rejects.toThrow(/boom/);
  });

  it('применение: значение из файла в Variable, передеплой записан заранее, значение возвращается для маскирования', async () => {
    await writeToken(dir, TOKEN);
    const info = (await collectBackupToken({ db, client: client(null), registry, topology: topo(), secretsDir: dir }))!;
    const save = vi.fn(async () => undefined);
    const hidden = await applyBackupToken(info.step!, { db, client: client(null), secretsDir: dir, save });
    expect(save).toHaveBeenCalledWith(VAR, TOKEN);
    expect(hidden).toEqual([TOKEN]);
    expect(db.prepare('SELECT stack FROM pending_redeploy').all()).toEqual([{ stack: 'main-backup' }]);
    // деплой не дошёл: передеплой остаётся в плане, даже когда значения уже совпали
    const again = (await collectBackupToken({ db, client: client(TOKEN), registry, topology: topo(), secretsDir: dir }))!;
    expect(again.step).toBeNull();
    expect(again.redeploy).toEqual(['main-backup']);
  });
});
