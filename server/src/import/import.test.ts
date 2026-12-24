import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { settingsYaml, topologyYaml, type ExportSettings } from '../export/build.ts';
import { registerExport } from '../export/routes.ts';
import { createExport, type ExportService } from '../export/service.ts';
import { loadModules } from '../modules/registry.ts';
import { getSetting } from '../setup/index.ts';
import { controllerTopology } from '../topology/controller.ts';
import type { Topology } from '../topology/types.ts';
import { effectiveVersions, readLock, readPins } from '../updates/pins.ts';
import { buildImportCandidate, type Choices, type Options } from './candidate.ts';
import { registerImport } from './routes.ts';
import type { settingsDiff } from './settings.ts';
import { parseTopologyFile, parseYaml } from './source.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const OLD = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';

/** Чистый контроллер после установщика. */
const fresh = (): Topology => controllerTopology({ serverName: 'main', orbitDomain: 'orbit.new.example.com', komodoDomain: 'komodo.new.example.com', adminAllow: ['198.51.100.7'], certMode: 'acme_http01', acmeEmail: 'a@example.com' });

/** Топология прежнего контроллера: панель на нём, нода и каскад на отдельных серверах. */
function old(): Topology {
  const t = controllerTopology({ serverName: 'old', orbitDomain: 'orbit.old.example.com', komodoDomain: 'komodo.old.example.com', adminAllow: ['192.0.2.1'], certMode: 'acme_http01' });
  t.servers[0].address = '203.0.113.10';
  t.servers[0].roles.push('panel');
  for (const [id, n] of [['entry', 11], ['exit', 12]] as const) {
    t.servers.push({ id, address: `203.0.113.${n}`, roles: ['node'], role_config: { node: { config_profile: OLD } } });
  }
  t.modules.remnawave = { config: {} };
  t.domains.panel = 'panel.example.com';
  t.firewall.per_server = { entry: { ssh: { port: 2222 } } };
  t.links = [{ id: 'c1', kind: 'cascade', from: 'entry', to: 'exit', outbound: 'vless', bridge_port: 9999, expected_exit_ip: '203.0.113.12' }];
  t.monitoring = { points: ['old'] };
  return t;
}

const panelOptions: Options = async () => ({ options: { config_profile: [{ const: NEW }], service_user: [] }, problem: null });
const candidate = (file: Topology, draft: Topology, applied: Topology | null = null, choices: Choices = {}) =>
  buildImportCandidate({ file, draft, applied, registry, variables: [], choices, options: panelOptions });

describe('разбор файлов', () => {
  it('YAML с alias, тегами и лишним размером отклоняется, текст файла в ошибке не повторяется', () => {
    for (const bad of ['a: &x [1]\nb: *x\n', 'a: !!binary c2VjcmV0\n', 'a: !own secretvalue\n', `a: ${'x'.repeat(600_000)}`, 'a: [secretvalue\n']) {
      expect(() => parseYaml(bad, 'f.yaml')).toThrow(/Файл f\.yaml/);
      expect(() => parseYaml(bad, 'f.yaml')).not.toThrow(/secretvalue/);
    }
  });
  it('значения секретов не сохраняются, неизвестные модуль и роль называются', () => {
    const t = old();
    t.modules.remnawave = { config: { panel_notifications: true, telegram_bot_token: 'PLAIN-SECRET' } };
    t.notifications = { deadman_url: 'https://hc.example.com/PLAIN-SECRET' };
    const parsed = parseTopologyFile(JSON.stringify(t), registry);
    expect(JSON.stringify(parsed)).not.toContain('PLAIN-SECRET');
    expect(parsed.modules.remnawave.config!.telegram_bot_token).toEqual({ $secret: 'set', rev: 0 });
    t.modules.nothing = {};
    expect(() => parseTopologyFile(JSON.stringify(t), registry)).toThrow(/nothing/);
    delete t.modules.nothing;
    t.servers[1].roles.push('ghost');
    expect(() => parseTopologyFile(JSON.stringify(t), registry)).toThrow(/ghost/);
  });
});

describe('кандидат импорта', () => {
  it('контроллер переименован: нынешние имя и домены, ссылки переписаны, доступ администратора прежний', async () => {
    const c = await candidate(old(), fresh(), null);
    expect(c.errors).toEqual([]);
    expect(c.topology.servers.map((s) => s.id)).toEqual(['main', 'entry', 'exit']);
    expect(c.topology.monitoring!.points).toEqual(['main']);
    expect(c.topology.domains).toMatchObject({ controller: 'orbit.new.example.com', komodo: 'komodo.new.example.com', panel: 'panel.example.com' });
    expect(c.topology.firewall.admin_allow_from).toEqual(['198.51.100.7']);
    expect(c.topology.firewall.per_server).toMatchObject({ entry: { ssh: { port: 2222 } }, exit: { ssh: { port: 22 } } });
    expect(c.topology.modules['ingress-nginx'].config!.acme_email).toBe('a@example.com');
  });

  it('имя нового контроллера занято другим сервером файла: импорт отклонён', async () => {
    const file = old();
    file.servers.push({ id: 'main', roles: [] });
    const c = await candidate(file, fresh());
    expect(c.errors[0].message).toContain('занято');
  });

  it('ноды и каскады откладываются до панели, после неё берётся выбранный профиль', async () => {
    const first = await candidate(old(), fresh(), null);
    expect(first.deferred.map((x) => x.link ?? `${x.server}/${x.role}`)).toEqual(['entry/node', 'exit/node', 'c1']);
    expect(first.topology.links).toEqual([]);
    expect(first.topology.servers[1]).toMatchObject({ id: 'entry', roles: [] });
    expect(first.topology.servers[0].roles).toContain('panel');

    // панель применена, но профиль из файла ей неизвестен
    const stale = await candidate(old(), first.topology, first.topology);
    expect(stale.deferred[0].reason).toContain('config_profile');
    const choices = { roles: { 'entry/node': { config_profile: NEW }, 'exit/node': { config_profile: NEW } } };
    const second = await candidate(old(), first.topology, first.topology, choices);
    expect(second.deferred).toEqual([]);
    expect(second.errors).toEqual([]);
    expect(second.topology.links).toHaveLength(1);
    // повтор после применения ничего не меняет
    expect((await candidate(old(), second.topology, second.topology, choices)).topology).toEqual(second.topology);
  });

  it('то, что уже работает на контроллере, отложенным не удаляется', async () => {
    const running = (await candidate(old(), fresh(), null, {})).topology;
    running.servers[1] = { ...running.servers[1], roles: ['node'], role_config: { node: { config_profile: NEW } } };
    const c = await candidate(old(), running, running);
    expect(c.deferred.find((x) => x.server === 'entry')!.kept).toBe(true);
    expect(c.topology.servers[1].role_config).toEqual({ node: { config_profile: NEW } });
  });

  it('принятая панель не импортируется, бот откладывается вместе с ней', async () => {
    const file = old();
    file.servers = [file.servers[0], { id: 'bot', address: '203.0.113.20', roles: ['ingress', 'bot'], ingress: 'nginx' }];
    file.links = [];
    delete file.firewall.per_server;
    file.servers[0].adopted = [{ project: 'remnawave', run_directory: '/opt/remnawave', files: ['docker-compose.yml'], level: 'observe', roles: { panel: { containers: ['remnawave'] } } }];
    file.modules.bedolaga = { config: { bot_token: { $secret: 'set', rev: 0 }, admin_ids: '1' } };
    file.domains.bot = 'bot.example.com';
    const c = await candidate(file, fresh());
    expect(c.adopted).toEqual([{ server: 'main', project: 'remnawave', roles: ['panel'] }]);
    expect(c.deferred.map((x) => x.role)).toEqual(['bot']);
    expect(c.topology.servers.flatMap((s) => s.roles)).not.toContain('panel');
    expect(c.topology.servers[0].adopted).toBeUndefined();
  });

  it('разные способы сертификатов: требуется выбор; ключи чужих доменов вводятся заново', async () => {
    const file = old();
    file.modules['ingress-nginx'].config = { cert_mode: 'custom', custom_certs: {
      'panel.example.com': { fullchain: '-----BEGIN', key: { $secret: 'set', rev: 0 } },
      'orbit.old.example.com': { fullchain: '-----BEGIN', key: { $secret: 'set', rev: 0 } },
    } };
    const asked = await candidate(file, fresh());
    expect(asked.choose.cert_mode).toEqual({ file: 'custom', current: 'acme_http01' });
    expect(asked.errors.map((e) => e.path)).toContain('choose.cert_mode');
    const taken = await candidate(file, fresh(), null, { cert_mode: 'file' });
    expect(taken.errors).toEqual([]);
    expect(taken.secrets.map((s) => s.path)).toEqual([['custom_certs', 'panel.example.com', 'key']]);
    expect((await candidate(file, fresh(), null, { cert_mode: 'current' })).topology.modules['ingress-nginx'].config!.cert_mode).toBe('acme_http01');
  });
});

type Diff = ReturnType<typeof settingsDiff>;
const has = (cmd: string) => !spawnSync(cmd, ['--version']).error;

describe('API импорта', () => {
  let dir: string;
  let db: Db;
  let x: ExportService;
  let send: (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => Promise<{ statusCode: number; json: <T = Record<string, unknown>>() => T }>;
  const nginx = readLock(registry, 'ingress-nginx')[0];
  const settings = (over: Partial<ExportSettings> = {}): ExportSettings => ({
    versions: { modules: { 'ingress-nginx': { nginx: { tag: '9.9.9', digest: `sha256:${'a'.repeat(64)}` } } }, adopted: {} },
    telegram: { chat_id: '-100', topic_id: 7, topics: {} },
    notifications: { backup_success: true },
    windows: [{ title: 'ночь', starts_at: '2026-12-24T01:00:00.000Z', duration_minutes: 30, repeat: 'daily', scope: ['server:old'] }],
    admin_allow: ['192.0.2.1'],
    age_public: null,
    ...over,
  });
  const files = () => ({ topology: topologyYaml(old(), registry), settings: settingsYaml(settings()) });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-import-'));
    mkdirSync(join(dir, 'secrets'));
    db = openDb(':memory:');
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('topology', ?, 'admin', '')").run(JSON.stringify(fresh()));
    const config = { secretsDir: join(dir, 'secrets'), dataDir: join(dir, 'data'), adminAllow: ['198.51.100.7'] } as unknown as Config;
    x = createExport({ db, config, registry, log: { warn: () => undefined }, fetch: (async () => new Response('', { status: 401 })) as typeof fetch, remote: () => ({ url: join(dir, 'remote.git').replaceAll('\\', '/'), protocol: 'file' }) });
    x.stop();
    const app = Fastify();
    app.addHook('onRequest', async (r) => { r.session = { username: 'admin', jwt: '' } as never; });
    registerImport(app, { config, db, registry, exporter: x, makeClient: () => ({ listVariables: async () => [] }) as never });
    registerExport(app, db, x);
    send = (method, url, payload) => app.inject({ method, url, payload });
  });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  it('начать, показать кандидата, завершить; экспорт на hold, повтор отклоняется', async () => {
    expect((await send('POST', '/api/import/candidate')).statusCode).toBe(409);
    expect((await send('POST', '/api/import', files())).json()).toMatchObject({ active: true, source: 'files' });
    expect(x.state().hold).toBe(true);
    expect((await send('POST', '/api/import', files())).statusCode).toBe(409);
    const c = (await send('POST', '/api/import/candidate')).json();
    expect(c.deferred).toHaveLength(3);
    expect((await send('POST', '/api/import/candidate')).json()).toEqual(c);
    expect((await send('POST', '/api/import/done')).json()).toEqual({ active: false });
    expect(x.state().hold).toBe(false);
  });

  it('файл экспорта принимается, отмена снимает hold и разрешение перезаписи', async () => {
    const out = { format: 'orbit-export', version: 1, revision: 1, files: { 'topology.yaml': files().topology } };
    expect((await send('POST', '/api/import', { export: out })).json()).toMatchObject({ source: 'export', has_settings: false });
    x.patch({ allow: 'a b' });
    expect((await send('DELETE', '/api/import')).json()).toEqual({ active: false });
    expect(x.state()).toMatchObject({ hold: false, allow: null });
  });

  it('настройки: различия, подтверждение непроверенной версии, повтор без изменений', async () => {
    await send('POST', '/api/import', files());
    const diff = (await send('GET', '/api/import/settings')).json<Diff>();
    expect(diff.versions).toMatchObject([{ module: 'ingress-nginx', verified: false, apply: true }]);
    expect(diff.windows[0].scope).toEqual(['server:main']);
    expect(diff.shown.admin_allow).toEqual(['192.0.2.1']);
    expect((await send('POST', '/api/import/settings', { hash: diff.hash, confirm: true })).json().error).toBe('unverified');
    const done = (await send('POST', '/api/import/settings', { hash: diff.hash, confirm: true, confirm_unverified: true })).json();
    expect(done).toMatchObject({ changes: [], versions: [], windows: [] });
    expect(readPins(db)).toMatchObject([{ image: 'nginx', tag: '9.9.9', verified: 0 }]);
    expect([getSetting(db, 'telegram.chat_id'), getSetting(db, 'backup.notify_success'), getSetting(db, 'admin.allow')]).toEqual(['-100', '1', null]);
  });

  it('версия модуля со стеками только показывается', async () => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'admin', '')").run(JSON.stringify(fresh()));
    await send('POST', '/api/import', files());
    const diff = (await send('GET', '/api/import/settings')).json<Diff>();
    expect(diff.versions).toMatchObject([{ apply: false }]);
    await send('POST', '/api/import/settings', { hash: diff.hash, confirm: true });
    expect(effectiveVersions(db, registry).modules['ingress-nginx'].nginx.tag).toBe(nginx.tag);
  });

  it('образ не из images.lock отклоняется целиком', async () => {
    const bad = settings({ versions: { modules: { 'ingress-nginx': { evil: { tag: '1', digest: `sha256:${'a'.repeat(64)}` } } }, adopted: {} } });
    expect((await send('POST', '/api/import', { ...files(), settings: settingsYaml(bad) })).json().error).toBe('bad_settings');
    expect((await send('GET', '/api/import')).json()).toEqual({ active: false });
    expect(x.state().hold).toBeUndefined();
  });

  it.skipIf(!has('git'))('из Git читаются два файла, символическая ссылка отклоняется, «Импорт завершён» экспорта закрывает импорт', async () => {
    const bare = join(dir, 'remote.git');
    execFileSync('git', ['init', '--bare', '--quiet', '--initial-branch=main', bare]);
    writeFileSync(join(dir, 'secrets', 'git-export.key'), 'fake');
    x.writeConfig({ address: 'git@git.example.com:me/orbit.git', branch: 'main', private_confirmed: false, host_key: { line: 'h ssh-ed25519 AAAA', type: 'ssh-ed25519', fingerprint: 'SHA256:x' }, host_pending: null });
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'idx'), GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' };
    const git = (args: string[], input?: string) => execFileSync('git', [`--git-dir=${bare}`, `--work-tree=${dir}`, ...args], { env, input, encoding: 'utf8' }).trim();
    const commit = (mode: string, content: string) => {
      git(['update-index', '--add', '--cacheinfo', `${mode},${git(['hash-object', '-w', '--stdin'], content)},topology.yaml`]);
      git(['update-ref', 'refs/heads/main', git(['commit-tree', git(['write-tree']), '-m', 'x'])]);
    };
    commit('120000', '/etc/passwd');
    const link = await send('POST', '/api/import', { git: true });
    expect([link.statusCode, link.json().message]).toEqual([502, expect.stringContaining('не обычный файл')]);
    commit('100644', files().topology);
    expect((await send('POST', '/api/import', { git: true })).json()).toMatchObject({ source: 'git', has_settings: false });
    expect(x.state()).toMatchObject({ hold: true, allow: x.pairOf(x.readConfig()) });
    // повторный проход Git не читает
    rmSync(bare, { recursive: true, force: true });
    expect((await send('POST', '/api/import/candidate')).statusCode).toBe(200);
    expect((await send('POST', '/api/export/import-done')).statusCode).toBe(200);
    expect((await send('GET', '/api/import')).json()).toEqual({ active: false });
  });
});
