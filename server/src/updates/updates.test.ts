import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { applyLock, runApply } from '../apply/apply.ts';
import { registerPlan } from '../plan/routes.ts';
import { openDb, type Db } from '../db/index.ts';
import { BackupError } from '../backup/job.ts';
import { KomodoError } from '../komodo/client.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { buildPlan, fetchKomodoState, orbitStackNames } from '../plan/plan.ts';
import { loadModules, type ModuleRegistry } from '../modules/registry.ts';
import { formatMessage } from '../notifier/texts.ts';
import { applyPins, renderRole } from '../render/render.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { anyUpdating, planUpdate, rollbackDeploy, startUpdate, UpdateRefusal, type BackupOutcome, type RollbackRestore, type UpdateDeps } from './module-update.ts';
import { currentOf, readLock, readPins, setPin } from './pins.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { registerUpdates } from './routes.ts';
import { refusalKey, runAutoUpdates } from './scheduler.ts';
import { checkController, checkVersions, fetchDigest, isVerified, latestControllerRelease, latestRelease, latestTag, sameDigest, RateLimitError, VersionCheckError } from './versions.ts';

const fixtures = resolve(import.meta.dirname, '../../test/fixtures/update-modules');
const D1 = `sha256:${'c'.repeat(64)}`;
const D2 = `sha256:${'d'.repeat(64)}`;
const OLD_WEB = `sha256:${'a'.repeat(64)}`;

let db: Db;
let registry: ModuleRegistry;
let k: ReturnType<typeof fakeKomodo>;
const log = { warn: vi.fn(), error: vi.fn() };

function topo(mod: Topology['modules'][string] = {}): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'web', 'core'] },
      { id: 'n2', address: '203.0.113.12', roles: ['web'] },
    ],
    modules: { 'test-upd': mod },
    domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
  };
}
const setApplied = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));

/** Эмулятор терминала: docker inspect отвечает состоянием контейнера; grow — RestartCount растёт между замерами. */
function terminal(grow: (cmd: string) => boolean = () => false, state = 'running') {
  const n = new Map<string, number>();
  k.api.executeTerminal.mockImplementation((async (_s: string, cmd: string) => {
    if (!cmd.includes('docker inspect')) return { lines: [], exitCode: 0 };
    const c = (n.get(cmd) ?? 0) + 1;
    n.set(cmd, c);
    return { lines: [`/app ${state} ${grow(cmd) ? c : 0}`], exitCode: 0 };
  }) as never);
}
const nonDeploy = (name: string) => k.calls.filter((c) => c === `deployStack:${name}`).length;
const deps = (over: Partial<UpdateDeps> = {}): UpdateDeps => ({
  db, config: { secretsDir: '/nonexistent', dataDir: '/nonexistent', komodoUrl: 'https://k' }, registry, log, client: k.api as never, poll: { intervalMs: 1 },
  healthWatchMs: 0, sleep: async () => {}, backup: async () => ({ ok: true, backupId: 7 }) satisfies BackupOutcome, backupController: async () => ({ ok: true, backupId: 8 }), ...over,
});
const webFile = (stack: string) => k.stacks.get(stack)!.files.get('docker-compose.yml')!;
const windows = () => (db.prepare('SELECT COUNT(*) AS n FROM maintenance_windows').get() as { n: number }).n;
const proc = (id: number) => db.prepare('SELECT * FROM procedures WHERE id = ?').get(id) as { status: string; error: string | null; details: string };
const notified = (kind: string) => (db.prepare('SELECT payload FROM notify_queue WHERE kind = ?').all(kind) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

async function update(req: Partial<Parameters<typeof planUpdate>[1]> = {}, over: Partial<UpdateDeps> = {}) {
  const d = deps(over);
  const plan = await planUpdate(d, { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1, ...req });
  const { id, done } = startUpdate(d, plan, 'admin');
  return { id, result: await done };
}

beforeEach(async () => {
  db = openDb(':memory:');
  registry = loadModules(fixtures);
  k = fakeKomodo();
  setApplied(topo());
  terminal();
  // исходное состояние: стеки развёрнуты по images.lock
  const t = topo();
  const plan = buildPlan({ topology: t, applied: null, registry, komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, null, registry)) });
  const procedure = startProcedure(db, 'apply', 'a');
  await runApply({ db, client: k.api as never, registry, topology: t, applied: null, plan, replan: async () => plan, author: 'a', procedure, emit: () => {}, poll: { intervalMs: 1 } });
  db.prepare('DELETE FROM procedures').run();
  db.prepare('DELETE FROM notify_queue').run();
  k.calls.length = 0;
});

describe('закрепление в рендере', () => {
  it('без pin рендер не меняется, с pin подставляется repo:tag@digest только своего модуля', () => {
    const t = topo();
    const plain = renderRole(t, registry, 'main', 'web')!.files[0].contents;
    expect(renderRole(t, registry, 'main', 'web', [])!.files[0].contents).toBe(plain);
    expect(plain).toContain(`image: example/web:1.0.0@${OLD_WEB}`);
    const pinned = renderRole(t, registry, 'main', 'web', [{ module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 }])!.files[0].contents;
    expect(pinned).toContain(`image: example/web:1.1.0@${D1}`);
    expect(renderRole(t, registry, 'main', 'web', [{ module: 'other', image: 'example/web', tag: '9', digest: D1 }])!.files[0].contents).toBe(plain);
  });
  it('applyPins не трогает образ с похожим именем', () => {
    const c = `image: foo/example/web:1@${OLD_WEB}\nimage: example/web-x:1@${OLD_WEB}`;
    expect(applyPins(c, [{ module: 'm', image: 'example/web', tag: '2', digest: D1 }])).toBe(c);
  });
});

describe('источники версий', () => {
  const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  it('релиз GitHub: tag_name; 403 с remaining 0 и 429 это лимит, а не «нет обновлений»', async () => {
    expect(await latestRelease((async () => res(200, { tag_name: 'v5.4.0' })) as never, 'o/r')).toBe('v5.4.0');
    await expect(latestRelease((async () => res(403, {}, { 'x-ratelimit-remaining': '0' })) as never, 'o/r')).rejects.toBeInstanceOf(RateLimitError);
    await expect(latestRelease((async () => res(429)) as never, 'o/r')).rejects.toBeInstanceOf(RateLimitError);
    await expect(latestRelease((async () => res(403)) as never, 'o/r')).rejects.toBeInstanceOf(VersionCheckError);
    await expect(latestRelease((async () => res(404)) as never, 'o/r')).rejects.toThrow(/нет опубликованных/);
  });
  it('digest: токен и HEAD манифеста Docker Hub и ghcr, Docker-Content-Digest', async () => {
    const urls: { url: string; method?: string; accept?: string; auth?: string }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      urls.push({ url, method: init.method, accept: h.accept, auth: h.authorization });
      return url.includes('/token') ? res(200, { token: 'T' }) : res(200, '', { 'docker-content-digest': D1 });
    }) as never;
    expect(await fetchDigest(f, 'postgres', '18.4')).toBe(D1);
    expect(await fetchDigest(f, 'ghcr.io/o/r', 'v1')).toBe(D1);
    expect(urls.map((u) => u.url)).toEqual([
      'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/postgres:pull', 'https://registry-1.docker.io/v2/library/postgres/manifests/18.4',
      'https://ghcr.io/token?scope=repository:o/r:pull', 'https://ghcr.io/v2/o/r/manifests/v1',
    ]);
    expect(urls[1]).toMatchObject({ method: 'HEAD', auth: 'Bearer T' });
    expect(urls[1].accept).toContain('application/vnd.oci.image.index.v1+json');
    expect(urls[1].accept).toContain('application/vnd.docker.distribution.manifest.list.v2+json');
    await expect(fetchDigest((async (u: string) => (u.includes('/token') ? res(200, { token: 'T' }) : res(404))) as never, 'postgres', 'x')).rejects.toThrow(/тега нет/);
    await expect(fetchDigest((async (u: string) => (u.includes('/token') ? res(200, { token: 'T' }) : res(200))) as never, 'postgres', 'x')).rejects.toThrow(/Docker-Content-Digest/);
    await expect(fetchDigest(f, 'quay.io/a/b', '1')).rejects.toThrow(/не поддерживается/);
  });
  it('проверенность: images.lock и значения verified compat.yaml (с v и без)', () => {
    expect(isVerified(registry, 'test-upd', 'example/web', '1.0.0')).toBe(true);
    expect(isVerified(registry, 'test-upd', 'ghcr.io/example/core', 'v1.1.0')).toBe(true);
    expect(isVerified(registry, 'test-upd', 'example/web', '1.2.0')).toBe(false);
  });
  it('проверенность по ключу compat_key: тег ноды не проверен значением панели; без ключа только images.lock', () => {
    const real = loadModules(resolve(import.meta.dirname, '../../../modules'));
    expect(isVerified(real, 'remnawave', 'remnawave/backend', '3.4.11')).toBe(true);
    expect(isVerified(real, 'remnawave', 'remnawave/node', '3.4.11')).toBe(false);
    expect(isVerified(real, 'remnawave', 'remnawave/node', '3.4.6')).toBe(true);
    expect(isVerified(real, 'remnawave', 'remnawave/subscription-page', '3.4.6')).toBe(false);
    expect(isVerified(registry, 'test-upd', 'example/web', 'v1.1.0')).toBe(true);
  });
  it('checkVersions: релиз старше текущего (бэкпорт старой ветки) обновлением не считается', async () => {
    const f = (async (url: string) => {
      if (url.includes('/releases?')) return res(200, [{ tag_name: 'v0.9.9' }]);
      if (url.includes('api.github.com')) return res(200, { tag_name: 'v0.9.9' });
      return url.includes('/token') ? res(200, { token: 'T' }) : res(200, '', { 'docker-content-digest': D1 });
    }) as never;
    expect(await checkVersions({ db, registry, log, fetch: f })).toMatchObject({ errors: 0 });
    expect(db.prepare('SELECT image FROM versions WHERE available_tag != current_tag').all()).toEqual([]);
    expect(notified('update.available')).toEqual([]);
  });
  it('checkVersions: запись, одно уведомление на новый тег, ошибка = неизвестно (прежнее значение остаётся)', async () => {
    let fail = false;
    let calls = 0;
    const f = (async (url: string) => {
      calls++;
      if (fail) return res(403, {}, { 'x-ratelimit-remaining': '0' });
      if (url.includes('/releases?')) return res(200, [{ tag_name: 'v99.0.0' }]);
      if (url.includes('api.github.com')) return res(200, { tag_name: url.includes('example/core') ? 'v1.1.0' : '1.1.0' });
      return url.includes('/token') ? res(200, { token: 'T' }) : res(200, '', { 'docker-content-digest': D1 });
    }) as never;
    const base = { db, registry, log, fetch: f };
    expect(await checkVersions(base)).toEqual({ checked: 2, errors: 0, rate_limited: false });
    const row = db.prepare("SELECT * FROM versions WHERE image = 'example/web'").get() as Record<string, unknown>;
    expect(row).toMatchObject({ current_tag: '1.0.0', available_tag: '1.1.0', available_digest: D1, verified: 1, error: null });
    expect(db.prepare("SELECT available_tag FROM versions WHERE image = 'ghcr.io/example/core'").get()).toMatchObject({ available_tag: 'v1.1.0' });
    await checkVersions(base);
    expect(notified('update.available')).toHaveLength(3); // два модуля и контроллер; повторная проверка не шлёт
    fail = true;
    calls = 0;
    // Core новее всех проверенных версий: проверка контроллера без GitHub невозможна и не должна выглядеть «актуально»
    expect(await checkVersions({ ...base, komodoVersion: async () => '99.0.0' })).toMatchObject({ errors: 3, rate_limited: true });
    expect(calls).toBe(1); // после лимита GitHub больше не спрашиваем
    expect(db.prepare("SELECT error FROM versions WHERE module = 'controller'").get()).toMatchObject({ error: expect.stringContaining('лимит') });
    expect(db.prepare("SELECT * FROM versions WHERE image = 'example/web'").get()).toMatchObject({ available_tag: '1.1.0', error: expect.stringContaining('лимит') });
    expect(formatMessage('update.available', notified('update.available')[0])).toMatch(/Сейчас: *<\/code> <code>1\.0\.0[^]*Доступна: *<\/code> <b>1\.1\.0/);
  });
});

describe('планирование и совместимость', () => {
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e as UpdateRefusal).code);
  it('непроверенная версия запрещена; флаг снимает запрет; автообновление не снимает никогда', async () => {
    const d = deps();
    const req = { module: 'test-upd', image: 'example/web', tag: '1.2.0', digest: D1 };
    expect(await refusal(planUpdate(d, req))).toBe('unverified');
    expect((await planUpdate(d, { ...req, confirm_unverified: true })).verified).toBe(false);
    expect(await refusal(planUpdate(d, { ...req, confirm_unverified: true, auto: true }))).toBe('unverified');
  });
  it('роль с миграциями не понижается ни возвратом к images.lock, ни тегом; роль без миграций понизить можно', async () => {
    await update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 });
    await update();
    const core = { module: 'test-upd', image: 'ghcr.io/example/core' };
    expect(await refusal(planUpdate(deps(), core))).toBe('downgrade');
    expect(await refusal(planUpdate(deps(), { ...core, tag: 'v1.0.0', digest: D2 }))).toBe('downgrade');
    expect((await planUpdate(deps(), { module: 'test-upd', image: 'example/web' })).to.tag).toBe('1.0.0');
  });
  it('после «Решено вручную» возврат к версии, с которой шло обновление, разрешён: образ администратор уже вернул', async () => {
    const { id } = await update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 });
    db.prepare("UPDATE procedures SET details = json_set(details, '$.resolved_manually', json('true')) WHERE id = ?").run(id);
    expect((await planUpdate(deps(), { module: 'test-upd', image: 'ghcr.io/example/core' })).to.tag).toBe('v1.0.0');
  });
  it('тег из images.lock ставится по digest релиза, даже если реестр отдаёт другой', async () => {
    setPin(db, { module: 'test-upd', role: 'web', image: 'example/web', tag: '0.9.0', digest: D1, verified: true, author: 'a' });
    const f = (async (url: string) => {
      if (url.includes('api.github.com')) return new Response(JSON.stringify(url.includes('/releases?') ? [] : { tag_name: '1.0.0' }));
      return url.includes('/token') ? new Response(JSON.stringify({ token: 'T' })) : new Response('', { headers: { 'docker-content-digest': D2 } });
    }) as never;
    await checkVersions({ db, registry, log, fetch: f });
    expect(db.prepare("SELECT available_digest FROM versions WHERE image = 'example/web'").get()).toEqual({ available_digest: OLD_WEB });
    expect((await planUpdate(deps(), { module: 'test-upd', image: 'example/web', tag: '1.0.0', digest: D2 })).to.digest).toBe(OLD_WEB);
  });
  it('плавающий тег только при allow_latest; digest при этом запоминается', async () => {
    const d = deps();
    const req = { module: 'test-upd', image: 'example/web', tag: 'latest', digest: D1, confirm_unverified: true };
    expect(await refusal(planUpdate(d, req))).toBe('floating_tag');
    setApplied(topo({ allow_latest: true }));
    await update({ ...req });
    expect(readPins(db)[0]).toMatchObject({ tag: 'latest', digest: D1 });
  });
  it('с latest роль с миграциями не возвращается на версию с другим digest; на тот же образ и на новый latest можно', async () => {
    setApplied(topo({ allow_latest: true }));
    const core = { module: 'test-upd', image: 'ghcr.io/example/core', confirm_unverified: true };
    await update({ ...core, tag: 'latest', digest: D2 });
    expect(await refusal(planUpdate(deps(), { module: core.module, image: core.image }))).toBe('downgrade');
    expect(await refusal(planUpdate(deps(), { ...core, tag: 'v1.2.0', digest: D1 }))).toBe('downgrade');
    expect((await planUpdate(deps(), { ...core, tag: 'v1.2.0', digest: D2 })).to.tag).toBe('v1.2.0');
    expect((await planUpdate(deps(), { ...core, tag: 'latest', digest: D1 })).to.digest).toBe(D1);
  });
  it('план показывает стеки, шаги и бэкап; hash меняется с версией', async () => {
    const a = await planUpdate(deps(), { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 });
    expect(a.stacks.map((s) => s.stack)).toEqual(['main-web', 'n2-web']);
    expect(a.steps.some((s) => s.summary.includes('docker-compose.yml'))).toBe(true);
    expect(a.backup_servers).toEqual([]);
    const c = await planUpdate(deps(), { module: 'test-upd', image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 });
    expect(c.stacks).toEqual([{ stack: 'main-core', server: 'main', role: 'core', migrates_on_start: true }]);
    expect(c.backup_servers).toEqual(['main']);
    expect(c.hash).not.toBe(a.hash);
  });
});

describe('процедура обновления', () => {
  it('успех: pin записан, файлы выкачены новым digest, окно закрыто, итог в журнале и Telegram', async () => {
    const { id, result } = await update();
    expect(result).toBe('succeeded');
    expect(webFile('main-web')).toContain(`example/web:1.1.0@${D1}`);
    expect(webFile('n2-web')).toContain(`example/web:1.1.0@${D1}`);
    expect(readPins(db)[0]).toMatchObject({ image: 'example/web', tag: '1.1.0', prev_tag: '1.0.0', prev_digest: OLD_WEB });
    expect(currentOf(db, registry, 'test-upd', 'example/web')).toMatchObject({ tag: '1.1.0' });
    expect(proc(id).status).toBe('succeeded');
    expect(windows()).toBe(0);
    expect(notified('update.result')[0]).toMatchObject({ result: 'succeeded', to: '1.1.0' });
  });
  it('окно обслуживания открыто на время процедуры и покрывает службы затронутых ролей', async () => {
    const d = deps();
    const plan = await planUpdate(d, { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 });
    let scope = '';
    k.api.deployStack.mockImplementation((async () => {
      scope = (db.prepare('SELECT scope, duration_minutes AS m FROM maintenance_windows').get() as { scope: string; m: number }).scope;
      return { _id: { $oid: 'u' }, status: 'Complete', success: true };
    }) as never);
    await startUpdate(d, plan, 'admin').done;
    expect(JSON.parse(scope)).toEqual(['service:main:test-upd.web', 'service:n2:test-upd.web']);
  });
  it('роль без миграций: health не прошёл (RestartCount растёт, State running) -> откат на прежний digest', async () => {
    terminal((cmd) => cmd.includes("'web'") && (webFile('main-web').includes('1.1.0') || webFile('n2-web').includes('1.1.0'))); // после отката перезапуски прекращаются
    const { id, result } = await update();
    expect(result).toBe('rolled_back');
    expect(webFile('main-web')).toContain(`example/web:1.0.0@${OLD_WEB}`);
    expect(readPins(db)).toEqual([]);
    expect(proc(id)).toMatchObject({ status: 'failed' });
    expect(proc(id).error).toContain('откат');
    expect(windows()).toBe(0);
    expect(notified('update.result')[0]).toMatchObject({ result: 'rolled_back' });
  });
  it('роль с migrates_on_start: сбой health = needs_restore, откат не выполняется, окно остаётся до решения', async () => {
    terminal((cmd) => cmd.includes("'core'"));
    const backup = vi.fn(async () => ({ ok: true, backupId: 42 }) as BackupOutcome);
    const { id, result } = await update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 }, { backup });
    expect(result).toBe('needs_restore');
    expect(backup).toHaveBeenCalledWith('main', 'admin');
    expect(nonDeploy('main-core')).toBe(1); // откатной выкатки нет
    expect(webFile('main-core')).toContain(`core:v1.1.0@${D2}`);
    expect(JSON.parse(proc(id).details)).toMatchObject({ needs_restore: true, backup_id: 42, result: 'needs_restore' });
    expect(proc(id).status).toBe('failed');
    expect(readPins(db)).toHaveLength(1);
    expect(windows()).toBe(1);
    expect(JSON.parse(proc(id).details).window_id).toBeTypeOf('number');
    expect(notified('update.result')[0]).toMatchObject({ result: 'needs_restore', backup_id: 42 });
    expect(formatMessage('update.result', notified('update.result')[0], 'orbit.example.com')).toContain('#42');
  });
  describe('роль с migrates_on_start: сбой до выкатки', () => {
    const core = (over: Partial<UpdateDeps> = {}) => update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 }, over);
    const down = () => new KomodoError('/x', 500, 'сбой Komodo');
    /** Контейнер не тронут: восстанавливать базу из копии не нужно. */
    const untouched = ({ id, result }: { id: number; result: string }) => {
      expect(result).toBe('failed');
      expect(nonDeploy('main-core')).toBe(0);
      expect(webFile('main-core')).toContain('core:v1.0.0@');
      expect(readPins(db)).toEqual([]);
      expect(windows()).toBe(0);
      expect(JSON.parse(proc(id).details).needs_restore).toBeUndefined();
      expect(notified('update.result')[0]).toMatchObject({ result: 'failed' });
    };
    it('план выкатки не построен', async () => {
      // Komodo перестал отвечать после бэкапа, когда план обновления уже подтверждён
      untouched(await core({ backup: async () => { k.api.listVariables.mockRejectedValue(down()); return { ok: true, backupId: 7 }; } }));
    });
    it('файл не записан', async () => {
      k.api.writeStackFileContents.mockRejectedValue(down());
      untouched(await core());
    });
    it('хук upgrade_pre отказал', async () => {
      registry.get('test-upd')!.hooks = { upgrade_pre: relative(registry.dirOf('test-upd'), resolve(import.meta.dirname, '../../test/fixtures/hooks/exit3.ts')) };
      untouched(await core());
    });
    it('отказ самого деплоя: контейнер мог запуститься с новой версией, решение остаётся за администратором', async () => {
      k.api.deployStack.mockRejectedValue(down());
      const { result } = await core();
      expect(result).toBe('needs_restore');
      expect(readPins(db)).toHaveLength(1);
      expect(windows()).toBe(1);
    });
  });
  it('без успешного бэкапа роль с миграциями не обновляется', async () => {
    const { result, id } = await update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 }, { backup: async () => ({ ok: false, error: 'нет ключа' }) });
    expect(result).toBe('failed');
    expect(nonDeploy('main-core')).toBe(0);
    expect(readPins(db)).toEqual([]);
    expect(proc(id).error).toContain('нет ключа');
    expect(windows()).toBe(0);
  });
  it('стек на контроллере без backup у роли: перед обновлением копия контроллера (scope ctl); сбой копии: стек контроллера не обновляется', async () => {
    const ctl = vi.fn(async () => ({ ok: true, backupId: 9 }) as BackupOutcome);
    const ok = await update({}, { backupController: ctl });
    expect(ok.result).toBe('succeeded');
    expect(ctl).toHaveBeenCalledWith('main', 'admin');
    k.calls.length = 0;
    const bad = await update({ tag: '1.2.0', digest: D2, confirm_unverified: true }, { backupController: async () => ({ ok: false, error: 'нет места' }) });
    expect(bad.result).toBe('partial');
    expect(nonDeploy('main-web')).toBe(0);
    expect(nonDeploy('n2-web')).toBeGreaterThan(0);
    expect(proc(bad.id).error).toContain('нет копии контроллера');
  });
  it('исход неизвестен: обрыв Komodo, откат не делается, окно закрыто', async () => {
    k.api.writeStackFileContents.mockRejectedValue(new Error('socket hang up'));
    const { id, result } = await update();
    expect(result).toBe('unknown');
    expect(proc(id).status).toBe('unknown');
    expect(readPins(db)).toHaveLength(1); // закрепление остаётся до сверки
    expect(nonDeploy('main-web')).toBe(0);
    expect(windows()).toBe(0);
  });
  it('ошибка итогового Update (деплой отвечает 200, а Update success:false) = сбой, откат', async () => {
    // Update с success:false, пока в стеке новая версия; откат проходит
    k.api.deployStack.mockImplementation((async (n: string) => ({ _id: { $oid: 'u' }, status: 'Complete', success: !webFile(n).includes('1.1.0'), logs: [{ stage: 'Compose Up', stderr: 'denied' }] })) as never);
    const { result } = await update({}, {});
    expect(result).toBe('rolled_back');
  });
  it('недоступный сервер пропускается, остальные обновляются: итог частичный', async () => {
    k.api.listServers.mockResolvedValue([{ id: 'x', name: 'n2', info: { state: 'NotOk' } }] as never);
    const { id, result } = await update();
    expect(result).toBe('partial');
    expect(webFile('main-web')).toContain('1.1.0');
    expect(webFile('n2-web')).toContain('1.0.0'); // недоступный сервер не тронут
    expect(proc(id).error).toContain('n2-web');
    expect(JSON.parse(proc(id).details).warnings[0]).toContain('n2');
    expect(readPins(db)).toHaveLength(1);
  });
  it('хуки upgrade_pre и upgrade_post вызываются только при наличии в манифесте', async () => {
    await update();
    // по одной процедуре выкатки на стек; у модуля нет upgrade_*: шагов-хуков нет
    expect(db.prepare("SELECT COUNT(*) AS n FROM procedures WHERE kind = 'update.deploy'").get()).toMatchObject({ n: 2 });
    expect(k.api.executeTerminal).toHaveBeenCalled();
  });
  it('успешное обновление снимает пометку «Последний отказ» автообновления', async () => {
    setSetting(db, 'updates.auto_refusal.test-upd', '{}');
    expect((await update()).result).toBe('succeeded');
    expect(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'updates.auto_refusal.test-upd'").get()).toMatchObject({ n: 0 });
  });
  it('снятие закрепления возвращает images.lock той же процедурой', async () => {
    await update();
    const d = deps();
    const plan = await planUpdate(d, { module: 'test-upd', image: 'example/web' });
    expect(plan).toMatchObject({ unpin: true, to: { tag: '1.0.0', digest: OLD_WEB } });
    expect(await startUpdate(d, plan, 'admin').done).toBe('succeeded');
    expect(readPins(db)).toEqual([]);
    expect(webFile('main-web')).toContain(`1.0.0@${OLD_WEB}`);
  });
  it('успешная смена версии, в том числе автообновлением, создаёт одну ревизию со снимком', async () => {
    const rows = () => db.prepare("SELECT author, topology, versions FROM revisions WHERE summary LIKE 'Обновления: test-upd%'").all() as { author: string; topology: string; versions: string }[];
    expect((await update()).result).toBe('succeeded');
    expect(rows()).toHaveLength(1);
    expect(JSON.parse(rows()[0].versions).modules['test-upd']['example/web'].tag).toBe('1.1.0');
    expect(JSON.parse(rows()[0].topology).version).toBe(1);
  });
  it('исход неизвестен, а закрепление осталось: ревизия всё равно пишется', async () => {
    k.api.deployStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await update()).result).toBe('unknown');
    expect(db.prepare("SELECT summary FROM revisions WHERE versions IS NOT NULL AND summary NOT LIKE 'Применено%'").all()).toHaveLength(1);
  });
  it('повторный запуск того же модуля во время обновления отклоняется', async () => {
    const d = deps();
    const plan = await planUpdate(d, { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 });
    const a = startUpdate(d, plan, 'admin');
    expect(() => startUpdate(d, plan, 'admin')).toThrow(/уже обновляется/);
    await a.done;
  });
  it('применение, закончившееся во время обновления, не затирается снимком обновления', async () => {
    const revisions = () => db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE 'Применено%'").get();
    const before = revisions();
    const t1 = topo();
    t1.domains.controller = 'after-apply.example.com';
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockImplementationOnce(async (...a: Parameters<typeof deploy>) => {
      setApplied(t1); // применение черновика закончилось, пока идёт выкатка обновления
      return deploy(...a);
    });
    const { result } = await update();
    expect(result).toBe('succeeded');
    const applied = JSON.parse((db.prepare("SELECT body FROM drafts WHERE id = 'applied'").get() as { body: string }).body) as Topology;
    expect(applied.domains.controller).toBe('after-apply.example.com');
    expect(revisions()).toEqual(before);
    expect(notified('config.applied')).toEqual([]);
  });
  it('обновление не начинается во время применения, применение во время обновления 409', async () => {
    const d = deps();
    const plan = await planUpdate(d, { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 });
    applyLock.running = true;
    try {
      expect(() => startUpdate(d, plan, 'admin')).toThrow(UpdateRefusal);
    } finally {
      applyLock.running = false;
    }
    const app = Fastify();
    registerPlan(app, db, registry, () => k.api as never);
    let release!: () => void;
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockImplementationOnce(async (...x: Parameters<typeof deploy>) => {
      await new Promise<void>((r) => (release = r));
      return deploy(...x);
    });
    const a = startUpdate(d, plan, 'admin');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(anyUpdating()).toBe(true);
    const res = await app.inject({ method: 'POST', url: '/api/apply', payload: { hash: 'x' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'busy', message: expect.stringContaining('обновление модуля') });
    release();
    await a.done;
    expect(anyUpdating()).toBe(false);
    await app.close();
  });
});

describe('автообновление', () => {
  const seed = (tag: string, verified: number, auto = true) => {
    setApplied(topo({ auto_update: auto }));
    db.prepare("INSERT OR REPLACE INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'web', 'example/web', '1.0.0', ?, ?, ?, ?, 'x')").run(OLD_WEB, tag, D1, verified);
  };
  it('ставит проверенную версию от имени auto-update, один раз на тег', async () => {
    seed('1.1.0', 1);
    const d = { ...deps(), client: async () => k.api as never };
    await runAutoUpdates(d);
    expect(webFile('main-web')).toContain('1.1.0');
    expect(db.prepare("SELECT author FROM procedures WHERE kind = 'module.update'").get()).toMatchObject({ author: 'auto-update' });
    await runAutoUpdates(d);
    expect(db.prepare("SELECT COUNT(*) AS n FROM procedures WHERE kind = 'module.update'").get()).toMatchObject({ n: 1 });
  });
  it('временный отказ (идёт применение, нет ключа): повтор на следующий день, цикл не прерывается', async () => {
    seed('1.1.0', 1);
    const d = { ...deps(), client: async () => k.api as never };
    applyLock.running = true;
    try { await runAutoUpdates(d); } finally { applyLock.running = false; }
    await runAutoUpdates({ ...d, client: async () => { throw new Error('нет ключа'); } });
    expect(JSON.parse(getSetting(db, refusalKey('test-upd'))!)).toMatchObject({ code: 'error', message: 'нет ключа' });
    expect(webFile('main-web')).not.toContain('1.1.0');
    await runAutoUpdates(d);
    expect(webFile('main-web')).toContain('1.1.0');
  });
  const seedBoth = () => {
    seed('1.1.0', 1);
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'core', 'ghcr.io/example/core', 'v1.0.0', 'x', 'v1.1.0', ?, 1, 'x')").run(D2);
  };
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM procedures WHERE kind = 'module.update'").get() as { n: number }).n;
  it('модуль, ждущий решения по миграции, не меняется', async () => {
    seedBoth();
    const id = startProcedure(db, 'module.update', 'auto-update', { module: 'test-upd', needs_restore: true });
    finishProcedure(db, id, 'failed');
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(count()).toBe(1);
  });
  it('итог не succeeded: остальные образы модуля в этом цикле не трогаются', async () => {
    seedBoth();
    // падает любой новый образ: какой из двух пойдёт первым, тест не задаёт
    terminal(() => webFile('main-core').includes('v1.1.0') || webFile('main-web').includes('1.1.0'));
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(count()).toBe(1);
  });
  it('непроверенную версию не берёт никогда, и без auto_update не берёт', async () => {
    seed('1.2.0', 0);
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedures').get()).toMatchObject({ n: 0 });
    seed('1.1.0', 1, false);
    await runAutoUpdates({ ...deps(), client: async () => k.api as never });
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedures').get()).toMatchObject({ n: 0 });
  });
});

describe('API', () => {
  async function app(over: Partial<UpdateDeps> = {}) {
    const a = Fastify();
    a.addHook('onRequest', async (req) => { Object.assign(req, { session: { username: 'admin', jwt: 'j', checkedAt: 0 } }); });
    registerUpdates(a, { ...deps(over), clientFor: () => k.api as never });
    await a.ready();
    return a;
  }
  const body = { module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 };
  it('GET: тот же digest под другим тегом (stable = v1.1.0) это «актуально», а не обновление', async () => {
    setApplied(topo());
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'core', 'ghcr.io/example/core', 'v1.0.0', '', 'v1.1.0', ?, 1, 'x')").run('sha256:' + 'b'.repeat(64));
    const r = (await (await app()).inject('/api/updates')).json() as { modules: { roles: { role: string; images: { status: string }[] }[] }[] };
    expect(r.modules[0].roles.find((x) => x.role === 'core')!.images[0].status).toBe('current');
  });
  it('GET: найденная прошлой проверкой версия старее действующей обновлением не предлагается', async () => {
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'web', 'example/web', '0.9.0', ?, '0.9.5', ?, 1, 'x')").run(OLD_WEB, D1);
    const r = (await (await app()).inject({ method: 'GET', url: '/api/updates' })).json() as { modules: { roles: { images: { image: string; status: string }[] }[] }[] };
    expect(r.modules[0].roles.flatMap((x) => x.images).find((i) => i.image === 'example/web')!.status).toBe('current');
  });
  it('GET: образ роли, не размещённой ни на одном сервере, получает статус «не используется»', async () => {
    const t = topo();
    t.servers = [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'web'] }];
    setApplied(t);
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'core', 'ghcr.io/example/core', 'v1.0.0', '', 'v1.1.0', ?, 1, 'x')").run('sha256:' + 'b'.repeat(64));
    const r = (await (await app()).inject('/api/updates')).json() as { modules: { roles: { role: string; images: { status: string }[] }[] }[] };
    expect(r.modules[0].roles.find((x) => x.role === 'core')!.images[0].status).toBe('unused');
  });
  it('GET: у модуля без автообновления прежняя пометка отказа снимается, с автообновлением остаётся', async () => {
    setSetting(db, 'updates.auto_refusal.test-upd', JSON.stringify({ code: 'x' }));
    setApplied(topo({ auto_update: true }));
    const on = (await (await app()).inject('/api/updates')).json() as { modules: { auto_refusal: unknown }[] };
    expect(on.modules[0].auto_refusal).toMatchObject({ code: 'x' });
    setApplied(topo({ auto_update: false }));
    const off = (await (await app()).inject('/api/updates')).json() as { modules: { auto_refusal: unknown }[] };
    expect(off.modules[0].auto_refusal).toBeNull();
  });
  it('GET: роли, проверена ли версия, признак миграций и риска автообновления', async () => {
    setApplied(topo({ auto_update: true }));
    db.prepare("INSERT INTO versions (module, role, image, current_tag, current_digest, available_tag, available_digest, verified, checked_at) VALUES ('test-upd', 'core', 'ghcr.io/example/core', 'v1.0.0', ?, 'v1.1.0', ?, 1, 'x')").run(D2, D2);
    type Role = { role: string; migrates_on_start: boolean; auto_update_risk: boolean; images: { status: string; verified: boolean }[] };
    const r = (await (await app()).inject('/api/updates')).json() as { modules: { roles: Role[] }[] };
    const roles = r.modules[0].roles;
    expect(roles.find((x) => x.role === 'core')).toMatchObject({ migrates_on_start: true, auto_update_risk: true, images: [{ status: 'update_available', verified: true }] });
    expect(roles.find((x) => x.role === 'web')).toMatchObject({ auto_update_risk: false, images: [{ status: 'unknown' }] });
  });
  it('POST: план без confirm, запуск только с hash и подтверждением', async () => {
    const a = await app();
    const plan = (await a.inject({ method: 'POST', url: '/api/updates', payload: body })).json() as { plan: { hash: string } };
    expect(plan.plan.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(readPins(db)).toEqual([]);
    expect((await a.inject({ method: 'POST', url: '/api/updates', payload: { ...body, confirm: true } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: '/api/updates', payload: { ...body, confirm: true, hash: 'x' } })).statusCode).toBe(409);
    const run = await a.inject({ method: 'POST', url: '/api/updates', payload: { ...body, confirm: true, hash: plan.plan.hash } });
    expect(run.statusCode).toBe(202);
    expect(run.json()).toHaveProperty('procedure_id');
    await vi.waitFor(() => expect(readPins(db)).toHaveLength(1));
    await vi.waitFor(() => expect(proc(run.json().procedure_id).status).toBe('succeeded'));
  });
  it('POST: непроверенная версия 422 без флага', async () => {
    const r = await (await app()).inject({ method: 'POST', url: '/api/updates', payload: { ...body, tag: '1.2.0' } });
    expect(r.statusCode).toBe(422);
    expect(r.json()).toMatchObject({ error: 'unverified' });
  });
  it('DELETE pins: план, затем выкатка по confirm', async () => {
    setPin(db, { module: 'test-upd', role: 'web', image: 'example/web', tag: '1.1.0', digest: D1, verified: true, author: 'a' });
    const a = await app();
    const id = readPins(db)[0].id;
    const plan = (await a.inject({ method: 'DELETE', url: `/api/updates/pins/${id}` })).json() as { plan: { hash: string; unpin: boolean } };
    expect(plan.plan.unpin).toBe(true);
    expect((await a.inject({ method: 'DELETE', url: `/api/updates/pins/${id}?confirm=true&hash=${plan.plan.hash}` })).statusCode).toBe(202);
    expect((await a.inject({ method: 'DELETE', url: '/api/updates/pins/999' })).statusCode).toBe(404);
  });
  describe('rollback', () => {
    const failed = async (backup?: UpdateDeps['backup']) => {
      // новый образ core в цикле падений, прежний работает
      terminal((cmd) => cmd.includes("'core'") && webFile('main-core').includes('v1.1.0'));
      return (await update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 }, backup ? { backup } : {})).id;
    };
    /** Подмена restore: как startRestore, процедура восстановления в журнале, finish вызывается после «восстановления». */
    const restoreMock = (log: string[] = [], over: { fail?: boolean } = {}) => vi.fn(async (a: RollbackRestore) => {
      const id = startProcedure(db, 'backup.restore', a.author);
      const done = (async () => {
        log.push(`restore pins=${readPins(db).length} core=${webFile('main-core').includes('v1.1.0') ? 'new' : 'old'}`);
        const r = over.fail ? { ok: false, detail: 'pg_restore' } : await a.finish();
        finishProcedure(db, id, r.ok ? 'succeeded' : 'failed', r.ok ? undefined : r.detail);
      })();
      return { procedure_id: id, done };
    });
    const post = (a: Awaited<ReturnType<typeof app>>, id: number, payload: object = { confirm_restore: true }) => a.inject({ method: 'POST', url: `/api/updates/${id}/rollback`, payload });
    const details = (id: number) => JSON.parse(proc(id).details) as { needs_restore: boolean; rollback?: { procedure_id: number }; backup_ids: Record<string, number> };

    it('без функции восстановления 501, прежний digest не возвращается', async () => {
      const id = await failed();
      expect((await post(await app(), id)).statusCode).toBe(501);
      expect(readPins(db)).toHaveLength(1);
    });
    it('нужно отдельное подтверждение; отказ restore (замок, нет роли) до запуска оставляет pin и needs_restore', async () => {
      const id = await failed();
      const restore = restoreMock();
      const a = await app({ restore });
      expect((await post(a, id, {})).statusCode).toBe(400);
      expect(restore).not.toHaveBeenCalled();
      const refused = await app({ restore: async () => { throw new BackupError('сервер занят'); } });
      expect((await post(refused, id)).statusCode).toBe(409);
      expect(readPins(db)).toHaveLength(1);
      expect(details(id)).toMatchObject({ needs_restore: true });
      expect(details(id).rollback).toBeUndefined();
    });
    it('успех: сначала восстановление при новом pin и новом образе, затем прежний образ; needs_restore и окно снимаются после успеха', async () => {
      const id = await failed(async (s) => ({ ok: true, backupId: s === 'main' ? 42 : 43 }));
      expect(details(id).backup_ids).toEqual({ main: 42 });
      // устаревший снимок: после отката версии отличаются от него
      addRevision(db, 'admin', 'старый снимок', {}, { topology: topo(), versions: { modules: {}, adopted: {} } });
      const log: string[] = [];
      const restore = restoreMock(log);
      const a = await app({ restore });
      const r = await post(a, id);
      expect(r.statusCode).toBe(202);
      expect(restore).toHaveBeenCalledWith(expect.objectContaining({ backupId: 42, author: 'admin', roles: ['test-upd.core'] }));
      await vi.waitFor(() => expect(details(id).needs_restore).toBe(false));
      expect(log).toEqual(['restore pins=1 core=new']); // восстановление шло до смены pin и до выкатки старого образа
      expect(webFile('main-core')).toContain('core:v1.0.0@');
      expect(readPins(db)).toEqual([]);
      expect(windows()).toBe(0);
      expect(details(id).rollback?.procedure_id).toBe(r.json().procedure_id);
      expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE '%откат test-upd выполнен' AND versions LIKE '%v1.0.0%'").get()).toEqual({ n: 1 });
    });
    it('сбой отката: needs_restore, окно и pin остаются, причина видна в списке; повтор разрешён', async () => {
      const id = await failed();
      const a = await app({ restore: restoreMock([], { fail: true }) });
      expect((await post(a, id)).statusCode).toBe(202);
      await vi.waitFor(() => expect(db.prepare("SELECT status FROM procedures WHERE kind = 'backup.restore'").get()).toEqual({ status: 'failed' }));
      await new Promise((r) => setTimeout(r, 10));
      expect(details(id).needs_restore).toBe(true);
      expect(windows()).toBe(1);
      expect(readPins(db)).toHaveLength(1);
      const list = (await a.inject('/api/updates')).json() as { modules: { last_update: { rollback: { status: string; error: string } } }[] };
      expect(list.modules[0].last_update.rollback).toMatchObject({ status: 'failed', error: 'pg_restore' });
      expect((await post(a, id)).statusCode).toBe(202);
    });
    it('needs_restore у предпоследней процедуры: она в pending, хотя последняя процедура модуля завершена иначе', async () => {
      const id = await failed();
      const later = startProcedure(db, 'module.update', 'auto-update', { module: 'test-upd', result: 'failed' });
      finishProcedure(db, later, 'failed', 'позже');
      const a = await app({ restore: restoreMock([]) });
      const m = ((await a.inject('/api/updates')).json() as { modules: { last_update: { id: number }; pending: { id: number }[] }[] }).modules[0];
      expect(m.last_update.id).toBe(later);
      expect(m.pending.map((x) => x.id)).toEqual([id]);
    });
    it('повторный rollback при идущем откате 409', async () => {
      const id = await failed();
      const gate: { release?: () => void } = {};
      const restore = vi.fn(async () => {
        const pid = startProcedure(db, 'backup.restore', 'admin');
        return { procedure_id: pid, done: new Promise<void>((res) => { gate.release = res; }) };
      });
      const a = await app({ restore });
      expect((await post(a, id)).statusCode).toBe(202);
      const again = await post(a, id);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: 'rollback_running' });
      expect(restore).toHaveBeenCalledTimes(1);
      gate.release?.();
    });
    it('есть другой стек на новой версии: pin после отката остаётся', async () => {
      const id = await failed();
      const a = await app();
      const det = JSON.parse(proc(id).details) as { stacks: { stack: string; server: string; state: string }[]; module: string; image: string; before_pin: null };
      expect(a).toBeDefined();
      expect(await rollbackDeploy(deps(), { module: det.module, image: det.image, before: null, st: { stack: 'main-core', server: 'main', role: 'core' }, outcomes: [...det.stacks, { stack: 'n2-core', server: 'n2', state: 'updated' }], parent: id, author: 'admin' })).toEqual({ ok: true, detail: '' });
      expect(readPins(db)).toHaveLength(1);
    });
    it('повтор отката после сбоя health: deploy принудительный даже при пустом плане', async () => {
      const id = await failed();
      const det = JSON.parse(proc(id).details) as { stacks: { stack: string; server: string; state: string }[]; module: string; image: string };
      const args = { module: det.module, image: det.image, before: null, st: { stack: 'main-core', server: 'main', role: 'core' }, outcomes: det.stacks, parent: id, author: 'admin' };
      expect((await rollbackDeploy(deps(), args)).ok).toBe(true);
      k.calls.length = 0;
      expect((await rollbackDeploy(deps(), args)).ok).toBe(true); // файлы уже прежние, план без изменений
      expect(k.calls).toContain('deployStack:main-core');
    });
    it('решено вручную: нужно подтверждение, снимает needs_restore и окно, пишет ревизию; повтор 409', async () => {
      const id = await failed();
      const a = await app();
      const res = (payload: object) => a.inject({ method: 'POST', url: `/api/updates/${id}/resolve`, payload });
      expect(windows()).toBe(1);
      expect((await res({})).statusCode).toBe(400);
      expect(details(id).needs_restore).toBe(true);
      // пока решения нет, ревизии с новыми версиями нет
      expect(db.prepare("SELECT summary FROM revisions WHERE versions IS NOT NULL AND summary NOT LIKE 'Применено%'").all()).toHaveLength(0);
      expect((await res({ confirm_resolved: true })).statusCode).toBe(200);
      expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE '%решённое вручную%' AND versions LIKE '%v1.1.0%'").get()).toEqual({ n: 1 });
      expect(details(id).needs_restore).toBe(false);
      expect(windows()).toBe(0);
      expect(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE summary LIKE '%решённое вручную%'").get()).toEqual({ n: 1 });
      expect((await res({ confirm_resolved: true })).statusCode).toBe(409);
    });
    it('у обычной процедуры отката нет', async () => {
      const { id } = await update();
      expect((await post(await app({ restore: restoreMock() }), id)).statusCode).toBe(409);
    });
  });
});

describe('закрепление после частичного успеха (план)', () => {
  const planNow = async (viaUpdate?: string[]) => {
    const t = topo();
    return buildPlan({ topology: t, applied: t, registry, pins: readPins(db), viaUpdate, komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, t, registry)) });
  };
  it('новый стек (в Komodo его ещё нет): предупреждения о закреплении нет', async () => {
    const t = topo();
    const fresh = fakeKomodo();
    const plan = buildPlan({ topology: t, applied: null, registry, pins: [{ module: 'test-upd', image: 'example/web', tag: '1.1.0', digest: D1 }], komodo: await fetchKomodoState(fresh.api as never, orbitStackNames(t, null, registry)) });
    expect(plan.steps.length).toBeGreaterThan(0);
    expect(plan.warnings ?? []).toEqual([]);
  });
  it('стек, откатанный/пропущенный при остающемся pin, получает предупреждение; роль с миграциями опасна', async () => {
    await update({ image: 'ghcr.io/example/core', tag: 'v1.1.0', digest: D2 });
    await update();
    expect((await planNow()).steps).toEqual([]);
    // стек вернули на прежнюю версию (откат или пропуск), pin остался
    k.stacks.get('main-core')!.files.set('docker-compose.yml', renderRole(topo(), registry, 'main', 'core')!.files[0].contents);
    k.stacks.get('n2-web')!.files.set('docker-compose.yml', renderRole(topo(), registry, 'n2', 'web')!.files[0].contents);
    const plan = await planNow();
    expect(plan.warnings).toEqual(expect.arrayContaining([expect.stringContaining('main-core получит версию из закрепления без процедуры обновления (без бэкапа pre_update)'), expect.stringContaining('n2-web получит версию')]));
    expect(plan.warnings?.some((w) => w.includes('main-web'))).toBe(false);
    expect(plan.steps.filter((s) => s.stack === 'main-core' && s.dangerous).length).toBeGreaterThan(0);
    expect(plan.steps.filter((s) => s.stack === 'n2-web').every((s) => !s.dangerous)).toBe(true);
    // процедура обновления сама строит план с pin: предупреждений нет
    expect((await planNow(['main-core', 'main-web', 'n2-web'])).warnings).toBeUndefined();
  });
});

describe('модули контроллера в процедуре обновления', () => {
  const real = loadModules(resolve(import.meta.dirname, '../../../modules'));
  const modules = resolve(import.meta.dirname, '../../../modules');
  it.each([['monitoring-gatus', 'ghcr.io/twin/gatus'], ['ingress-nginx', 'nginx'], ['ingress-caddy', 'caddy']])('%s: источник версий объявлен, образ из images.lock есть в шаблонах по тому же тегу и digest', (id, image) => {
    expect(real.get(id)!.updates!.sources.map((s) => s.image)).toContain(image);
    const lock = readLock(real, id).find((i) => i.image === image)!;
    expect(lock.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const templates = readdirSync(join(modules, id, 'templates')).map((f) => readFileSync(join(modules, id, 'templates', f), 'utf8')).join('\n');
    expect(templates).toContain(`image: ${image}:${lock.tag}@${lock.digest}`);
    expect(real.get(id)!.roles[Object.keys(real.get(id)!.roles)[0]].migrates_on_start).toBeFalsy();
  });
  it('release_prefix: тег релиза nginx release-1.31.0 даёт тег образа 1.31.0', async () => {
    const t = { ...emptyTopology(['198.51.100.7']), servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress'], ingress: 'nginx' as const }], modules: { 'ingress-nginx': {} } };
    setApplied(t as Topology);
    const f = (async (url: string) => {
      if (url.includes('api.github.com')) return new Response(JSON.stringify({ tag_name: 'release-1.31.0' }));
      if (url.includes('/token')) return new Response(JSON.stringify({ token: 'T' }));
      return new Response('', { headers: { 'docker-content-digest': D1 } });
    }) as never;
    await checkVersions({ db, registry: real, log, fetch: f });
    expect(db.prepare("SELECT available_tag FROM versions WHERE module = 'ingress-nginx' AND image = 'nginx'").get()).toEqual({ available_tag: '1.31.0' });
  });
});

describe('релиз Komodo для контроллера', () => {
  const list = (items: object[]) => (async () => new Response(JSON.stringify(items))) as never;
  let rel: { tag_name: string }[];
  beforeEach(() => { rel = [{ tag_name: 'v2.4.0' }, { tag_name: 'v2.3.4' }, { tag_name: 'v2.3.3' }]; });
  it('своя minor: патч новее текущего; иначе самый новый релиз; prerelease, draft и чужие теги пропускаются', async () => {
    expect(await latestControllerRelease(list(rel), 'o/r', '2.3.3')).toBe('v2.3.4');
    expect(await latestControllerRelease(list(rel), 'o/r', '2.3.4')).toBe('v2.4.0');
    const noise = [{ tag_name: 'v2.5.0', prerelease: true }, { tag_name: 'v2.3.9', draft: true }, { tag_name: 'nightly' }, ...rel];
    expect(await latestControllerRelease(list(noise), 'o/r', '2.3.3')).toBe('v2.3.4');
    await expect(latestControllerRelease(list([]), 'o/r', '2.3.3')).rejects.toThrow(/нет опубликованных/);
  });
  it('current не вида X.Y.Z: самый новый релиз, без NaN', async () => {
    for (const cur of ['2.3', '2.3.4-rc1', 'abc', '']) expect(await latestControllerRelease(list(rel), 'o/r', cur)).toBe('v2.4.0');
  });
  it('checkController: предлагается проверенная версия, а не самый свежий релиз; проверенных новее нет: последний релиз; сеть = ошибка', async () => {
    const f = (async (url: string) => {
      if (url.includes('/releases?')) return new Response(JSON.stringify(rel));
      if (url.includes('/token')) return new Response(JSON.stringify({ token: 'T' }));
      return new Response('', { headers: { 'docker-content-digest': D1 } });
    }) as never;
    const row = () => db.prepare("SELECT available_tag, verified, error FROM versions WHERE module = 'controller'").get();
    rel.unshift({ tag_name: 'v2.4.1' });
    await checkController({ db, registry, log }, '2.3.4', f);
    expect(row()).toEqual({ available_tag: '2.4.0', verified: 1, error: null });
    await checkController({ db, registry, log }, '2.4.0', f);
    expect(row()).toEqual({ available_tag: '2.4.1', verified: 0, error: null });
    expect(await checkController({ db, registry, log }, '2.4.0', (async () => { throw new Error('down'); }) as never)).toEqual({ error: true });
    expect(row()).toMatchObject({ available_tag: '2.4.1', error: expect.stringContaining('down') });
  });
  it('checkVersions: текущая версия из GetVersion (Komodo обновлён не через Orbit); не ответил — записанная', async () => {
    const f = (async (url: string) => {
      if (url.includes('/releases?')) return new Response(JSON.stringify(rel));
      if (url.includes('/token')) return new Response(JSON.stringify({ token: 'T' }));
      return new Response('', { headers: { 'docker-content-digest': D1 } });
    }) as never;
    const row = () => db.prepare("SELECT current_tag, available_tag FROM versions WHERE module = 'controller'").get();
    await checkVersions({ db, registry, log, fetch: f, komodoVersion: async () => 'v2.3.3' });
    expect(row()).toEqual({ current_tag: '2.3.3', available_tag: '2.4.0' });
    await checkVersions({ db, registry, log, fetch: f, komodoVersion: async () => { throw new Error('down'); } });
    expect(row()).toEqual({ current_tag: '2.3.3', available_tag: '2.4.0' });
  });
});

describe('источник по тегам и совпадение digest', () => {
  it('latestTag: старший семвер-тег, пре-релизы и нечисловые пропускаются; нет тегов = ошибка', async () => {
    const tags = (names: string[]) => (async () => new Response(JSON.stringify(names.map((name) => ({ name }))))) as never;
    expect(await latestTag(tags(['dev', '7.2.6', '8.0.1', '8.0.0', 'v8.0.1-rc1', '10.0.0']), 'o/r')).toBe('10.0.0');
    await expect(latestTag(tags(['dev']), 'o/r')).rejects.toThrow(/нет семвер-тегов/);
    await expect(latestTag((async () => new Response('', { status: 429 })) as never, 'o/r')).rejects.toBeInstanceOf(RateLimitError);
  });
  it('sameDigest: пустой digest не считается совпадением', () => {
    expect(sameDigest('sha256:a', 'sha256:a')).toBe(true);
    expect(sameDigest('', '')).toBe(false);
    expect(sameDigest('sha256:a', null)).toBe(false);
  });
  it('subscription-page берёт версии из тегов', () => {
    const real = loadModules(resolve(import.meta.dirname, '../../../modules'));
    expect(real.get('remnawave')!.updates!.sources.find((s) => s.image === 'remnawave/subscription-page')!.version_from).toBe('tags');
  });
});
