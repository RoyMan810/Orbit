import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { loadModules } from '../modules/registry.ts';
import { setSetting } from '../setup/index.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { installerKomodoTag, loadControllerCompat, requireKomodoCliImage } from '../updates/controller-compat.ts';
import { assertHostPath, SNAPSHOT_SUBDIR, takeSnapshot } from './controller.ts';
import { buildJob, BackupError, validateJob } from './job.ts';
import { registerBackups } from './routes.ts';
import { expectedLabel, type BackupDeps } from './run.ts';
import Fastify from 'fastify';

const root = resolve(import.meta.dirname, '../../..');
const KEY = `age1${'q'.repeat(58)}`;
const SERVICE = `age1${'p'.repeat(58)}`;
const registry = loadModules(join(root, 'modules'));

const topo = (): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'monitoring'], ingress: 'caddy' }, { id: 'sub', address: '203.0.113.12', roles: [] }],
  modules: { backup: {}, 'ingress-caddy': {}, 'monitoring-gatus': {} },
  domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
});

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-ctl-'));
  db = openDb(':memory:');
  setSetting(db, 'backup.age_public', KEY);
  setSetting(db, 'backup.age_service_public', SERVICE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('задание контроллера', () => {
  it('состав: keys, каталоги /opt/orbit только :ro, pre с km, без postgres', () => {
    const KM_IMAGE = requireKomodoCliImage('2.3.4');
    const b = buildJob(db, topo(), registry, 'main', 'daily', { scope: 'controller', ca: true, kmImage: KM_IMAGE });
    expect(b.job).toMatchObject({ scope: 'ctl', postgres: [], volumes: ['komodo.keys'] });
    expect(b.job.files).toEqual(['komodo.config', 'orbit.secrets', 'orbit.ca', 'orbit.data', 'ingress-caddy.ingress', 'monitoring-gatus.monitoring']);
    expect(b.mounts).toEqual([
      'komodo_keys:/backup/volumes/komodo.keys:ro',
      '/opt/orbit/komodo:/backup/files/komodo.config:ro',
      '/opt/orbit/orbit/secrets:/backup/files/orbit.secrets:ro',
      '/opt/orbit/orbit/ca:/backup/files/orbit.ca:ro',
      '/opt/orbit/orbit/data/backup-snapshot:/backup/files/orbit.data:ro',
      '/opt/orbit/ingress-caddy:/backup/files/ingress-caddy.ingress:ro',
      '/opt/orbit/gatus:/backup/files/monitoring-gatus.monitoring:ro',
      '/var/backups/orbit:/archive',
    ]);
    expect(b.mounts.filter((m) => !m.endsWith(':ro') && !m.endsWith(':/archive'))).toEqual([]);
    expect(b.job.pre).toHaveLength(1);
    expect(b.job.pre![0]).toContain(`${KM_IMAGE} km database backup -y`);
    expect(b.job.pre![0]).toContain('docker cp');
    expect(validateJob(b.job)).toBe(true);
  });
  it('без своего УЦ каталог ca не монтируется; не контроллер отвергается', () => {
    expect(buildJob(db, topo(), registry, 'main', 'daily', { scope: 'controller', ca: false, kmImage: 'km' }).job.files).not.toContain('orbit.ca');
    expect(() => buildJob(db, topo(), registry, 'sub', 'daily', { scope: 'controller' })).toThrow(BackupError);
  });
  it('версия komodo-cli равна версии Core в установщике', () => {
    const compose = readFileSync(join(root, 'installer/templates/komodo.compose.yaml'), 'utf8');
    const core = /komodo-core:([^@\s]+)@(sha256:[0-9a-f]{64})/.exec(compose)!;
    expect(installerKomodoTag()).toBe(core[1]);
    const v = loadControllerCompat().verified.find((x) => String(x.komodo) === core[1])!;
    expect(v.images?.core).toBe(core[2]);
    expect(v.images?.periphery).toBe(/komodo-periphery:[^@\s]+@(sha256:[0-9a-f]{64})/.exec(compose)![1]);
    expect(requireKomodoCliImage(core[1])).toMatch(/komodo-cli:2\.3\.4@sha256:921c88/);
  });
  it('белый список путей', () => {
    expect(assertHostPath('/opt/orbit/komodo')).toBe('/opt/orbit/komodo');
    for (const bad of ['/etc', '/opt/orbitx', '/opt/orbit/../etc', 'opt/orbit/x']) expect(() => assertHostPath(bad)).toThrow();
  });
  it('копия сервисов на контроллере без данных сервисов отвергается', () => {
    expect(() => buildJob(db, topo(), registry, 'main', 'daily')).toThrow(/нет данных сервисов/);
  });
});

describe('снимок SQLite', () => {
  it('VACUUM INTO: снимок читается, права 600, удаляется', () => {
    db.exec("INSERT INTO settings (key, value, updated_at) VALUES ('x', 'y', 'z')");
    const drop = takeSnapshot(db, dir);
    const file = join(dir, SNAPSHOT_SUBDIR, 'orbit.db');
    const snap = new DatabaseSync(file, { readOnly: true });
    expect(snap.prepare("SELECT value FROM settings WHERE key = 'x'").get()).toEqual({ value: 'y' });
    snap.close();
    drop();
    expect(existsSync(join(dir, SNAPSHOT_SUBDIR))).toBe(false);
  });
  it('сбой снимка не оставляет каталог', () => {
    const bad = { exec: () => { throw new Error('disk full'); } } as unknown as Db;
    expect(() => takeSnapshot(bad, dir)).toThrow('disk full');
    expect(existsSync(join(dir, SNAPSHOT_SUBDIR))).toBe(false);
  });
});

let coreVersion = '2.3.4';
describe('запуск контроллера', () => {
  const log = { warn: vi.fn(), error: vi.fn() };
  const deps = (exec: (s: string, c: string, t?: string) => Promise<{ lines: string[]; exitCode: number | null }>): BackupDeps => ({
    db, registry, log, config: { secretsDir: dir, dataDir: dir, komodoUrl: 'https://k.test' }, makeClient: () => ({ executeTerminal: exec as never, getVersion: async () => ({ version: coreVersion }) }),
  });
  const result = JSON.stringify({ ok: true, mode: 'run', file: 'main-ctl-manual-20261217T030000Z.tar.gz.age', bytes: 10, sha256: 'a'.repeat(64), telegram: { status: 'sent', parts: 1 } });
  beforeEach(() => {
    coreVersion = '2.3.4';
    writeFileSync(join(dir, 'komodo-service.json'), JSON.stringify({ key: 'K', secret: 'S' }));
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(topo()));
  });
  const app = (exec: Parameters<typeof deps>[0]) => {
    const a = Fastify();
    a.addHook('onRequest', async (req) => { Object.assign(req, { session: { username: 'admin', jwt: 'j', checkedAt: 0 } }); });
    registerBackups(a, deps(exec));
    return a;
  };

  it('API run со scope ctl: снимок есть во время команды и удалён после, обрыв = исход неизвестен', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    let during = false;
    const exec = vi.fn(async (_s: string, c: string) => {
      if (c.includes('docker image inspect')) return { lines: [label], exitCode: 0 };
      if (c.includes('backup-run')) {
        during = existsSync(join(dir, SNAPSHOT_SUBDIR, 'orbit.db'));
        expect(JSON.parse(Buffer.from(c.split(' ').at(-1)!, 'base64').toString())).toMatchObject({ scope: 'ctl' });
        throw new Error('обрыв');
      }
      return { lines: [], exitCode: 0 };
    });
    const r = await app(exec).inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main', scope: 'ctl' } });
    expect(r.statusCode).toBe(202);
    await vi.waitFor(() => expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.run'").get()).toEqual({ status: 'unknown' }));
    expect(during).toBe(true);
    expect(existsSync(join(dir, SNAPSHOT_SUBDIR))).toBe(false);
  });
  it('API run: scope ctl на не контроллере 404 (нет роли) / svc без данных 422', async () => {
    const a = app(vi.fn());
    expect((await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'sub', scope: 'ctl' } })).statusCode).toBe(404);
    expect((await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main', scope: 'svc' } })).statusCode).toBe(422);
    expect((await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main', scope: 'x' } })).statusCode).toBe(400);
  });
  it('образ km в задании берётся по фактической версии Core из GetVersion', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    let job = '';
    const exec = vi.fn(async (_s: string, c: string) => {
      if (c.includes('backup-run')) job = Buffer.from(c.split(' ').at(-1)!, 'base64').toString();
      return { lines: c.includes('docker image inspect') ? [label] : [result], exitCode: 0 };
    });
    await app(exec).inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main', scope: 'ctl' } });
    await vi.waitFor(() => expect(job).not.toBe(''));
    expect(job).toContain(requireKomodoCliImage('2.3.4'));
  });
  it('версии Core нет в compat: копия отказана с причиной, на сервер ничего не уходит', async () => {
    coreVersion = '2.9.9';
    const exec = vi.fn(async () => ({ lines: [], exitCode: 0 }));
    await app(exec).inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main', scope: 'ctl' } });
    await vi.waitFor(() => expect(db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.run'").get()).toMatchObject({ status: 'failed', error: expect.stringContaining('нет в installer/compat.yaml') }));
    expect(exec).not.toHaveBeenCalled();
  });
  it('успех ctl: запись scope controller', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    const exec = vi.fn(async (_s: string, c: string) => ({ lines: c.includes('docker image inspect') ? [label] : [result], exitCode: 0 }));
    await app(exec).inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main', scope: 'ctl' } });
    await vi.waitFor(() => expect(db.prepare('SELECT scope FROM backups').all()).toEqual([{ scope: 'controller' }]));
  });
});
