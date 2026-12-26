// Ротация секретов: порядок «создать, проверить, переключить, отозвать», сбои, повтор, принятая установка, без значений.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakePanel } from '../../../modules/remnawave/test/fake-panel.ts';
import { t1 } from '../../../modules/remnawave/test/topologies.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { readOrbitStacks, runApply } from '../apply/apply.ts';
import { tryLock } from '../backup/run.ts';
import { openDb, type Db } from '../db/index.ts';
import type { RunOptions } from '../hooks/runner.ts';
import { hookSecretAccepted, keepPreviousHookSecret, setHookSecret } from '../incidents/routes.ts';
import { KomodoError } from '../komodo/client.ts';
import { loadModules, type ModuleRegistry } from '../modules/registry.ts';
import { collectMonitoring } from '../monitoring/collect.ts';
import { markRegrant, markRotate, readRegrant, readRoleSecrets, recordRotation } from '../monitoring/role-secrets.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, type Plan } from '../plan/plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { registerSecrets } from './routes.ts';
import { setSetting } from '../setup/index.ts';
import { listSecrets, rotateSecret, type SecretsDeps } from './service.ts';
import { readHookRotation, readRotatedAt, readTokens, tokenCurrent, tokenIssued, tokenReplaced, writeHookRotation } from './state.ts';

/** Хуки remnawave выполняются в этом процессе против панели в памяти; остальные настоящим процессом. */
const panel = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import('../../../modules/remnawave/test/fake-panel.ts').fakePanel>, healthFails: false }));
vi.mock('../hooks/runner.ts', async (load) => {
  const real = await load<typeof import('../hooks/runner.ts')>();
  const { execute } = await import('../../../modules/remnawave/hooks/lib/io.ts');
  const handlers = await import('../../../modules/remnawave/hooks/lib/handlers.ts');
  return {
    ...real,
    runHook: async (file: string, input: import('../hooks/runner.ts').HookInput, o?: RunOptions) => {
      if (input.module !== 'remnawave') return real.runHook(file, input, o);
      if (input.hook === 'health' && panel.healthFails) return { status: 'fail', message: 'не прошла' };
      const r = await execute(handlers[input.hook as 'grant' | 'health'], input, panel.current!.deps);
      if (r.code === 10) throw new real.HookUnknownError('исход неизвестен');
      return JSON.parse(r.out!);
    },
  };
});

const modules = loadModules(resolve(import.meta.dirname, '../../../modules'));
let db: Db;
let dir: string;
let k: ReturnType<typeof fakeKomodo>;
/** Ключи служебного пользователя в Komodo. */
let keys: Set<string>;
let fail: { create?: boolean; probe?: boolean; delete?: boolean };
let issued: number;

const client = () => ({
  ...k.api,
  listUsers: async () => [{ _id: { $oid: 'svc' }, username: 'orbit-service' }],
  createApiKeyForServiceUser: async () => {
    if (fail.create) throw new TypeError('fetch failed');
    const key = `K-new-${++issued}`;
    keys.add(key);
    return { key, secret: `S-new-${issued}` };
  },
  deleteApiKeyForServiceUser: async (key: string) => {
    if (fail.delete) throw new KomodoError('/write', 500, 'no');
    keys.delete(key);
  },
});
const deps = (registry: ModuleRegistry = modules): SecretsDeps => ({
  db,
  config: { secretsDir: dir, komodoUrl: 'https://komodo.test' },
  registry,
  log: { warn: () => {} },
  client: () => client() as never,
  keyClient: () => ({
    listServers: async () => {
      if (fail.probe) throw new KomodoError('/read', 401, 'S-new-1');
      return [];
    },
    listStacks: async () => [],
  }),
});
const setApplied = (t: Topology) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));
const keyFile = () => JSON.parse(readFileSync(join(dir, 'komodo-service.json'), 'utf8')) as { key: string };
const item = async (id: string) => (await listSecrets(deps())).find((x) => x.id === id)!;
const rotate = (id: string, registry?: ModuleRegistry) => rotateSecret(deps(registry), id, 'jwt', 'admin');
/** Всё, что Orbit сохранил или показал, без значений секретов. */
const dump = async () => JSON.stringify([await listSecrets(deps()), ...['settings', 'revisions', 'procedures', 'drafts'].map((t) => db.prepare(`SELECT * FROM ${t}`).all())]);
const lastProc = () => db.prepare('SELECT status, error FROM procedures ORDER BY id DESC').get() as { status: string; error: string | null };

beforeEach(() => {
  db = openDb(':memory:');
  dir = mkdtempSync(join(tmpdir(), 'orbit-secrets-'));
  k = fakeKomodo();
  keys = new Set(['K-old']);
  fail = {};
  issued = 0;
  writeFileSync(join(dir, 'komodo-service.json'), JSON.stringify({ key: 'K-old', secret: 'S-old' }));
  panel.current = fakePanel();
  panel.healthFails = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

describe('ключ служебного пользователя Komodo', () => {
  const ID = 'komodo-service-key';
  it('создать, проверить, записать, отозвать прежний; значений нигде нет', async () => {
    expect(await rotate(ID)).toMatchObject({ status: 'done' });
    expect([...keys]).toEqual(['K-new-1']);
    expect(keyFile().key).toBe('K-new-1');
    expect((await item(ID)).rotated_at).toBeTruthy();
    expect(await dump()).not.toMatch(/S-new|S-old|K-new|K-old/);
  });
  it('проверка не прошла: прежний действует, новый удалён', async () => {
    fail.probe = true;
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'rotate_failed' });
    expect([...keys]).toEqual(['K-old']);
    expect(keyFile().key).toBe('K-old');
    expect(await dump()).not.toMatch(/S-new/);
  });
  it('создание без ответа: исход неизвестен, прежний действует', async () => {
    fail.create = true;
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'outcome_unknown' });
    expect(lastProc().status).toBe('unknown');
    expect(keyFile().key).toBe('K-old');
  });
  it('прежний не удалился: виден в списке, повтор доудаляет', async () => {
    fail.delete = true;
    expect(await rotate(ID)).toMatchObject({ status: 'incomplete' });
    expect((await item(ID)).pending).toContain('Не удалено прежних ключей: 1');
    fail.delete = false;
    expect(await rotate(ID)).toMatchObject({ status: 'done' });
    expect([...keys]).toEqual(['K-new-2']);
    expect((await item(ID)).pending).toBeNull();
  });
  it('обрыв до записи файла: повтор удаляет непринятый ключ, а не действующий', async () => {
    keys.add('K-lost');
    writeFileSync(join(dir, 'komodo-old-keys.json'), JSON.stringify(['K-lost', 'K-old']));
    await rotate(ID);
    expect([...keys]).toEqual(['K-new-1']);
  });

  it('В4: идёт бэкап или восстановление: отказ busy; во время ротации замок сервера занят', async () => {
    setApplied(singleServer());
    const unlock = tryLock('main')!;
    await expect(rotate(ID)).rejects.toMatchObject({ code: 409, error: 'busy' });
    expect(keyFile().key).toBe('K-old');
    unlock();
    const c = client();
    let during: unknown = 'не вызван';
    await rotateSecret({ ...deps(), client: () => ({ ...c, listUsers: async () => ((during = tryLock('main')), c.listUsers()) }) as never }, ID, 'jwt', 'admin');
    expect(during).toBeNull();
    const free = tryLock('main');
    expect(free).toBeTruthy();
    free!();
  });
  it('нечитаемый файл ключа: из списка на удаление ничего не удаляется', async () => {
    keys.add('K-x');
    writeFileSync(join(dir, 'komodo-old-keys.json'), JSON.stringify(['K-x']));
    writeFileSync(join(dir, 'komodo-service.json'), '{');
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'unavailable' });
    expect(keys.has('K-x')).toBe(true);
  });
  it('создание без ответа: сообщение называет возможный лишний ключ', async () => {
    fail.create = true;
    await expect(rotate(ID)).rejects.toMatchObject({ message: expect.stringMatching(/ключ "orbit-[0-9a-f]{8}"/) });
  });
});

describe('приёмник событий Komodo', () => {
  const ID = 'ORBIT_HOOK_KOMODO';
  const hash = () => (db.prepare("SELECT sha256 FROM hook_secrets WHERE source = 'komodo'").get() as { sha256: string }).sha256;
  beforeEach(() => {
    k.variables.set(ID, 'old-hook-value');
    setHookSecret(db, 'komodo', 'old-hook-value');
  });
  it('новое значение в Variable и в хеше', async () => {
    const before = hash();
    await rotate(ID);
    expect(hash()).not.toBe(before);
    expect(k.variables.get(ID)).not.toBe('old-hook-value');
    expect(await dump()).not.toContain(k.variables.get(ID));
  });
  it('запись не прошла: прежний принимается; применилась без ответа: сверка', async () => {
    const before = hash();
    k.api.updateVariableValue.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'outcome_unknown' });
    expect(hookSecretAccepted(db, 'komodo', 'old-hook-value')).toBe(true);
    k.api.updateVariableValue.mockImplementationOnce(async (p) => {
      k.variables.set(p.name, p.value);
      throw new TypeError('fetch failed');
    });
    expect(await rotate(ID)).toMatchObject({ status: 'done' });
    expect(hash()).not.toBe(before);
    expect(hookSecretAccepted(db, 'komodo', 'old-hook-value')).toBe(false);
  });
  it('много неудач подряд не вытесняют действующее; удачное чтение чистит прежние', async () => {
    for (let i = 0; i < 7; i++) {
      k.api.updateVariableValue.mockImplementationOnce(async () => {
        k.api.getVariable.mockRejectedValueOnce(new TypeError('fetch failed'));
        throw new TypeError('fetch failed');
      });
      await expect(rotate(ID)).rejects.toMatchObject({ error: 'outcome_unknown' });
    }
    expect(hookSecretAccepted(db, 'komodo', 'old-hook-value')).toBe(true);
    expect((await item(ID)).pending).toContain('Прежний секрет ещё принимается');
    // запись не прошла, чтение удалось: действует прочитанное, лишних не остаётся
    k.api.updateVariableValue.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(rotate(ID)).rejects.toThrow();
    expect(hookSecretAccepted(db, 'komodo', 'old-hook-value')).toBe(true);
    expect((await item(ID)).pending).toBeNull();
  });
  it('В8: контрольное чтение не удалось: исход неизвестен, принимаются оба', async () => {
    // запись проходит, падает только чтение после неё
    k.api.updateVariableValue.mockImplementationOnce(async (p) => {
      k.variables.set(p.name, p.value);
      k.api.getVariable.mockRejectedValueOnce(new TypeError('fetch failed'));
    });
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'outcome_unknown', message: expect.not.stringContaining('прежнее действует') });
    expect(lastProc().status).toBe('unknown');
    expect(hookSecretAccepted(db, 'komodo', 'old-hook-value')).toBe(true);
    expect(hookSecretAccepted(db, 'komodo', k.variables.get(ID)!)).toBe(true);
  });
});

describe('API-токен панели', () => {
  const ID = 'REMNAWAVE_API_TOKEN';
  const token = () => k.variables.get(ID)!;
  beforeEach(() => {
    setApplied(t1());
    panel.current!.state.admins.push({ username: 'orbit-admin', password: 'Pw-1' });
    panel.current!.state.tokens.set('old-token', ['system:read']);
    panel.current!.state.tokenInfo.set('old-token', { uuid: 'u-old', name: 'orbit-2026-01-01-10-00-00' });
    k.variables.set('REMNAWAVE_ADMIN_PASSWORD', 'Pw-1');
    k.variables.set(ID, 'old-token');
    tokenIssued(db, ID, { id: 'u-old', name: 'orbit-2026-01-01-10-00-00' });
    tokenCurrent(db, ID, 'u-old');
  });
  it('выпуск, проверка health на новом, отзыв прежнего', async () => {
    expect(await rotate(ID)).toMatchObject({ status: 'done' });
    expect(token()).not.toBe('old-token');
    expect(panel.current!.state.tokens.has('old-token')).toBe(false);
    expect(panel.current!.state.tokens.has(token())).toBe(true);
    const calls = panel.current!.calls.map((c) => `${c.method} ${c.path}`);
    expect(calls.indexOf('POST /api/tokens')).toBeLessThan(calls.indexOf('DELETE /api/tokens/u-old'));
    expect(await dump()).not.toContain(token());
  });
  it('проверка не прошла: прежний возвращён, новый удалён', async () => {
    panel.healthFails = true;
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'rotate_failed' });
    expect(token()).toBe('old-token');
    expect([...panel.current!.state.tokens.keys()]).toEqual(['old-token']);
  });
  it('прежний без uuid: напоминание одно, по именам не ищем, неудачный перевыпуск его не стирает', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'secrets.tokens'").run();
    const note = 'Прежний токен выпустил не этот Orbit';
    expect(await rotate(ID)).toMatchObject({ status: 'done', message: expect.stringContaining(note) });
    expect(panel.current!.state.tokens.has('old-token')).toBe(true);
    expect((await item(ID)).pending).toContain(note);
    panel.healthFails = true;
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'rotate_failed' });
    expect((await item(ID)).pending).toContain(note);
    panel.healthFails = false;
    expect(await rotate(ID)).toMatchObject({ status: 'done', message: expect.not.stringContaining(note) });
    expect((await item(ID)).pending).toBeNull();
  });
  it('падение во время проверки не теряет напоминание о чужом токене', async () => {
    db.prepare("DELETE FROM settings WHERE key = 'secrets.tokens'").run();
    panel.healthFails = true;
    // новый записан, а вернуть прежний не вышло
    k.api.updateVariableValue.mockImplementationOnce(k.api.updateVariableValue.getMockImplementation()!).mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(rotate(ID)).rejects.toThrow();
    panel.healthFails = false;
    expect(await rotate(ID)).toMatchObject({ status: 'done' });
    expect((await item(ID)).pending).toContain('Прежний токен выпустил не этот Orbit');
  });
  it('выпуск без ответа называет окончание имени возможного лишнего токена', async () => {
    panel.current!.state.tokenCreateFails = true;
    await expect(rotate(ID)).rejects.toMatchObject({ message: expect.stringMatching(/на "-r[0-9a-z]+"/) });
  });
  it('замки: токену панели нужен только её сервер, пометкам плана никакой', async () => {
    const unlock = tryLock('main')!;
    try {
      await expect(rotate(ID)).rejects.toMatchObject({ error: 'busy' });
      expect(await rotate('REMNAWAVE_SUB_API_TOKEN')).toMatchObject({ status: 'planned' });
    } finally {
      unlock();
    }
    const other = tryLock('elsewhere')!;
    try {
      expect(await rotate(ID)).toMatchObject({ status: 'done' });
    } finally {
      other();
    }
  });
  it('идёт импорт: перевыпуск отклонён', async () => {
    setSetting(db, 'import.state', '{}');
    await expect(rotate(ID)).rejects.toMatchObject({ code: 409, error: 'busy' });
    expect(token()).toBe('old-token');
  });
  it('Б3: токен выпущен фоном после восстановления, health на новом не прошёл: рабочий не потерян', async () => {
    panel.current!.state.tokens.set('bg-token', ['system:read']);
    panel.current!.state.tokenInfo.set('bg-token', { uuid: 'u-bg', name: 'orbit-2026-03-03-10-00-00' });
    await recordRotation(db, dir, { server: 'main', module: 'remnawave', role: 'panel', key: 'API_TOKEN' }, 'bg-token');
    panel.healthFails = true;
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'rotate_failed' });
    expect(token()).toBe('bg-token');
    expect((await readRoleSecrets(dir, 'main', 'remnawave', 'panel'))?.API_TOKEN).toBe('bg-token');
    expect(panel.current!.state.tokens.has('bg-token')).toBe(true);
  });
  it('В3: прежний не отозвался: статус и список говорят об этом, повтор отзывает', async () => {
    const real = panel.current!.deps.fetch;
    panel.current!.deps.fetch = (async (url: string, init?: RequestInit) => (init?.method === 'DELETE' ? new Response(null, { status: 500 }) : real(url, init))) as typeof real;
    expect(await rotate(ID)).toMatchObject({ status: 'incomplete' });
    expect((await item(ID)).pending).toContain('Не отозвано прежних токенов: 1');
    panel.current!.deps.fetch = real;
    expect(await rotate(ID)).toMatchObject({ status: 'done' });
    expect((await item(ID)).pending).toBeNull();
    expect([...panel.current!.state.tokens.keys()]).toEqual([token()]);
  });
  it('выпуск без ответа и сбой записи: прежний действует, повтор без осиротевших', async () => {
    panel.current!.state.tokenCreateFails = true;
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'outcome_unknown' });
    panel.current!.state.tokenCreateFails = false;
    k.api.updateVariableValue.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'outcome_unknown' });
    expect(token()).toBe('old-token');
    expect(panel.current!.state.tokens.has('old-token')).toBe(true);
    await rotate(ID);
    expect([...panel.current!.state.tokens.keys()]).toEqual([token()]);
  });
  it('принятая панель: отказ с причиной, в панель ничего не идёт', async () => {
    const t = t1();
    t.servers[0].adopted = [{ project: 'remnawave', run_directory: '/opt/remnawave', roles: { panel: {} } }] as never;
    setApplied(t);
    expect((await item(ID)).reason).toContain('Принятая установка');
    await expect(rotate(ID)).rejects.toMatchObject({ error: 'unavailable' });
    await expect(rotate('REMNAWAVE_SUB_API_TOKEN')).rejects.toMatchObject({ error: 'unavailable' });
    expect(panel.current!.calls).toEqual([]);
  });
  it('список: кнопки, процедуры; маршрут требует подтверждения', async () => {
    const list = await listSecrets(deps());
    expect(list.find((x) => x.id === 'REMNAWAVE_APP_SECRET')).toMatchObject({ method: 'procedure' });
    expect(list.find((x) => x.id === 'KOMODO_JWT_SECRET')).toMatchObject({ method: 'procedure' });
    expect(list.filter((x) => x.method === 'button').map((x) => x.id)).toEqual(expect.arrayContaining([ID, 'REMNAWAVE_SUB_API_TOKEN', 'komodo-service-key', 'ORBIT_HOOK_KOMODO', 'export-git-key']));
    expect(Object.fromEntries(list.map((x) => [x.id, x.apply]))).toMatchObject({ [ID]: 'now', REMNAWAVE_SUB_API_TOKEN: 'plan', 'komodo-service-key': 'now', ORBIT_HOOK_KOMODO: 'now' });
    expect(list.filter((x) => x.method === 'procedure' || x.id === 'export-git-key').every((x) => !('apply' in x))).toBe(true);
    const app = Fastify();
    app.addHook('onRequest', async (r) => void (r.session = { username: 'admin', jwt: 'jwt', checkedAt: 0 }));
    registerSecrets(app, deps());
    const res = await app.inject({ method: 'POST', url: `/api/secrets/${ID}/rotate`, payload: {} });
    expect(res.json()).toMatchObject({ error: 'confirm_dangerous' });
    expect(token()).toBe('old-token');
    await app.close();
  });
  it('секрет своего модуля (страница подписки): план выпускает grant, перезапускает, отзывает последним', async () => {
    const t = t1();
    const id = 'REMNAWAVE_SUB_API_TOKEN';
    markRotate(db, id, 'r1');
    const p = buildPlan({ topology: t, applied: t, registry: modules, regrant: readRegrant(db), komodo: { stacks: {}, variables: [id] } });
    const ids = p.steps.map((s) => s.id);
    const grant = ids.indexOf('main-subscription-page:hook:grant:SUB_API_TOKEN');
    expect(grant).toBeGreaterThanOrEqual(0);
    expect(grant).toBeLessThan(ids.indexOf('main-subscription-page:stack.deploy'));
    expect(ids.at(-1)).toBe('main-subscription-page:hook:revoke:SUB_API_TOKEN');
    expect(p.steps[grant].data).toMatchObject({ role: 'panel', rotate: 'r1' });
  });
});

describe('секрет потребителя через план (roles.regrant)', () => {
  const registry = fixtureRegistry();
  const VAR = 'TEST_CONSUMER_API_TOKEN';
  const t = (() => {
    const x = singleServer();
    x.servers[0].roles.push('test-consumer');
    x.modules['test-consumer'] = {};
    return x;
  })();
  const planOf = async (applied: Topology | null = t): Promise<Plan> =>
    buildPlan({ topology: t, applied, registry, orbitStacks: readOrbitStacks(db), regrant: readRegrant(db), komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, t, registry, readOrbitStacks(db))) });
  const run = (plan: Plan) => runApply({ db, client: k.api as never, registry, topology: t, applied: t, plan, replan: async () => plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 } });
  const revoke = 'main-test-consumer:hook:revoke:API_TOKEN';
  beforeEach(async () => {
    expect(await run(await planOf(null))).toBe('succeeded');
    setApplied(t);
    markRotate(db, VAR, 'r1');
  });

  it('grant, деплой, отзыв; пометка снята и время записано', async () => {
    const p = await planOf();
    expect(p.steps.at(-1)!.id).toBe(revoke);
    expect(p.steps.at(-1)!.data).toMatchObject({ revoke: true, retry: true }); // В1: шаг отзыва мягкий
    expect(p.steps.find((s) => s.id === 'main-test-consumer:stack.deploy')!.summary).toContain('по запросу');
    expect(await run(p)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([]);
    expect(readRotatedAt(db)[VAR]).toBeTruthy();
    expect((await planOf()).steps).toEqual([]);
  });
  it('В6: потребитель постороннего модуля в списке; роль убрана: оставшиеся токены видны', async () => {
    const list = async () => listSecrets(deps(registry));
    expect((await list()).find((x) => x.id === VAR)).toMatchObject({ method: 'button', available: true, title: 'Ключ API_TOKEN роли test-consumer.test-consumer' });
    setApplied(singleServer());
    expect((await list()).find((x) => x.id === VAR)).toMatchObject({ method: 'procedure', pending: expect.stringContaining('orbit-test-consumer') });
  });
  it('В7: модуль без grant_rotation не получает rotate, кнопки нет', async () => {
    const plain = fixtureRegistry();
    delete plain.get('test-panel')!.grant_rotation;
    const p = buildPlan({ topology: t, applied: t, registry: plain, orbitStacks: readOrbitStacks(db), regrant: readRegrant(db), komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, t, plain, readOrbitStacks(db))) });
    expect(p.steps.find((s) => s.data?.hook === 'grant')!.data).not.toHaveProperty('rotate');
    expect(p.steps.some((s) => s.data?.revoke)).toBe(false);
    expect((await listSecrets(deps(plain))).find((x) => x.id === VAR)).toMatchObject({ method: 'procedure', available: false });
  });
  it('обычный grant не снимает напоминание о чужом токене', async () => {
    tokenReplaced(db, VAR, true);
    markRegrant(db, [VAR]);
    expect(await run(await planOf())).toBe('succeeded');
    expect(readTokens(db)[VAR].foreign).toBe(true);
  });
  it('сбой деплоя: прежний не отзывается; повтор перезапускает и отзывает', async () => {
    k.api.deployStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await run(await planOf())).toBe('unknown');
    expect(readRegrant(db)).toEqual([{ variable: VAR, phase: 'deploy', rotate: 'r1' }]);
    expect(readRotatedAt(db)[VAR]).toBeUndefined();
    expect(await run(await planOf())).toBe('succeeded');
    expect(readRegrant(db)).toEqual([]);
  });
  it('проверка потребителя не ok: отзыв отложен до удачной', async () => {
    const p = await planOf();
    db.prepare("INSERT OR REPLACE INTO health_state (stack, status, message, updated_at) VALUES ('main-test-consumer', 'degraded', null, 'x')").run();
    expect(await run(p)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([{ variable: VAR, phase: 'revoke', rotate: 'r1' }]);
    db.prepare("DELETE FROM health_state WHERE stack = 'main-test-consumer'").run();
    const next = await planOf();
    expect(next.steps.map((s) => s.id)).toEqual([revoke]);
    expect(await run(next)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([]);
  });
});

describe('секрет приёмника Gatus', () => {
  const VAR = 'MONITORING_GATUS_HOOK_GATUS';
  const t: Topology = {
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'monitoring'] }],
    modules: { 'monitoring-gatus': { config: {} } },
    domains: { controller: 'orbit.example.com' },
  };
  const planOf = async (applied: Topology | null = t) => {
    const monitoring = await collectMonitoring({ db, client: k.api as never, registry: modules, topology: t });
    const komodo = await fetchKomodoState(k.api as never, orbitStackNames(t, applied, modules, readOrbitStacks(db)));
    return { plan: buildPlan({ topology: t, applied, registry: modules, komodo, monitoring, orbitStacks: readOrbitStacks(db) }), monitoring };
  };
  const run = ({ plan, monitoring }: Awaited<ReturnType<typeof planOf>>) =>
    runApply({ db, client: k.api as never, registry: modules, topology: t, applied: t, plan, replan: async () => plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring });
  const hash = () => (db.prepare("SELECT sha256 FROM hook_secrets WHERE source = 'gatus'").get() as { sha256: string }).sha256;

  it('прежний принимается до передеплоя Gatus, затем только новый', async () => {
    expect(await run(await planOf(null))).toBe('succeeded');
    setApplied(t);
    const [before, value] = [hash(), k.variables.get(VAR)];
    expect(await rotate(VAR)).toMatchObject({ status: 'planned' });
    k.api.deployStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await run(await planOf())).toBe('unknown');
    expect(k.variables.get(VAR)).not.toBe(value);
    // В5: пока точки не перезапущены, принимаются оба
    expect(hookSecretAccepted(db, 'gatus', value!)).toBe(true);
    expect(hookSecretAccepted(db, 'gatus', k.variables.get(VAR)!)).toBe(true);
    expect((await item(VAR)).pending).toContain('не перезапущены main-monitoring');
    expect(readHookRotation(db)).toBe('deploy');
    const again = await planOf();
    expect(again.plan.steps.some((s) => s.kind === 'monitoring.secrets')).toBe(false);
    expect(await run(again)).toBe('succeeded');
    expect(hash()).not.toBe(before);
    expect(hookSecretAccepted(db, 'gatus', value!)).toBe(false);
    expect(readHookRotation(db)).toBeNull();
    expect((await planOf()).plan.steps).toEqual([]);
    expect(await dump()).not.toContain(k.variables.get(VAR));
  });
  it('приёмник Komodo: незавершённую смену снимает шаг плана', async () => {
    expect(await run(await planOf(null))).toBe('succeeded');
    setApplied(t);
    const current = k.variables.get('ORBIT_HOOK_KOMODO')!;
    // действующий хеш верный, но в списке прежних остался чужой (исход записи был неизвестен)
    setHookSecret(db, 'komodo', 'lost-value');
    keepPreviousHookSecret(db, 'komodo');
    setHookSecret(db, 'komodo', current);
    const next = await planOf();
    expect(next.plan.steps.map((s) => s.kind)).toContain('monitoring.secrets');
    expect(await run(next)).toBe('succeeded');
    expect(hookSecretAccepted(db, 'komodo', current)).toBe(true);
    expect(hookSecretAccepted(db, 'komodo', 'lost-value')).toBe(false);
    expect((await planOf()).plan.steps).toEqual([]);
  });
  it('неудачные записи секрета Gatus не вытесняют действующий', async () => {
    expect(await run(await planOf(null))).toBe('succeeded');
    setApplied(t);
    const value = k.variables.get(VAR)!;
    await rotate(VAR);
    for (let i = 0; i < 7; i++) {
      const next = await planOf();
      k.api.updateVariableValue.mockImplementationOnce(async () => {
        k.api.getVariable.mockRejectedValueOnce(new TypeError('fetch failed'));
        throw new TypeError('fetch failed');
      });
      expect(await run(next)).not.toBe('succeeded');
    }
    expect(hookSecretAccepted(db, 'gatus', value)).toBe(true);
    expect((await item(VAR)).pending).toBeTruthy();
  });
  it('Б1: фоновый прогон (Variables маской) не переключает хеш и ничего не отмечает', async () => {
    expect(await run(await planOf(null))).toBe('succeeded');
    const value = k.variables.get(VAR)!;
    writeHookRotation(db, 'deploy');
    const masked = { ...k.api, getVariable: async (name: string) => ({ name, value: '##############' }) };
    const plan = { steps: [], hash: '' };
    await runApply({ db, client: masked as never, registry: modules, topology: t, applied: t, plan, replan: async () => plan, author: 'restore', procedure: 1, emit: () => {}, roleSecretsDir: dir, recordApplied: false });
    expect(hookSecretAccepted(db, 'gatus', value)).toBe(true);
    expect(hookSecretAccepted(db, 'gatus', '##############')).toBe(false);
    expect(readHookRotation(db)).toBe('deploy');
    expect(readRotatedAt(db)[VAR]).toBeUndefined();
  });
});
