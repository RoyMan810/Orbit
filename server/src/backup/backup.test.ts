import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createAndConfirm } from '../../test/backup-key.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { loadModules, type ModuleRegistry } from '../modules/registry.ts';
import { autoRoles, effectiveRoles } from '../render/context.ts';
import { renderRole } from '../render/render.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { validateTopology } from '../topology/validate.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { formatMessage } from '../notifier/texts.ts';
import { Decrypter, Encrypter } from 'age-encryption';
import { hasKey, readPrivateKey } from './key.ts';
import { failedTopics } from '../notifier/topics.ts';
import { twoServers, singleServer } from '../../test/topology-fixtures.ts';
import { DEFAULT_SCHEDULE, nextRun, parseCron } from './cron.ts';
import { backupCommand, buildJob, keepFor, labelCommand, levelFor, validateJob, BackupError } from './job.ts';
import { parseOutcome } from './result.ts';
import { registerBackups } from './routes.ts';
import { expectedLabel, reconcileCopies, reconcileInterrupted, startBackup, type BackupDeps, type TerminalClient } from './run.ts';
import { tryLock } from './run.ts';
import { runScheduledBackups, startBackupScheduler } from './scheduler.ts';

const fixtures = resolve(import.meta.dirname, '../../test/fixtures');
const KEY = `age1${'q'.repeat(58)}`;
const SERVICE = `age1${'p'.repeat(58)}`;
const ok = (lines: string[], exitCode: number | null = 0) => ({ lines, exitCode });
const result = (o: object = {}) => JSON.stringify({ ok: true, mode: 'run', file: 'main-svc-manual-20261217T030000Z.tar.gz.age', bytes: 1234, sha256: 'a'.repeat(64), seconds: 5, telegram: { status: 'sent', parts: 1 }, ...o });

let dir: string;
let db: Db;
let registry: ModuleRegistry;

/** Топология: панель с данными (модуль включён) и модуль backup; main = контроллер + панель, sub = только панель. */
function topo(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'bpanel'] },
      { id: 'sub', address: '203.0.113.12', roles: ['bpanel'] },
      { id: 'bare', address: '203.0.113.13', roles: [] },
    ],
    modules: { 'test-bpanel': {}, 'test-backup': {} },
    domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
  };
}
const setApplied = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-bk-'));
  writeFileSync(join(dir, 'komodo-service.json'), JSON.stringify({ key: 'K', secret: 'S' }));
  db = openDb(':memory:');
  registry = loadModules(join(fixtures, 'backup-modules'));
  setSetting(db, 'backup.age_public', KEY);
  setSetting(db, 'backup.age_service_public', SERVICE);
  setSetting(db, 'telegram.chat_id', '-1001');
  setSetting(db, 'telegram.topic_id', '7');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('размещение has-backup', () => {
  it('сервер с данными и контроллер получают роль, пустой сервер нет', () => {
    const t = topo();
    expect(autoRoles(t, registry, 'main')).toEqual(['backup']);
    expect(effectiveRoles(t, registry, t.servers[1])).toEqual(['bpanel', 'backup']);
    expect(autoRoles(t, registry, 'bare')).toEqual([]);
  });
  it('модуль backup не включён: роли нет', () => {
    const t = topo();
    delete t.modules['test-backup'];
    expect(autoRoles(t, registry, 'main')).toEqual([]);
  });
  it('всё на одном: роль на единственном сервере, стек рендерится', () => {
    const one = singleServer();
    const t = { ...one, servers: [{ ...one.servers[0], roles: [...one.servers[0].roles, 'bpanel'] }], modules: { 'test-bpanel': {}, 'test-backup': {} } };
    expect(autoRoles(t, registry, 'main')).toEqual(['backup']);
    expect(renderRole(t, registry, 'main', 'backup')?.files[0].contents).toContain('orbit-backup:');
  });
  it('контроллер получает роль всегда (бэкап ctl), сервер без данных нет', () => {
    const t = { ...twoServers(), modules: { 'test-backup': {} } };
    expect(autoRoles(t, registry, 'main')).toEqual(['backup']);
    expect(autoRoles(t, registry, 'sub')).toEqual([]);
  });
  it('вручную роль назначить нельзя (R1)', () => {
    const t = topo();
    t.servers[2].roles = ['backup'];
    expect(validateTopology(t, registry).some((i) => i.rule === 'R1' && i.path === 'servers[2].roles[0]')).toBe(true);
  });
});

describe('сборка задания', () => {
  it('тома, файлы, postgres с verify_image из images.lock, keep, telegram', () => {
    const t = topo();
    t.backups = { retention: { daily: 5 }, local_dir: '/srv/bk' };
    const b = buildJob(db, t, registry, 'main', 'daily');
    expect(b.job).toMatchObject({
      server: 'main', scope: 'svc', level: 'daily', keep: 5, age_recipients: [KEY, SERVICE], volumes: ['test-bpanel.bpanel.bpanel_data'],
      files: ['test-bpanel.bpanel.data_conf.json'], compare_files: ['test-bpanel.bpanel.env'],
      telegram: { enabled: true, chat_id: '-1001', thread_id: 7 },
    });
    setSetting(db, 'telegram.topic_backups', '12');
    expect(buildJob(db, t, registry, 'main', 'daily').job.telegram.thread_id).toBe(12);
    expect(b.job.postgres[0]).toEqual({ name: 'test-bpanel.bpanel.db', container: 'bpanel-db', database: 'app', user: 'app', verify_image: `postgres:18.4@sha256:${'2'.repeat(64)}`, verify_tables: ['users'], migrations_table: '_prisma_migrations' });
    expect(b.mounts).toEqual([
      'bpanel_data:/backup/volumes/test-bpanel.bpanel.bpanel_data:ro',
      '/opt/test-bpanel/data/conf.json:/backup/files/test-bpanel.bpanel.data_conf.json:ro',
      '/opt/test-bpanel/.env:/backup/files/test-bpanel.bpanel.env:ro',
      '/srv/bk:/archive',
    ]);
    expect(validateJob(b.job)).toBe(true);
  });
  it('нет ключа: понятная причина', () => {
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
    expect(() => buildJob(db, topo(), registry, 'main', 'daily')).toThrow(/нет ключа бэкапов/);
  });
  it('копия сервисов открывается главным и служебным ключом, копия контроллера только главным', async () => {
    const main = (await createAndConfirm(db, dir)).privateKey;
    const service = (await readPrivateKey(dir))!;
    const opens = async (recipients: string[], identity: string) => {
      const e = new Encrypter();
      for (const r of recipients) e.addRecipient(r);
      const d = new Decrypter();
      d.addIdentity(identity);
      return d.decrypt(await e.encrypt('x'), 'text').then((v) => v === 'x', () => false);
    };
    const svc = buildJob(db, topo(), registry, 'main', 'daily').job.age_recipients!;
    const ctl = buildJob(db, topo(), registry, 'main', 'daily', { scope: 'controller', kmImage: 'km' }).job.age_recipients!;
    expect(svc).toHaveLength(2);
    expect(ctl).toEqual([getSetting(db, 'backup.age_public')]);
    expect([await opens(svc, main), await opens(svc, service)]).toEqual([true, true]);
    expect([await opens(ctl, main), await opens(ctl, service)]).toEqual([true, false]);
    const job = buildJob(db, topo(), registry, 'main', 'daily').job;
    expect(validateJob({ ...job, age_recipients: ctl })).toBe(false);
    expect(validateJob({ ...job, scope: 'ctl' })).toBe(false);
  });
  it('единственный ключ прежней схемы: ключа нет, бэкап не запускается', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_service_public'").run();
    expect(hasKey(db)).toBe(false);
    expect(() => buildJob(db, topo(), registry, 'main', 'daily')).toThrow(/нет ключа бэкапов/);
  });
  it('сервер без роли backup отвергается; telegram выключен без chat_id или флага', () => {
    expect(() => buildJob(db, topo(), registry, 'bare', 'daily')).toThrow(BackupError);
    const t = topo();
    t.backups = { telegram: false };
    expect(buildJob(db, t, registry, 'main', 'daily').job.telegram).toEqual({ enabled: false });
  });
  it('scope ctl для контроллера; verify_image выбирается по роли записи images.lock, а не по первому postgres', () => {
    expect(buildJob(db, topo(), registry, 'main', 'daily', { scope: 'controller', kmImage: 'km' }).job.scope).toBe('ctl');
    expect(buildJob(db, topo(), registry, 'main', 'daily').job.postgres[0].verify_image).toBe(`postgres:18.4@sha256:${'2'.repeat(64)}`);
  });
  it('точка расширения pre попадает в задание', () => {
    expect(buildJob(db, topo(), registry, 'main', 'daily', { pre: ['echo x'] }).job.pre).toEqual(['echo x']);
  });
  it('уровни: keep и дата', () => {
    const t = topo();
    expect([keepFor(t, 'daily'), keepFor(t, 'weekly'), keepFor(t, 'monthly'), keepFor(t, 'pre_update'), keepFor(t, 'manual'), keepFor(t, 'pre_restore')]).toEqual([7, 4, 3, 3, 3, 3]);
    expect(levelFor(new Date(2026, 11, 1))).toBe('monthly'); // 1 декабря 2026, вторник
    expect(levelFor(new Date(2026, 11, 14))).toBe('weekly'); // понедельник
    expect(levelFor(new Date(2026, 11, 15))).toBe('daily');
  });
  it('команда: без пайпа, с экранированием, base64 задания и меткой образа', () => {
    const b = buildJob(db, topo(), registry, 'main', 'manual');
    const cmd = backupCommand(b);
    expect(cmd.startsWith("cd '/opt/orbit/backup' && docker compose -p 'orbit-backup' --env-file .env run --rm -T ")).toBe(true);
    expect(cmd).not.toContain('|');
    expect(cmd).toContain("-v '/var/backups/orbit:/archive' --entrypoint /usr/local/bin/orbit-backup backup-run run ");
    const payload = cmd.split(' ').at(-1)!;
    expect(JSON.parse(Buffer.from(payload, 'base64').toString())).toEqual(b.job);
    // метка образа из compose (backup-run под профилем run), а не работающего контейнера
    expect(labelCommand(b)).toContain("--profile run config --images backup-run) && docker image inspect -f");
  });
});

describe('cron', () => {
  it('поля, шаги, списки и день недели', () => {
    const m = parseCron('*/15 3,5 * * 1-5');
    expect(m(new Date(2026, 11, 14, 3, 30))).toBe(true); // понедельник
    expect(m(new Date(2026, 11, 14, 4, 30))).toBe(false);
    expect(m(new Date(2026, 11, 13, 3, 30))).toBe(false); // воскресенье
    expect(parseCron('0 0 * * 7')(new Date(2026, 11, 13, 0, 0))).toBe(true);
  });
  it('день месяца и день недели вместе: любое из двух', () => {
    const m = parseCron('0 0 1 * 1');
    expect(m(new Date(2026, 11, 1, 0, 0))).toBe(true);
    expect(m(new Date(2026, 11, 7, 0, 0))).toBe(true);
    expect(m(new Date(2026, 11, 8, 0, 0))).toBe(false);
  });
  it('неверное выражение', () => {
    for (const bad of ['', '* * * *', '61 * * * *', '*/0 * * * *', 'a * * * *']) expect(() => parseCron(bad)).toThrow();
  });
  it('следующий запуск по умолчанию в 03:00', () => {
    const n = nextRun(DEFAULT_SCHEDULE, new Date(2026, 11, 17, 3, 0))!;
    expect([n.getDate(), n.getHours(), n.getMinutes()]).toEqual([18, 3, 0]);
  });
});

describe('разбор итога', () => {
  it('успех и telegram failed', () => {
    const o = parseOutcome(ok(['\x1b[32mlog', `\x1b[0m${result()}`]));
    expect(o.state).toBe('ok');
    const t = parseOutcome(ok([result({ telegram: { status: 'failed', error: 'x' } })]));
    expect(t.state === 'ok' && t.result.telegram?.status).toBe('failed');
  });
  it('ok:false: failed с ошибкой', () => {
    expect(parseOutcome(ok([result({ ok: false, error: 'нет места' })], 1))).toMatchObject({ state: 'failed', result: { error: 'нет места' } });
  });
  it('нет JSON или нет маркера кода: неизвестен', () => {
    expect(parseOutcome(ok(['просто текст']))).toMatchObject({ state: 'unknown' });
    expect(parseOutcome(ok([result()], null))).toMatchObject({ state: 'unknown' });
    expect(parseOutcome(ok(['{"x":1}']))).toMatchObject({ state: 'unknown' });
    expect(parseOutcome(ok([result()], 3))).toMatchObject({ state: 'unknown' });
  });
});

describe('метка образа', () => {
  it('ожидаемая метка берётся из рендера роли backup', () => {
    expect(expectedLabel(topo(), registry, 'main')).toBe('0123456789ab');
    expect(expectedLabel(topo(), registry, 'bare')).toBeUndefined();
  });
});

describe('выполнение и планировщик', () => {
  const log = { warn: vi.fn(), error: vi.fn() };
  const deps = (exec: TerminalClient['executeTerminal']): BackupDeps => ({
    db, registry, log, config: { secretsDir: dir, dataDir: dir, komodoUrl: 'https://k.test' }, makeClient: () => ({ executeTerminal: exec, getVersion: async () => ({ version: '2.3.4' }) }), now: () => new Date('2026-12-17T03:00:00Z'),
  });
  const queued = () => (db.prepare('SELECT kind FROM notify_queue ORDER BY id').all() as { kind: string }[]).map((r) => r.kind);
  const procs = () => db.prepare("SELECT status, error FROM procedures WHERE kind = 'backup.run' ORDER BY id").all() as { status: string; error: string | null }[];

  /** Терминал: метка, затем итог; сервер "down" недоступен. */
  const terminal = (label: string, out = ok([result()])) => vi.fn(async (server: string, command: string) => {
    if (server === 'sub') throw new Error('agent offline');
    return command.includes('docker image inspect') ? ok([label]) : out;
  });

  beforeEach(() => {
    setApplied(topo());
    log.warn.mockReset();
    log.error.mockReset();
  });

  it('расписание: недоступный сервер пропущен, остальные идут; копия записана, терминал свой', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    const exec = terminal(label);
    await runScheduledBackups(deps(exec), new Date(2026, 11, 17, 3, 0));
    // main = контроллер и панель: сначала копия сервисов, потом контроллера
    expect(db.prepare('SELECT server, level, scope, telegram_status FROM backups ORDER BY id').all()).toEqual([
      { server: 'main', level: 'daily', scope: 'service', telegram_status: 'sent' },
      { server: 'main', level: 'daily', scope: 'controller', telegram_status: 'sent' },
    ]);
    expect(procs().map((p) => p.status).sort()).toEqual(['failed', 'succeeded', 'succeeded']);
    expect(existsSync(join(dir, 'backup-snapshot'))).toBe(false);
    expect(procs().find((p) => p.status === 'failed')!.error).toMatch(/^Сервер недоступен/);
    expect(db.prepare("SELECT payload FROM notify_queue WHERE kind = 'backup.failed'").get()).toMatchObject({ payload: expect.stringContaining('server_unreachable') });
    expect(exec.mock.calls.every((c) => (c as unknown[])[2] === 'orbit-backup')).toBe(true); // сверка и удаление идут в orbit-backup-check
    expect(queued()).toEqual(['backup.failed']); // успех без notify_success молчит
  });

  it.each([
    ['образа из compose нет на сервере', { lines: ['Error response from daemon: No such image'], exitCode: 1 }, /образ бэкапа не скачан/],
    ['метка другая', ok(['b'.repeat(64)]), /не совпадает с модулем/],
  ])('%s: отказ до запуска', async (_name, answer, error) => {
    const exec = vi.fn(async () => answer);
    await startBackup(deps(exec), 'main', 'manual', 'a').done;
    expect(exec).toHaveBeenCalledTimes(1);
    expect(procs()).toEqual([{ status: 'failed', error: expect.stringMatching(error) }]);
    expect(db.prepare("SELECT payload FROM notify_queue WHERE kind = 'backup.failed'").get()).toMatchObject({ payload: expect.stringContaining('orbit_refused') });
  });

  it('планировщик перечитывает расписание из применённой топологии без перезапуска', async () => {
    const exec = terminal(expectedLabel(topo(), registry, 'main')!.padEnd(64, '0'));
    const at = new Date(2026, 11, 17, 4, 0);
    const s = startBackupScheduler({ ...deps(exec), now: () => at, tickMs: 5 });
    try {
      await new Promise((r) => setTimeout(r, 60));
      expect(exec).not.toHaveBeenCalled(); // умолчание 0 3 * * *: в 04:00 не срабатывает
      setApplied({ ...topo(), backups: { schedule: '0 4 * * *' } });
      await vi.waitFor(() => expect(exec).toHaveBeenCalled());
    } finally {
      s.stop();
    }
  });

  it('сервер занят перевыпуском секрета: пропущенная копия записана отказом', async () => {
    const unlock = tryLock('main', 'идёт перевыпуск секрета')!;
    try {
      await runScheduledBackups(deps(terminal('x')), new Date(2026, 11, 17, 3, 0));
    } finally {
      unlock();
    }
    expect(procs().some((p) => p.status === 'failed' && /перевыпуск секрета/.test(p.error ?? ''))).toBe(true);
    expect(queued()).toContain('backup.failed');
  });

  it('метка не совпала: запуск отменён с причиной, бэкап не стартовал', async () => {
    const exec = terminal('f'.repeat(64));
    await runScheduledBackups(deps(exec), new Date(2026, 11, 17, 3, 0));
    expect(exec.mock.calls.some((c) => !(c[1] as string).includes('docker image inspect') && (c[0] === 'main'))).toBe(false);
    expect(procs().some((p) => /не совпадает/.test(p.error ?? ''))).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS n FROM backups').get()).toEqual({ n: 0 });
  });

  it('успех уведомляется при backup.notify_success, сбой Telegram даёт предупреждение', async () => {
    setSetting(db, 'backup.notify_success', '1');
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    await runScheduledBackups(deps(terminal(label)), new Date(2026, 11, 17, 3, 0));
    expect(queued()).toContain('backup.ok');
    const t = topo();
    t.servers = t.servers.filter((s) => s.id === 'main');
    t.servers[0].roles = ['bpanel']; // не контроллер: одна копия сервисов
    setApplied(t);
    db.exec('DELETE FROM notify_queue');
    await runScheduledBackups(deps(terminal(label, ok([result({ telegram: { status: 'failed', error: 'x' } })]))), new Date(2026, 11, 17, 3, 0));
    expect(queued()).toEqual(['backup.no_external']);
    expect(formatMessage('backup.no_external', { server: 'main', level: 'daily' })).toContain('Нет внешней копии');
    // тема отклонена: копия отправлена в чат, экран Настройки предупредит; удачная отправка в тему снимает отметку
    await runScheduledBackups(deps(terminal(label, ok([result({ telegram: { status: 'sent', parts: 1, topic_failed: true } })]))), new Date(2026, 11, 18, 3, 0));
    expect(failedTopics(db)).toEqual([7]);
    await runScheduledBackups(deps(terminal(label)), new Date(2026, 11, 19, 3, 0));
    expect(failedTopics(db)).toEqual([]);
  });

  it('без ключа: отказ в журнале и уведомление', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
    const exec = terminal('x');
    await runScheduledBackups(deps(exec), new Date(2026, 11, 17, 3, 0));
    expect(exec).not.toHaveBeenCalled();
    expect(procs().every((p) => /нет ключа бэкапов/.test(p.error ?? ''))).toBe(true);
    expect(queued()).toContain('backup.failed');
  });

  it('нет маркера кода: исход unknown, копия не записана', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    const t = topo();
    t.servers = t.servers.filter((s) => s.id === 'main');
    t.servers[0].roles = ['bpanel']; // не контроллер: одна копия сервисов
    setApplied(t);
    await runScheduledBackups(deps(terminal(label, ok([result()], null))), new Date(2026, 11, 17, 3, 0));
    expect(procs().map((p) => p.status)).toEqual(['unknown']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM backups').get()).toEqual({ n: 0 });
  });

  it('исход неизвестен: сверка каталога дописывает недостающие копии (размер из stat), существующие не дублируются', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    const t = topo();
    t.servers = t.servers.filter((s) => s.id === 'main');
    t.servers[0].roles = ['bpanel']; // не контроллер: одна копия сервисов
    setApplied(t);
    db.prepare("INSERT INTO backups (server, scope, level, file, created_at) VALUES ('main', 'service', 'daily', 'main-svc-daily-20261216T030000Z.tar.gz.age', 'x')").run();
    const exec = vi.fn(async (_s: string, command: string) => {
      if (command.includes('docker image inspect')) return ok([label]);
      // поля: файл, размер, mtime, время сервера; последний файл ещё пишется (моложе 120 с) и не записывается
      if (command.includes('stat -c')) return ok(['main-svc-daily-20261216T030000Z.tar.gz.age 10 1000 9000', 'main-svc-manual-20261217T030000Z.tar.gz.age 4096 1000 9000', 'main-ctl-daily-20261217T030000Z.tar.gz.age 77 1000 9000', 'main-evil.tar.gz.age 5 1000 9000', 'other-svc-daily-20261217T030000Z.tar.gz.age 1 1000 9000', 'main-svc-weekly-20261217T040000Z.tar.gz.age 50 8950 9000']);
      return ok([result()], null); // маркера кода нет
    });
    await runScheduledBackups(deps(exec), new Date(2026, 11, 17, 3, 0));
    expect(procs()[0]).toMatchObject({ status: 'unknown' });
    expect(procs()[0].error).toMatch(/записано копий 2/);
    expect(db.prepare('SELECT file, scope, level, bytes, telegram_status, dir, created_at FROM backups ORDER BY id').all()).toEqual([
      { file: 'main-svc-daily-20261216T030000Z.tar.gz.age', scope: 'service', level: 'daily', bytes: null, telegram_status: null, dir: null, created_at: 'x' },
      { file: 'main-svc-manual-20261217T030000Z.tar.gz.age', scope: 'service', level: 'manual', bytes: 4096, telegram_status: null, dir: '/var/backups/orbit', created_at: '2026-12-17T03:00:00.000Z' },
      { file: 'main-ctl-daily-20261217T030000Z.tar.gz.age', scope: 'controller', level: 'daily', bytes: 77, telegram_status: null, dir: '/var/backups/orbit', created_at: '2026-12-17T03:00:00.000Z' },
    ]);
  });

  it('сверка каталога: копия, которой на сервере уже нет, помечается удалённой; другой каталог не трогается', async () => {
    const add = (file: string, d: string) => db.prepare("INSERT INTO backups (server, scope, level, file, created_at, dir) VALUES ('main', 'service', 'daily', ?, 'x', ?)").run(file, d);
    add('main-svc-daily-20261215T030000Z.tar.gz.age', '/bk');
    add('main-svc-daily-20261216T030000Z.tar.gz.age', '/bk');
    add('main-svc-daily-20261214T030000Z.tar.gz.age', '/old');
    const exec = vi.fn(async () => ok(['main-svc-daily-20261216T030000Z.tar.gz.age 10 1000 9000']));
    expect(await reconcileCopies({ db }, { executeTerminal: exec, getVersion: vi.fn() }, 'main', '/bk/')).toBe(0);
    expect(db.prepare('SELECT file FROM backups WHERE deleted_at IS NOT NULL').all()).toEqual([{ file: 'main-svc-daily-20261215T030000Z.tar.gz.age' }]);
  });

  it('сверка каталога: недоступный каталог не помечает копии удалёнными', async () => {
    db.prepare("INSERT INTO backups (server, scope, level, file, created_at, dir) VALUES ('main', 'service', 'daily', 'main-svc-daily-20261215T030000Z.tar.gz.age', 'x', '/nonexistent/orbit')").run();
    // настоящая оболочка: проверяется код выхода самой команды
    const exec = vi.fn(async (_server: string, command: string) => ok([], spawnSync('sh', ['-c', command]).status));
    const t = topo();
    t.servers[0].roles = ['bpanel']; // не контроллер: команда без перехода в пространства имён хоста
    setApplied(t);
    await expect(reconcileCopies({ db }, { executeTerminal: exec, getVersion: vi.fn() }, 'main', '/nonexistent/orbit')).rejects.toThrow(/код выхода/);
    expect(db.prepare('SELECT deleted_at FROM backups').all()).toEqual([{ deleted_at: null }]);
  });

  it('расписание чаще раза в сутки: monthly только первая копия даты, дальше daily', async () => {
    const t = topo();
    t.servers = t.servers.filter((s) => s.id === 'main');
    t.servers[0].roles = ['bpanel'];
    setApplied(t);
    const exec = terminal(expectedLabel(t, registry, 'main')!.padEnd(64, '0'));
    for (const at of [new Date(2026, 11, 1, 0, 0), new Date(2026, 11, 1, 6, 0), new Date(2027, 0, 1, 0, 0)]) await runScheduledBackups({ ...deps(exec), now: () => at }, at);
    expect(db.prepare('SELECT level FROM backups ORDER BY id').all()).toEqual([{ level: 'monthly' }, { level: 'daily' }, { level: 'monthly' }]);
  });

  it('komodo-service.json повреждён: процедура failed, промис не отклоняется', async () => {
    writeFileSync(join(dir, 'komodo-service.json'), '{oops');
    await expect(startBackup(deps(terminal('x')), 'main', 'manual', 'a').done).resolves.toBeUndefined();
    expect(procs()[0]).toMatchObject({ status: 'failed' });
  });

  it('рестарт Orbit: прерванный backup.run сверяется один раз', async () => {
    setApplied(topo());
    const id = Number(db.prepare("INSERT INTO procedures (kind, status, started_at, author, details) VALUES ('backup.run', 'unknown', 'x', 'a', ?)").run(JSON.stringify({ server: 'main', level: 'daily' })).lastInsertRowid);
    const exec = vi.fn(async () => ok(['main-svc-daily-20261217T030000Z.tar.gz.age 99 1000 9000']));
    await reconcileInterrupted(deps(exec));
    expect(db.prepare('SELECT file, bytes FROM backups').all()).toEqual([{ file: 'main-svc-daily-20261217T030000Z.tar.gz.age', bytes: 99 }]);
    expect(JSON.parse((db.prepare('SELECT details FROM procedures WHERE id = ?').get(id) as { details: string }).details)).toMatchObject({ reconciled: 1 });
    await reconcileInterrupted(deps(exec));
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('нет ключа служебного пользователя и ошибка рендера: отказ Orbit, а не «сервер недоступен»', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    const t = topo();
    t.servers = t.servers.filter((s) => s.id === 'main');
    setApplied(t);
    rmSync(join(dir, 'komodo-service.json'));
    await runScheduledBackups(deps(terminal(label)), new Date(2026, 11, 17, 3, 0));
    expect(procs()[0]).toMatchObject({ status: 'failed' });
    expect(procs()[0].error).toMatch(/^Отказ Orbit: нет ключа служебного пользователя/);
    expect(db.prepare("SELECT payload FROM notify_queue WHERE kind = 'backup.failed'").get()).toMatchObject({ payload: expect.stringContaining('orbit_refused') });
  });

  it('два бэкапа одного сервера одновременно не запускаются', async () => {
    const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
    const t = topo();
    t.servers = t.servers.filter((s) => s.id === 'main');
    setApplied(t);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exec = vi.fn(async (_s: string, command: string) => {
      if (command.includes('docker image inspect')) return ok([label]);
      await gate;
      return ok([result()]);
    });
    const d = deps(exec);
    const first = runScheduledBackups(d, new Date(2026, 11, 17, 3, 0));
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
    await runScheduledBackups(d, new Date(2026, 11, 17, 3, 0)); // второй проход пропускается
    expect(exec).toHaveBeenCalledTimes(2);
    release();
    await first;
    expect(procs()).toHaveLength(2); // svc и затем ctl первого прохода; второй проход оба раза упёрся в занятый сервер
  });

  it('сбой записи процедуры не оставляет замок сервера', async () => {
    const d = deps(terminal(expectedLabel(topo(), registry, 'main')!.padEnd(64, '0')));
    db.exec("CREATE TRIGGER full BEFORE INSERT ON procedures BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => startBackup(d, 'main', 'manual', 'a')).toThrow(/disk full/);
    db.exec('DROP TRIGGER full');
    await startBackup(d, 'main', 'manual', 'a').done;
    expect(procs()).toEqual([{ status: 'succeeded', error: null }]);
  });

  describe('API', () => {
    const app = (exec: TerminalClient['executeTerminal']) => {
      const a = Fastify();
      a.addHook('onRequest', async (req) => { Object.assign(req, { session: { username: 'admin', jwt: 'j', checkedAt: 0 } }); });
      registerBackups(a, deps(exec));
      return a;
    };
    const insert = (file: string) => Number(db.prepare("INSERT INTO backups (server, scope, level, file, created_at) VALUES ('main', 'service', 'daily', ?, 'x')").run(file).lastInsertRowid);

    it('GET: копии по серверам и время следующего запуска', async () => {
      insert('main-svc-daily-20261217T030000Z.tar.gz.age');
      const r = await app(vi.fn()).inject('/api/backups');
      const body = r.json();
      expect(body.servers.map((s: { server: string }) => s.server).sort()).toEqual(['main', 'sub']);
      expect(body.servers.find((s: { server: string }) => s.server === 'main').backups).toHaveLength(1);
      expect(body).toMatchObject({ schedule: DEFAULT_SCHEDULE, key_set: true });
      expect(typeof body.next_run).toBe('string');
      expect(body.servers.map((s: { server: string; controller: boolean }) => [s.server, s.controller]).sort()).toEqual([['main', true], ['sub', false]]);
      expect(body.defaults).toMatchObject({ schedule: DEFAULT_SCHEDULE, local_dir: '/var/backups/orbit', telegram: true, retention: { daily: 7, weekly: 4, monthly: 3, pre_update: 3 } });
    });
    it('DELETE: удаляет по шаблону имени в каталоге, записанном с копией; помечает deleted_at', async () => {
      const id = insert('main-svc-daily-20261217T030000Z.tar.gz.age');
      db.prepare('UPDATE backups SET dir = ? WHERE id = ?').run('/srv/old-dir', id); // local_dir топологии позже сменили
      const exec = vi.fn(async () => ok([]));
      expect((await app(exec).inject({ method: 'DELETE', url: `/api/backups/${id}` })).statusCode).toBe(200);
      // main = контроллер: команда идёт в пространствах имён хоста (host.ts), скрипт в base64
      const script = "[ -f '/srv/old-dir/main-svc-daily-20261217T030000Z.tar.gz.age' ] || exit 3; rm -f -- '/srv/old-dir/main-svc-daily-20261217T030000Z.tar.gz.age'";
      expect(exec).toHaveBeenCalledWith('main', expect.stringContaining(Buffer.from(script).toString('base64')), 'orbit-backup-check');
      expect(db.prepare('SELECT deleted_at FROM backups WHERE id = ?').get(id)).not.toEqual({ deleted_at: null });
    });
    it('DELETE: идёт бэкап сервера: 409, терминал не трогается', async () => {
      const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const exec = vi.fn(async (_s: string, command: string) => {
        if (command.includes('docker image inspect')) return ok([label]);
        await gate;
        return ok([result()]);
      });
      const id = insert('main-svc-daily-20261217T030000Z.tar.gz.age');
      const a = app(exec);
      expect((await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main' } })).statusCode).toBe(202);
      await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
      const r = await a.inject({ method: 'DELETE', url: `/api/backups/${id}` });
      expect(r.statusCode).toBe(409);
      expect(r.json().message).toMatch(/идёт бэкап/);
      expect(exec).toHaveBeenCalledTimes(2);
      release();
      await vi.waitFor(() => expect(db.prepare("SELECT COUNT(*) AS n FROM procedures WHERE status = 'running'").get()).toEqual({ n: 0 }));
    });
    it('DELETE: файла нет: 404 «файл не найден», запись остаётся; force убирает запись без обращения к серверу', async () => {
      const id = insert('main-svc-daily-20261217T030000Z.tar.gz.age');
      const exec = vi.fn(async () => ok([], 3));
      const a = app(exec);
      const r = await a.inject({ method: 'DELETE', url: `/api/backups/${id}` });
      expect(r.statusCode).toBe(404);
      expect(r.json().message).toMatch(/Файл не найден/);
      expect(db.prepare('SELECT deleted_at FROM backups WHERE id = ?').get(id)).toEqual({ deleted_at: null });
      exec.mockClear();
      const f = await a.inject({ method: 'DELETE', url: `/api/backups/${id}?force=1` });
      expect(f.json()).toEqual({ ok: true, file_removed: false });
      expect(exec).not.toHaveBeenCalled();
      expect(db.prepare('SELECT deleted_at FROM backups WHERE id = ?').get(id)).not.toEqual({ deleted_at: null });
    });
    it('GET: копии серверов без роли backup идут отдельной группой orphans и удаляются записью', async () => {
      db.prepare("INSERT INTO backups (server, scope, level, file, created_at) VALUES ('gone', 'service', 'daily', 'gone-svc-daily-20261217T030000Z.tar.gz.age', 'x')").run();
      const a = app(vi.fn());
      const body = (await a.inject('/api/backups')).json();
      expect(body.orphans.map((o: { server: string }) => o.server)).toEqual(['gone']);
      expect(body.servers.flatMap((s: { backups: unknown[] }) => s.backups)).toHaveLength(0);
      const id = body.orphans[0].id;
      expect((await a.inject({ method: 'DELETE', url: `/api/backups/${id}?force=1` })).statusCode).toBe(200);
      expect((await a.inject('/api/backups')).json().orphans).toHaveLength(0);
    });
    it('DELETE: имя не по шаблону отвергается без обращения к серверу', async () => {
      const id = insert('../../etc/passwd');
      const exec = vi.fn();
      expect((await app(exec).inject({ method: 'DELETE', url: `/api/backups/${id}` })).statusCode).toBe(422);
      expect(exec).not.toHaveBeenCalled();
    });
    it('POST run: 202 с id процедуры; сервер без роли 404; без ключа 422', async () => {
      const label = expectedLabel(topo(), registry, 'main')!.padEnd(64, '0');
      const a = app(terminal(label));
      const r = await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main' } });
      expect(r.statusCode).toBe(202);
      expect(typeof r.json().procedure_id).toBe('number');
      await vi.waitFor(() => expect(db.prepare('SELECT COUNT(*) AS n FROM backups').get()).toEqual({ n: 1 }));
      expect((await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'bare' } })).statusCode).toBe(404);
      db.prepare("DELETE FROM settings WHERE key = 'backup.age_public'").run();
      expect((await a.inject({ method: 'POST', url: '/api/backups/run', payload: { server: 'main' } })).statusCode).toBe(422);
    });
  });
});
