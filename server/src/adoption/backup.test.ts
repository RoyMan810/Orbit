// Бэкап, восстановление и мониторинг по данным принятой установки (ADR 0008, работа 4), на настоящих манифестах модулей.
import { spawnSync } from 'node:child_process';
import { createAndConfirm } from '../../test/backup-key.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// setup раньше backup/job: иначе цикл job -> setup -> restore -> job
import { setSetting } from '../setup/index.ts';
import { backupCommand, buildJob, BackupError } from '../backup/job.ts';
import { buildOp, type OpsDeps } from '../backup/ops.ts';
import { planRestore } from '../backup/restore.ts';
import { backupWarnings } from '../backup/verify.ts';
import { openDb, type Db } from '../db/index.ts';
import { ctxFromDb } from '../incidents/routes.ts';
import { loadModules } from '../modules/registry.ts';
import { renderChecks } from '../monitoring/checks.ts';
import { adoptedWithoutBackup, autoRoles, missingDataWarnings } from '../render/context.ts';
import { emptyTopology, type AdoptedProject, type Topology } from '../topology/types.ts';
import { validateTopology } from '../topology/validate.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
let db: Db;
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-adopt-bk-'));
  db = openDb(':memory:');
  setSetting(db, 'backup.age_public', `age1${'q'.repeat(58)}`);
  setSetting(db, 'backup.age_service_public', `age1${'p'.repeat(58)}`);
});

const panel: AdoptedProject = {
  project: 'rw', run_directory: '/srv/rw', files: ['compose.yaml'], level: 'observe',
  roles: { panel: { containers: ['my-panel', 'my-db', 'my-redis'], database: { container: 'my-db', database: 'rwdb', user: 'rwuser', image: 'postgres:17.2' }, paths: { '.env': '/srv/rw/.env' } } },
};
const bot: AdoptedProject = {
  project: 'tg', run_directory: '/srv/tg', files: ['docker-compose.local.yml'], level: 'observe',
  roles: { bot: { containers: ['my-bot', 'my-bot-db'], database: { container: 'my-bot-db', database: 'botdb', user: 'botuser', image: 'postgres:18-alpine' }, paths: { data: '/data/bot' } } },
};
function topo(...adopted: AdoptedProject[]): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'main', address: '203.0.113.11', roles: adopted.flatMap((a) => Object.keys(a.roles)), ingress: 'external', adopted: structuredClone(adopted) }],
    modules: { remnawave: {}, bedolaga: {}, backup: {} },
    domains: { panel: 'panel.example.com', bot: 'bot.example.com' },
  };
}
const apply = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));

describe('бэкап принятых ролей', () => {
  it('контейнеры, БД, образ и пути найденные, а не из манифеста; каталога uploads нет, и его нет в задании', () => {
    const b = buildJob(db, topo(panel, bot), registry, 'main', 'daily');
    expect(b.job.postgres).toMatchObject([
      { name: 'remnawave.panel.db', container: 'my-db', database: 'rwdb', user: 'rwuser', verify_image: 'postgres:17.2', verify_tables: ['users', 'nodes'] },
      { name: 'bedolaga.bot.db', container: 'my-bot-db', database: 'botdb', user: 'botuser', verify_image: 'postgres:18-alpine', migrations_table: 'alembic_version' },
    ]);
    expect(b.job.files).toEqual(['bedolaga.bot.data']);
    expect(b.job.compare_files).toEqual(['remnawave.panel.env']);
    expect(b.mounts.slice(0, -1)).toEqual(['/srv/rw/.env:/backup/files/remnawave.panel.env:ro', '/data/bot:/backup/files/bedolaga.bot.data:ro']);
  });
  it('исчезнувший путь: отказ до запуска, а не пустой каталог, созданный docker в чужой установке', () => {
    // команда выполняется настоящим bash, docker заменён функцией
    const run = (path: string) => {
      const t = topo({ ...bot, roles: { bot: { ...bot.roles.bot, paths: { data: path } } } });
      const cmd = backupCommand(buildJob(db, t, registry, 'main', 'daily')).replace(/cd '[^']*'/, 'cd /');
      return spawnSync('bash', ['-c', `docker() { echo запущен; }; ${cmd}`], { encoding: 'utf8' });
    };
    expect(run('/usr/bin')).toMatchObject({ status: 0, stdout: 'запущен\n' });
    const gone = run('/no/such/dir');
    expect(gone.status).toBe(1);
    expect(JSON.parse(gone.stdout)).toMatchObject({ ok: false, mode: 'run', error: expect.stringContaining('/no/such/dir') });
  });
  it('на контроллере пути проверяются в пространствах имён хоста', () => {
    const t = topo(bot);
    t.servers[0].roles.push('controller');
    expect(backupCommand(buildJob(db, t, registry, 'main', 'daily'))).toMatch(/^\{ IMG=.*nsenter.*; \} && cd /);
  });
  it('ненайденный каталог данных назван, найденный нет', () => {
    expect(missingDataWarnings(topo(panel, bot), registry)).toEqual([expect.stringContaining('Роль bot на сервере main: uploads не найдены')]);
  });
  it('БД не определена: роль не бэкапится, и об этом сказано', () => {
    const t = topo(panel);
    delete t.servers[0].adopted![0].roles.panel.database;
    expect(autoRoles(t, registry, 'main')).toEqual([]);
    expect(() => buildJob(db, t, registry, 'main', 'daily')).toThrow(BackupError);
    expect(adoptedWithoutBackup(t, registry).map((p) => p.name)).toEqual(['panel']);
    expect(adoptedWithoutBackup(topo(panel, bot), registry)).toEqual([]);
    apply(t);
    expect(backupWarnings({ db, registry })).toContainEqual(expect.objectContaining({ code: 'adopted_no_data', server: 'main', message: expect.stringContaining('не бэкапится') }));
  });
  it('восстановление останавливает найденный главный контейнер', () => {
    apply(topo({ ...panel, level: 'manage' }));
    const op = buildOp({ db, registry } as unknown as OpsDeps, { server: 'main', mode: 'restore', file: 'main-svc-daily-20261217T030000Z.tar.gz.age', roles: ['remnawave.panel'] }, { key: `https://x/api/backup/key/${'A'.repeat(43)}` });
    expect(op.job.stop).toEqual(['my-panel']);
    expect(op.job.postgres[0].container).toBe('my-db');
  });
});

describe('восстановление принятых ролей', () => {
  it('«Наблюдение»: отказ; «Управление»: план; перенос на другой сервер: отказ', async () => {
    await createAndConfirm(db, dir);
    const d = { db, registry, config: { secretsDir: dir } } as unknown as OpsDeps;
    const file = 'main-svc-daily-20261217T030000Z.tar.gz.age';
    const id = Number(db.prepare("INSERT INTO backups (server, scope, level, file, bytes, sha256, created_at, dir, roles) VALUES ('main', 'service', 'daily', ?, 1, 'a', '2026-12-17T03:00:00.000Z', '/var/backups/orbit', ?)").run(file, JSON.stringify(['remnawave.panel'])).lastInsertRowid);
    apply(topo(panel));
    await expect(planRestore(d, { kind: 'backup', id })).rejects.toMatchObject({ code: 'adopted', message: expect.stringContaining('«Наблюдение»') });
    const t = topo({ ...panel, level: 'manage' });
    apply(t);
    expect(await planRestore(d, { kind: 'backup', id })).toMatchObject({ target: 'main', transfer: false, warnings: expect.arrayContaining([expect.stringContaining('проверяется только работа контейнеров')]) });
    // соседняя роль на «Наблюдении» не мешает: пропускается и названа
    db.prepare('UPDATE backups SET roles = ?').run(JSON.stringify(['remnawave.panel', 'bedolaga.bot']));
    apply(topo({ ...panel, level: 'manage' }, bot));
    const mixed = await planRestore(d, { kind: 'backup', id });
    expect(mixed).toMatchObject({ roles: ['remnawave.panel'], stop: ['my-panel'] });
    expect(mixed.warnings.join()).toContain('Не восстанавливаются роли на уровне «Наблюдение»: bedolaga.bot');
    db.prepare('UPDATE backups SET roles = ?').run(JSON.stringify(['remnawave.panel']));
    // сервер main принят, цель развёрнута Orbit
    t.servers.push({ id: 'new', address: '203.0.113.12', roles: ['panel'], ingress: 'nginx' });
    apply(t);
    await expect(planRestore(d, { kind: 'backup', id }, 'new')).rejects.toMatchObject({ code: 'adopted', message: expect.stringContaining('перенос') });
  });
});

describe('проверка топологии', () => {
  const issues = (role: Partial<AdoptedProject['roles'][string]>) => validateTopology(topo(panel, { ...bot, roles: { bot: { ...bot.roles.bot, ...role } } }), registry).map((i) => i.path);
  const at = 'servers[0].adopted[1].roles.bot';
  it('чужая БД, системный каталог и неизвестное имя данных не проходят', () => {
    expect(issues({})).toEqual([]);
    expect(issues({ database: { ...bot.roles.bot.database!, container: 'my-db' } })).toEqual([`${at}.database.container`]);
    for (const p of ['/', '//', '/home', '/var/', '/./etc']) expect(issues({ paths: { data: p } }), p).toEqual([`${at}.paths["data"]`]);
    expect(issues({ paths: { data: '/data' } })).toEqual([]);
    expect(issues({ paths: { data: '/srv/tg/d', uploads: '/srv/tg/d/' } })).toEqual([`${at}.paths["uploads"]`]);
    expect(issues({ paths: { upload: '/srv/tg/u' } })).toEqual([`${at}.paths["upload"]`]);
    expect(issues({ database: { ...bot.roles.bot.database!, database: 'remnawave-bot', user: 'bot-user' } })).toEqual([]);
  });
});

describe('мониторинг принятых ролей', () => {
  it('стек принятого проекта относится к своей роли, имя обычного стека к ней не относится', () => {
    apply(topo(panel, bot));
    const { stackObject } = ctxFromDb(db, registry);
    expect(stackObject!('main', 'main-adopted-tg')).toBe('service:main:bedolaga.bot');
    expect(stackObject!('main', 'main-adopted-rw')).toBe('service:main:remnawave.panel');
    expect(stackObject!('main', 'main-bot')).toBeNull();
  });
  it('бот проверяется по домену независимо от режима; без домена проверки и требования домена нет', () => {
    const t = topo(bot);
    const checks = () => renderChecks(t, registry).checks.filter((c) => c.role === 'bot');
    expect(checks()).toMatchObject([{ id: 'https.main.bot', endpoint: { url: 'https://bot.example.com/health', conditions: ['[STATUS] < 500', '[CERTIFICATE_EXPIRATION] > 168h'] } }]);
    delete t.domains.bot;
    expect(renderChecks(t, registry).errors).toEqual([]);
    expect(checks()).toEqual([]);
    expect(validateTopology(t, registry).map((i) => i.path)).not.toContain('domains.bot');
  });
  it('кабинет, установленный файлами, проверяется по домену', () => {
    const t = topo(panel, bot);
    t.servers[0].roles.push('cabinet');
    t.servers[0].adopted_static = [{ role: 'cabinet', root: '/srv/cabinet' }];
    t.domains.cabinet = 'cabinet.example.com';
    expect(validateTopology(t, registry).map((i) => i.path + i.message)).toEqual([]);
    expect(renderChecks(t, registry).checks.find((c) => c.role === 'cabinet')).toMatchObject({ endpoint: { url: 'https://cabinet.example.com/' } });
  });
});
