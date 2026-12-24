import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { Config } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { loadModules } from '../modules/registry.ts';
import { topicOf } from '../notifier/topics.ts';
import { setSetting } from '../setup/index.ts';
import { secretFields, writeOnlyInSchema } from '../topology/secrets.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { topologyYaml } from './build.ts';
import { checkVisibility, GitError, isBranch, parseAddress, pickHostKey, run, scrub } from './git.ts';
import { registerExport } from './routes.ts';
import { createExport, type ExportDeps, type ExportKomodo, type ExportService } from './service.ts';

/** Сбои сети вокруг настоящего git: push доходит, но кончается кодом 1; затем по желанию не читается и ветка. */
const fault = vi.hoisted(() => ({ onPush: null as null | (() => void), lsFails: false }));
vi.mock('node:child_process', async (load) => {
  const real = await load<typeof import('node:child_process')>();
  const spawn = (cmd: string, args: string[], o: object) => {
    const push = !!fault.onPush && args.includes('push');
    const ls = fault.lsFails && args.includes('ls-remote') && !fault.onPush;
    const child = real.spawn(cmd, args, o);
    if (push || ls) {
      const emit = child.emit.bind(child);
      child.emit = (name: string | symbol, ...rest: unknown[]) => {
        if (name !== 'close') return emit(name, ...rest);
        if (push) { fault.onPush?.(); fault.onPush = null; }
        return emit(name, 128);
      };
    }
    return child;
  };
  return { ...real, spawn };
});

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const has = (cmd: string, arg: string) => !spawnSync(cmd, [arg]).error;
const noGit = !has('git', '--version');
const noKeygen = !has('ssh-keygen', '-?');

/** Топология с открытым текстом во всех writeOnly-полях всех модулей: ничего из него не должно выйти наружу. */
function leaky(): { t: Topology; secrets: string[] } {
  const t = emptyTopology(['198.51.100.7']);
  t.servers = [{ id: 'main', address: '203.0.113.11', roles: ['ingress'], ingress: 'nginx' }];
  const secrets: string[] = [];
  for (const m of registry.list()) {
    const schema = registry.configSchema(m.id);
    if (!schema) continue;
    const config: Record<string, unknown> = {};
    for (const f of writeOnlyInSchema(schema)) {
      let at = config;
      const path = f.path.map((k) => (k === '*' ? 'a.example.com' : k));
      for (const k of path.slice(0, -1)) at = (at[k] ??= {}) as Record<string, unknown>;
      const value = `SECRET-${m.id}-${path.join('-')}`;
      at[path.at(-1)!] = value;
      secrets.push(value);
    }
    t.modules[m.id] = { config };
  }
  t.notifications = { deadman_url: 'https://hc.example.com/SECRET-deadman' };
  secrets.push('SECRET-deadman');
  return { t, secrets };
}

describe('файлы экспорта', () => {
  it('секреты не выходят, маркеры и отметка «задан» остаются', () => {
    const { t, secrets } = leaky();
    expect(secrets.length).toBeGreaterThan(1);
    const out = topologyYaml(t, registry);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(parse(out).notifications.deadman_url).toEqual({ $secret: 'set' });
    const id = Object.keys(t.modules).find((m) => secretFields(registry.configSchema(m)!, t.modules[m].config).length)!;
    const f = secretFields(registry.configSchema(id)!, t.modules[id].config)[0];
    const at = f.path.slice(0, -1).reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, t.modules[id].config!);
    at[f.path.at(-1)!] = { $secret: 'set', rev: 5 };
    expect(topologyYaml(t, registry)).toContain('rev: 5');
  });
  it('порядок ключей не зависит от порядка в источнике, повторный разбор даёт тот же файл', () => {
    const a = emptyTopology(['198.51.100.7']);
    a.domains = { b: 'b.example.com', a: 'a.example.com' };
    const reversed = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries({ ...a, domains: { a: 'a.example.com', b: 'b.example.com' } }).reverse()))) as Topology;
    const out = topologyYaml(a, registry);
    expect(topologyYaml(reversed, registry)).toBe(out);
    expect(out.startsWith('version: 1\n')).toBe(true);
    expect(topologyYaml(parse(out) as Topology, registry)).toBe(out);
  });
});

describe('проверки входа', () => {
  it('адрес и ветка', () => {
    expect(parseAddress('git@git.example.com:me/orbit.git')).toEqual({ user: 'git', host: 'git.example.com', port: 22, path: 'me/orbit.git' });
    expect(parseAddress('ssh://git@git.example.com:2222/me/orbit.git')).toMatchObject({ port: 2222, path: '/me/orbit.git' });
    for (const bad of ['https://git.example.com/x.git', 'ext::sh -c id', '-oProxyCommand=x@h:y', 'git@-h:y', 'git@h:-x', 'ssh://u:p@h/x', 'git@h:a b', 'git@h:x\n', '/tmp/repo', 'file:///x']) {
      expect(parseAddress(bad), bad).toBeNull();
    }
    expect(['main', 'orbit/config'].every(isBranch)).toBe(true);
    for (const bad of ['-x', 'a..b', 'a b', 'x.lock', 'a/', 'a\n', '']) expect(isBranch(bad), bad).toBe(false);
  });
  it('ошибки без ключей и учётных данных', () => {
    const out = scrub('fatal: https://user:token@host/x\n-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n\u001b[31m');
    expect(out).not.toMatch(/token|AAAA/);
    expect(out).not.toContain('\u001b');
    expect(out).toContain('https://***@host/x');
  });
  it('частые отказы ssh объясняются без советов про терминал, остальное как есть', () => {
    expect(new GitError("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\n  remove with:\n  ssh-keygen -f '/x' -R 'h'\nHost key verification failed.").message).toMatch(/^Ключ сервера Git изменился[^\n]*$/);
    expect(new GitError('remote: error: User permission denied for writing.').message).toContain('нет права записи');
    expect(new GitError('fatal: что-то новое').message).toBe('fatal: что-то новое');
  });
  it('ключ хоста: ed25519 в первую очередь, отпечаток SHA256', () => {
    const k = pickHostKey('# h:22 SSH-2.0\nh ssh-rsa AAAA\nh ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\n');
    expect(k).toMatchObject({ type: 'ssh-ed25519' });
    expect(k!.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(pickHostKey('')).toBeNull();
  });
  it('видимость: 200 git = публичный, 401 = закрытый, чужое перенаправление не выполняется', async () => {
    const a = parseAddress('git@git.example.com:me/orbit.git')!;
    const urls: string[] = [];
    const alias = async (address: string) => {
      urls.length = 0;
      await checkVisibility(parseAddress(address)!, (async (u: URL) => { urls.push(String(u)); return new Response('', { status: 401 }); }) as unknown as typeof fetch);
      return new URL(urls[0]).host;
    };
    expect(await alias('ssh://git@ssh.github.com:443/me/x.git')).toBe('github.com');
    expect(await alias('ssh://git@altssh.gitlab.com:443/me/x.git')).toBe('gitlab.com');
    urls.length = 0;
    const answer = (...responses: Response[]) => (async (u: URL) => { urls.push(String(u)); return responses.shift()!; }) as unknown as typeof fetch;
    const git = new Response('', { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } });
    expect(await checkVisibility(a, answer(git))).toBe('public');
    expect(urls[0]).toBe('https://git.example.com/me/orbit.git/info/refs?service=git-upload-pack');
    expect(await checkVisibility(a, answer(new Response('', { status: 401 })))).toBe('private');
    expect(await checkVisibility(a, answer(new Response('<html>', { status: 200 })))).toBe('unknown');
    urls.length = 0;
    expect(await checkVisibility(a, answer(new Response('', { status: 302, headers: { location: 'https://127.0.0.1/x' } })))).toBe('unknown');
    expect(urls).toHaveLength(1);
    expect(await checkVisibility(a, (() => Promise.reject(new Error('сеть'))) as typeof fetch)).toBe('unknown');
  });
  it('таймаут завершает процесс', async () => {
    const r = await run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 200 });
    expect(r.timedOut).toBe(true);
  });
  it('сообщения экспорта идут в общую тему', () => {
    expect([topicOf('export.failed'), topicOf('export.ok')]).toEqual([undefined, undefined]);
  });
});

describe.skipIf(noGit)(`отправка в локальный bare-репозиторий${noGit ? ' (пропуск: нет git)' : ''}`, () => {
  let dir: string;
  let bare: string;
  let db: Db;
  let x: ExportService;
  let clock: number;
  let visibility: number;
  let komodo: ExportKomodo;
  const git = (...args: string[]) => execFileSync('git', [`--git-dir=${bare}`, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' } }).trim();
  const log = () => git('log', '--format=%s|%an|%ae', 'main').split('\n');
  const queued = () => (db.prepare('SELECT kind FROM notify_queue ORDER BY id').all() as { kind: string }[]).map((r) => r.kind);
  const apply = (t: Topology = leaky().t) => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'admin', '') ON CONFLICT(id) DO UPDATE SET body = excluded.body").run(JSON.stringify(t));
    return addRevision(db, 'admin', 'Применено: ошибка с паролем qwerty');
  };
  const service = (over: Partial<ExportDeps> = {}) => {
    const secretsDir = join(dir, 'secrets');
    const s = createExport({
      db, registry, log: { warn: () => undefined },
      config: { secretsDir, dataDir: join(dir, 'data'), adminAllow: [] } as unknown as Config,
      now: () => new Date(clock),
      fetch: (async () => new Response('', { status: visibility, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } })) as typeof fetch,
      komodo: async () => komodo,
      remote: () => ({ url: bare.replaceAll('\\', '/'), protocol: 'file' }),
      ...over,
    });
    s.stop();
    return s;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-export-'));
    bare = join(dir, 'remote.git');
    execFileSync('git', ['init', '--bare', '--quiet', '--initial-branch=main', bare]);
    mkdirSync(join(dir, 'secrets'));
    writeFileSync(join(dir, 'secrets', 'git-export.key'), 'fake', { mode: 0o644 });
    fault.onPush = null;
    fault.lsFails = false;
    db = openDb(':memory:');
    clock = Date.parse('2026-12-24T10:00:00Z');
    visibility = 401;
    komodo = {
      listServers: async () => [{ id: 's2', name: 'main', info: {} }, { id: 's9', name: 'foreign', info: {} }],
      listStacks: async () => [],
      exportResourcesToToml: async (targets) => ({ toml: targets.map((t) => `# ${t.id}\n`).join('') }),
    };
    x = service();
    x.writeConfig({ address: 'git@git.example.com:me/orbit.git', branch: 'main', private_confirmed: true, host_key: { line: 'h ssh-ed25519 AAAA', type: 'ssh-ed25519', fingerprint: 'SHA256:x' }, host_pending: null });
  });
  afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  it('первая отправка, повтор без коммита, чужой коммит сохраняется', async () => {
    await x.tick();
    expect((await x.view()).status).toBe('waiting_apply');
    const rev = apply();
    await x.tick();
    expect((await x.view())).toMatchObject({ status: 'ok', sent: { revision: rev }, warnings: [] });
    expect(log()).toEqual([`orbit: revision ${rev}|Orbit|orbit@localhost`]);
    expect(git('ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['komodo/servers.toml', 'settings.yaml', 'topology.yaml']);
    expect(git('show', 'main:komodo/servers.toml')).toBe('# s2');
    for (const s of leaky().secrets) expect(git('show', 'main:topology.yaml')).not.toContain(s);

    addRevision(db, 'admin', 'Изменение без изменения файлов');
    await x.tick();
    expect(log()).toHaveLength(1);
    expect((await x.view()).status).toBe('ok');

    // чужой файл добавлен мимо Orbit
    const blob = execFileSync('git', [`--git-dir=${bare}`, 'hash-object', '-w', '--stdin'], { input: 'чужое', encoding: 'utf8' }).trim();
    const index = { ...process.env, GIT_INDEX_FILE: join(dir, 'idx') };
    execFileSync('git', [`--git-dir=${bare}`, 'read-tree', 'main'], { env: index });
    execFileSync('git', [`--git-dir=${bare}`, `--work-tree=${dir}`, 'update-index', '--add', '--cacheinfo', `100644,${blob},README.md`], { env: index });
    const tree = execFileSync('git', [`--git-dir=${bare}`, 'write-tree'], { env: index, encoding: 'utf8' }).trim();
    git('update-ref', 'refs/heads/main', git('commit-tree', tree, '-p', 'main', '-m', 'чужой'));

    // исчезнувший файл Orbit удаляется, чужой остаётся
    komodo.listServers = async () => [];
    apply();
    await x.tick();
    expect(git('ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(['README.md', 'settings.yaml', 'topology.yaml']);
    expect(log()).toHaveLength(3);
    expect((await x.view()).warnings.map((w) => w.code)).toEqual(['foreign_commits']);
  });

  it('применение посреди отправки: номер ревизии и топология из одного момента', async () => {
    const first = apply();
    let second = 0;
    const s = service({
      fetch: (async () => {
        const t = leaky().t;
        t.domains = { panel: 'late.example.com' };
        second ||= apply(t);
        return new Response('', { status: 401 });
      }) as typeof fetch,
    });
    await s.lock(s.send);
    expect(second).toBeGreaterThan(first);
    expect(log()[0]).toContain(`revision ${second}|`);
    expect(git('show', 'main:topology.yaml')).toContain('late.example.com');
  });

  it('смена настроек не забывает сбой: export.ok приходит, второго export.failed нет', async () => {
    visibility = 200;
    apply();
    await x.tick();
    clock += 2 * 3600_000;
    await x.tick();
    x.retryNow();
    await x.tick();
    expect(queued()).toEqual(['export.failed']);
    visibility = 401;
    x.retryNow();
    await x.tick();
    expect(queued()).toEqual(['export.failed', 'export.ok']);
  });

  it('оборванная отправка: «неизвестно» до сверки, чужой коммит поверх неё не делает репозиторий занятым, удалённая ветка названа', async () => {
    apply();
    await x.tick();
    const { sent } = x.state();
    git('update-ref', 'refs/heads/main', git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'чужой'));
    x.patch({ sent: null, pending: sent, failure: { key: x.pairOf(x.readConfig()), since: new Date(clock).toISOString(), attempts: 1, next_at: new Date(clock).toISOString(), error: 'обрыв', unknown: true, notified: false } });
    const offline = service({ remote: () => ({ url: join(dir, 'нет').replaceAll('\\', '/'), protocol: 'file' }) });
    await offline.lock(offline.send);
    expect((await offline.view()).status).toBe('unknown');
    await x.lock(x.send);
    expect(await x.view()).toMatchObject({ status: 'ok', warnings: [{ code: 'foreign_commits' }] });
    git('update-ref', '-d', 'refs/heads/main');
    apply();
    await x.tick();
    expect((await x.view()).warnings.map((w) => w.code)).toEqual(['branch_deleted']);
  });

  const routes = (s: ExportService) => {
    const app = Fastify();
    app.addHook('onRequest', async (r) => { r.session = { username: 'admin', jwt: '' } as never; });
    registerExport(app, db, s);
    return (method: 'PUT' | 'POST' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload });
  };
  const failure = (over: object = {}) => ({ key: x.pairOf(x.readConfig()), since: new Date(clock).toISOString(), attempts: 1, next_at: new Date(clock).toISOString(), error: 'сбой', unknown: false, notified: false, ...over });
  const lost = () => ({ url: join(dir, 'нет').replaceAll('\\', '/'), protocol: 'file' as const });

  it('ответ на push потерян: дошедшее видно по вершине, непрочитанная ветка даёт «неизвестно»', async () => {
    apply();
    fault.onPush = () => undefined;
    await x.tick();
    expect((await x.view()).status).toBe('ok');
    apply(emptyTopology(['203.0.113.2']));
    await x.lock(async () => {
      // ls-remote ломается только после push
      fault.onPush = () => { fault.lsFails = true; };
      await x.send();
    });
    expect((await x.view()).status).toBe('unknown');
  });

  it.each(['tick', 'check'] as const)('сервер дописал ветку после отказа: %s находит свою отправку, а не занятый репозиторий', async (by) => {
    apply();
    let sha = '';
    fault.onPush = () => { sha = git('rev-parse', 'main'); git('update-ref', '-d', 'refs/heads/main'); };
    await x.tick();
    expect((await x.view()).status).toBe('error');
    git('update-ref', 'refs/heads/main', sha);
    clock += 60_000;
    await x[by]();
    expect(x.state()).toMatchObject({ sent: { sha }, pending: null });
    expect((await x.view()).status).not.toBe('occupied');
  });

  it('перезапуск посреди push и нет сети: исход неизвестен', async () => {
    apply();
    x.patch({ pending: { key: x.pairOf(x.readConfig()), sha: 'a'.repeat(40), revision: 1, at: '' } });
    const s = service({ remote: lost });
    await s.tick();
    expect((await s.view()).status).toBe('unknown');
  });

  it('ожидание решения и импорта: старая ошибка не показывается и не уходит в Telegram', async () => {
    apply();
    await x.tick();
    for (const blocked of [{ occupied: x.pairOf(x.readConfig()) }, { occupied: null, hold: true }]) {
      x.patch({ ...blocked, failure: failure() });
      clock += 2 * 3600_000;
      await x.tick();
      expect((await x.view()).warnings.map((w) => w.code)).not.toContain('failed');
    }
    // после «Импорт завершён» первая же попытка проходит: сообщать не о чем
    x.patch({ allow: x.pairOf(x.readConfig()) });
    await routes(x)('POST', '/api/export/import-done');
    await x.tick();
    expect(queued()).toEqual([]);
  });

  it('действия администратора через API не забывают отправленное сообщение; PUT и DELETE сбрасывают разрешения', async () => {
    const call = routes(x);
    const address = x.readConfig().address;
    apply();
    x.patch({ failure: failure({ notified: true, next_at: new Date(clock + 600_000).toISOString() }) });
    await call('PUT', '/api/export', { address });
    x.writeConfig({ ...x.readConfig(), host_pending: x.readConfig().host_key });
    await call('POST', '/api/export/host-key/confirm', { fingerprint: 'SHA256:x' });
    expect(x.state().failure).toMatchObject({ notified: true, next_at: new Date(clock).toISOString() });
    await x.tick();
    expect(queued()).toEqual(['export.ok']);

    x.patch({ failure: failure() });
    expect(await x.view()).toMatchObject({ status: 'error', error: expect.any(String) as string });
    // сбой прежней ветки не выдаётся за сбой новой
    await call('PUT', '/api/export', { address, branch: 'third' });
    expect(await x.view()).toMatchObject({ status: 'pending', error: null });
    x.patch({ allow: 'пара', hold: true });
    await call('PUT', '/api/export', { address, branch: 'other' });
    expect(x.state()).toMatchObject({ allow: null, hold: true });
    x.patch({ allow: 'пара' });
    await call('DELETE', '/api/export');
    expect(x.state()).toMatchObject({ allow: null, hold: false });
  });

  it('неудалённый кэш не мешает запуску', () => {
    const warn = vi.fn();
    expect(() => service({ log: { warn }, config: { secretsDir: dir, dataDir: 'a\0b' } as unknown as Config })).not.toThrow();
    expect(warn).toHaveBeenCalled();
  });

  it('повреждённый кэш репозитория удаляется при запуске', async () => {
    apply();
    await x.tick();
    writeFileSync(join(dir, 'data', 'git-export', 'repo.git', 'HEAD'), 'мусор');
    const restarted = service();
    apply(emptyTopology(['203.0.113.9']));
    await restarted.tick();
    expect((await restarted.view()).status).toBe('ok');
  });

  it('занятый репозиторий ждёт решения; после импорта ждёт «Импорт завершён»', async () => {
    apply();
    await x.tick();
    const other = service();
    setSetting(db, 'export.state', '{}'); // новый контроллер: сюда ещё не отправлял
    apply(emptyTopology(['203.0.113.1']));
    await other.tick();
    expect((await other.view()).status).toBe('occupied');
    expect(log()).toHaveLength(1);

    const app = Fastify();
    app.addHook('onRequest', async (r) => { r.session = { username: 'admin', jwt: '' } as never; });
    registerExport(app, db, other);
    const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, payload });
    expect((await post('/api/export/occupied', { action: 'import' })).json()).toMatchObject({ status: 'hold' });
    await other.tick();
    expect(log()).toHaveLength(1);
    expect((await post('/api/export/import-done')).json()).toMatchObject({ status: 'pending' });
    await other.tick();
    expect(log()).toHaveLength(2);
    expect((await post('/api/export/occupied', { action: 'replace' })).statusCode).toBe(409);

    const download = (await app.inject('/api/export/download')).json();
    expect(download).toMatchObject({ format: 'orbit-export', version: 1 });
    expect(Object.keys(download.files)).toContain('settings.yaml');
    expect((await app.inject('/api/export/download?file=topology.yaml')).body).toBe(download.files['topology.yaml']);
    expect((await app.inject('/api/export/download?file=__proto__')).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: '/api/export', payload: { address: 'https://x/y' } })).statusCode).toBe(400);
    // смена адреса сбрасывает подтверждения
    expect((await app.inject({ method: 'PUT', url: '/api/export', payload: { address: 'git@other.example.com:x.git' } })).json()).toMatchObject({ status: 'no_host_key', private_confirmed: false, host_key: null });
    expect((await app.inject({ method: 'DELETE', url: '/api/export' })).json()).toMatchObject({ status: 'off' });
    await app.close();
  });

  it('публичный репозиторий: не отправляется, паузы растут до 15 минут, через час Telegram, потом восстановление', async () => {
    visibility = 200;
    apply();
    const pauses: number[] = [];
    for (let i = 0; i < 9; i++) {
      await x.tick();
      const next = Date.parse(x.state().failure!.next_at);
      pauses.push((next - clock) / 1000);
      await x.tick(); // пауза не вышла: попытки нет
      expect(x.state().failure!.attempts).toBe(i + 1);
      clock = next;
    }
    expect(pauses.slice(0, 7)).toEqual([30, 60, 120, 240, 480, 900, 900]);
    expect((await x.view()).status).toBe('public');
    expect(git('for-each-ref')).toBe('');
    expect(queued()).toEqual(['export.failed']);
    visibility = 401;
    await x.tick();
    expect(queued()).toEqual(['export.failed', 'export.ok']);
    expect((await x.view()).status).toBe('ok');
  });

  it('отказ сервера это ошибка, а дошедшая после обрыва отправка сверяется по вершине', async () => {
    writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho запрещено >&2\nexit 1\n');
    chmodSync(join(bare, 'hooks', 'pre-receive'), 0o755);
    apply();
    await x.tick();
    expect(await x.view()).toMatchObject({ status: 'error', sent: null });
    rmSync(join(bare, 'hooks', 'pre-receive'));
    await x.lock(x.send);
    const { sent } = x.state();
    x.patch({ sent: null, pending: sent, failure: { key: x.pairOf(x.readConfig()), since: new Date(clock).toISOString(), attempts: 1, next_at: new Date(clock).toISOString(), error: 'обрыв', unknown: true, notified: false } });
    await x.tick();
    expect(await x.view()).toMatchObject({ status: 'ok', sent: { commit: sent!.sha } });
    expect(log()).toHaveLength(1);
  });

  it('сбой Komodo не отменяет остальное и не стирает прежний TOML', async () => {
    apply();
    await x.tick();
    komodo.listServers = () => Promise.reject(new Error('нет связи'));
    const t = leaky().t;
    t.domains = { panel: 'panel.example.com' };
    apply(t);
    await x.tick();
    expect(git('show', 'main:komodo/servers.toml')).toBe('# s2');
    expect(git('show', 'main:topology.yaml')).toContain('panel.example.com');
    expect((await x.view()).warnings.map((w) => w.code)).toEqual(['komodo_toml']);
  });

  it('окна процедур не выгружаются', () => {
    const add = db.prepare('INSERT INTO maintenance_windows (title, starts_at, duration_minutes, repeat, scope, created_at, admin) VALUES (?, ?, 5, ?, ?, ?, ?)');
    add.run('моё', '2026-01-01T00:00:00.000Z', 'none', '[]', '', 1);
    add.run('Обновление', '2026-01-01T00:00:00.000Z', 'none', '[]', '', 0);
    expect(x.settings().windows.map((w) => w.title)).toEqual(['моё']);
  });

  it.skipIf(noKeygen)('ключ: создаётся, наружу только открытая часть, замена с подтверждением, права 600', async () => {
    rmSync(x.keyFile);
    const app = Fastify();
    app.addHook('onRequest', async (r) => { r.session = { username: 'admin', jwt: '' } as never; });
    registerExport(app, db, x);
    const res = await app.inject({ method: 'POST', url: '/api/export/key' });
    expect(res.json().public_key).toMatch(/^ssh-ed25519 /);
    expect(res.body).not.toContain('PRIVATE');
    expect((await app.inject('/api/export')).body).not.toContain('PRIVATE');
    expect(existsSync(x.keyFile)).toBe(true);
    // посторонний .pub рядом не влияет: открытая часть выводится из ключа
    writeFileSync(`${x.keyFile}.pub`, 'ssh-ed25519 ЧУЖОЙ');
    expect((await app.inject('/api/export')).json().public_key.split(' ')[1]).toBe(res.json().public_key.split(' ')[1]);
    if (process.platform !== 'win32') expect(statSync(x.keyFile).mode & 0o777).toBe(0o600);
    expect((await app.inject({ method: 'POST', url: '/api/export/key' })).statusCode).toBe(409);
    const before = readFileSync(x.keyFile, 'utf8');
    expect((await app.inject({ method: 'POST', url: '/api/export/key', payload: { replace: true } })).statusCode).toBe(200);
    expect(readFileSync(x.keyFile, 'utf8')).not.toBe(before);
    await app.close();
  });
});
