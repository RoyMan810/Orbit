import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { singleServer } from '../../test/topology-fixtures.ts';
import type { Topology } from '../topology/types.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
  adminAllow: ['198.51.100.7'],
};

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const setDraft = async (t: Topology) => { const r = await send('PUT', '/api/draft', t); expect(r.statusCode, r.body).toBe(200); };
const getPlan = async () => (await send('GET', '/api/plan')).json() as { steps: { server?: string; id: string; kind: string; stack: string; summary: string; dangerous: boolean; diff?: string; restarts: string[] }[]; hash: string };
const proc = (id: number) => db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(id) as { status: string; error: string | null };
const waitDone = async (id: number) => {
  await vi.waitFor(() => expect(proc(id).status).not.toBe('running'), { timeout: 5000 });
  return proc(id);
};
/** Подтверждает увиденный план и ждёт конца применения. */
const applyNow = async (confirm = false) => {
  const plan = await getPlan();
  const res = await send('POST', '/api/apply', { hash: plan.hash, confirm_dangerous: confirm });
  if (res.statusCode !== 200) return { res, plan, status: 'rejected', error: null as string | null };
  return { res, plan, ...(await waitDone(res.json().procedure_id)) };
};

const start = async (cfg = config) => {
  k = fakeKomodo();
  const komodo = komodoStub();
  db = openDb(':memory:');
  app = await buildApp(cfg, db, komodo as never, () => k.api as never);
  const login = await loginCookie(app);
  cookie = login;
};
beforeEach(() => start());
afterEach(() => app.close());

describe('план T1', () => {
  it('перезагрузка ingress сорвалась: повтор не пустой и не «успешный», после успеха план пуст', async () => {
    await setDraft(singleServer());
    const terminal = k.api.executeTerminal.getMockImplementation()!;
    let broken = true;
    k.api.executeTerminal.mockImplementation(async (...a: Parameters<typeof terminal>) => (broken && /reload/.test(String(a[1])) ? { lines: ['nginx: bad'], exitCode: 1 } : terminal(...a)));
    expect((await applyNow(true)).status).toBe('failed');
    const mine = async () => (await getPlan()).steps.filter((s) => s.stack === 'main-ingress').map((s) => s.kind);
    expect(await mine()).toEqual(['stack.deploy', 'reload']);
    broken = false;
    expect(await applyNow(true)).toMatchObject({ status: 'succeeded' });
    expect(await mine()).toEqual([]);
  });

  it('первое развёртывание: порядок, install перед секретом, значения секретов в плане нет', async () => {
    await setDraft(singleServer());
    const plan = await getPlan();
    const ids = plan.steps.map((s) => s.id);
    expect(ids.indexOf('main-test-panel:hook:install')).toBeLessThan(ids.indexOf('main-test-panel:variable.create:TEST_PANEL_APP_SECRET'));
    expect(ids.indexOf('main-test-panel:stack.deploy')).toBeLessThan(ids.indexOf('main-test-sub:stack.create'));
    // ingress сервера встаёт перед первым wire/health (wire панели), остальной порядок прежний
    expect(ids.indexOf('main-test-panel:stack.deploy')).toBeLessThan(ids.indexOf('main-ingress:stack.create'));
    expect(ids.indexOf('main-ingress:stack.create')).toBeLessThan(ids.indexOf('main-test-panel:hook:health'));
    expect(plan.steps.filter((s) => s.kind === 'stack.create').map((s) => s.stack)).toEqual(['main-test-panel', 'main-ingress', 'main-test-sub']);
    expect(plan.steps.find((s) => s.id === 'main-test-panel:file.write:docker-compose.yml')?.diff).toContain('+secret: [[TEST_PANEL_APP_SECRET]]');
    expect(JSON.stringify(plan)).not.toContain('generated-secret');
    expect(plan.steps.some((s) => s.dangerous)).toBe(false); // создание ничего не перезапускает
    expect(plan.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('применение, затем повтор: пустой план', async () => {
    await setDraft(singleServer());
    const r = await applyNow();
    expect(r.status).toBe('succeeded');
    // значение секрета выдал хук install и ушло в Variable
    expect(k.variables.get('TEST_PANEL_APP_SECRET')).toBe('generated-secret');
    expect(k.variables.has('UNDECLARED')).toBe(false);
    expect((await getPlan()).steps).toEqual([]);
    const applied = db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get();
    expect(applied).toBeTruthy();
    expect(db.prepare('SELECT summary FROM revisions').all().length).toBe(1);
    const events = await send('GET', `/api/procedures/${1}/events`);
    expect(events.body).toContain('"state":"done"');
    expect(events.body).toContain('"type":"done","status":"succeeded"');
  });

  it('изменение домена: file.write с diff, deploy опасной роли, reload ingress', async () => {
    await setDraft(singleServer());
    await applyNow();
    const t = singleServer();
    t.domains.panel = 'p2.example.com';
    await setDraft(t);
    const plan = await getPlan();
    expect(plan.steps.map((s) => s.id)).toEqual([
      'main-test-panel:file.write:docker-compose.yml',
      'main-test-panel:stack.deploy',
      'main-ingress:file.write:conf.d/sites.conf',
      'main-ingress:reload',
      'main-test-panel:hook:health', // health роли после ingress сервера
    ]);
    expect(plan.steps[0].diff).toContain('-domain: panel.example.com\n+domain: p2.example.com');
    expect(plan.steps[1]).toMatchObject({ dangerous: true, restarts: ['main-test-panel'] });
    // без отдельного подтверждения 400
    const noConfirm = await send('POST', '/api/apply', { hash: plan.hash });
    expect(noConfirm.statusCode).toBe(400);
    const ok = await send('POST', '/api/apply', { hash: plan.hash, confirm_dangerous: true });
    expect((await waitDone(ok.json().procedure_id)).status).toBe('succeeded');
    expect((k.api.executeTerminal.mock.calls as unknown as string[][])[0][1]).toBe(
      "cd '/opt/ingress-test' && docker compose -p 'ingress-test' exec -T 'nginx' sh -c 'nginx -t && nginx -s reload'",
    );
    expect((await getPlan()).steps).toEqual([]);
  });

  it('прошлый health не ok: повторная проверка в плане, после ok план пуст; роль убрана: записи нет', async () => {
    await setDraft(singleServer());
    await applyNow();
    expect((await getPlan()).steps).toEqual([]);
    db.prepare("UPDATE health_state SET status = 'fail', message = 'заглушки' WHERE stack = 'main-test-panel'").run();
    const plan = await getPlan();
    expect(plan.steps.map((s) => s.id)).toEqual(['main-test-panel:hook:health']);
    expect(plan.steps[0].summary).toContain('Повторить проверку роли');
    expect(plan.steps[0].summary).toContain('прошлый результат fail (заглушки)');
    db.prepare("UPDATE health_state SET status = 'degraded' WHERE stack = 'main-test-panel'").run();
    expect((await getPlan()).steps.map((s) => s.id)).toEqual(['main-test-panel:hook:health']);
    expect((await applyNow()).status).toBe('succeeded');
    expect((await getPlan()).steps).toEqual([]);
    // роль убрана из топологии: шаг не появляется, запись очищается
    db.prepare("UPDATE health_state SET status = 'unknown' WHERE stack = 'main-test-panel'").run();
    const t = singleServer();
    t.servers[0].roles = ['controller', 'ingress'];
    delete t.modules['test-sub'];
    delete t.modules['test-panel'];
    await setDraft(t);
    expect((await getPlan()).steps.some((s) => s.id === 'main-test-panel:hook:health')).toBe(false);
    await applyNow(true);
    expect(db.prepare("SELECT 1 FROM health_state WHERE stack = 'main-test-panel'").get()).toBeUndefined();
  });

  it('правка мимо Orbit попадает в план (план строится от фактического состояния)', async () => {
    await setDraft(singleServer());
    await applyNow();
    k.stacks.get('main-ingress')!.files.set('conf.d/sites.conf', '# вручную');
    const plan = await getPlan();
    expect(plan.steps.map((s) => s.id)).toEqual(['main-ingress:file.write:conf.d/sites.conf', 'main-ingress:reload']);
  });

  it('удаление роли: stack.remove опасный; чужие стеки не трогаются', async () => {
    await setDraft(singleServer());
    await applyNow();
    k.stacks.set('foreign', { config: {}, files: new Map() });
    const t = singleServer();
    t.servers[0].roles = ['controller', 'ingress', 'test-panel'];
    delete t.modules['test-sub'];
    await setDraft(t);
    const plan = await getPlan();
    const rm = plan.steps.find((s) => s.kind === 'stack.remove')!;
    expect(rm).toMatchObject({ id: 'main-test-sub:stack.remove', dangerous: true });
    expect(plan.steps.filter((s) => s.kind === 'stack.remove')).toHaveLength(1);
    expect((await applyNow()).res.statusCode).toBe(400);
    const r = await applyNow(true);
    expect(r.status).toBe('succeeded');
    expect(k.stacks.has('main-test-sub')).toBe(false);
    expect(k.stacks.has('foreign')).toBe(true);
    expect(k.calls).toContain('destroyStack:main-test-sub');
  });
});

describe('CR-18: значения проверяются снова перед применением', () => {
  const withRegion = (region: string) => {
    const t = singleServer();
    t.servers.push({ id: 'd', address: '203.0.113.30', roles: ['ingress', 'dummy-web'], ingress: 'test' });
    t.modules['test-dummy'] = { config: { title: 't', region } };
    t.domains.dummy = 'dummy.example.com';
    return t;
  };
  it('значение вне списка options: 400 option_invalid, процедура не создаётся', async () => {
    await setDraft(withRegion('asia'));
    const plan = await getPlan();
    const res = await send('POST', '/api/apply', { hash: plan.hash, confirm_dangerous: true });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'option_invalid', message: expect.stringContaining('region="asia"') });
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedures').get()).toEqual({ n: 0 });
  });
  it('уже применённое значение вне списка (панель перенесена и пуста): предупреждение, применение идёт', async () => {
    await setDraft(withRegion('asia'));
    const now = new Date().toISOString();
    const body = (db.prepare("SELECT body FROM drafts WHERE id = 'topology'").get() as { body: string }).body;
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 't', ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body").run(body, now);
    const t = withRegion('asia');
    t.modules['test-dummy']!.config!.title = 't2';
    await setDraft(t);
    const r = await applyNow(true);
    expect(r.res.statusCode).toBe(200);
    expect(r.status).toBe('succeeded');
  });
  it('значение из списка проходит', async () => {
    await setDraft(withRegion('eu'));
    expect((await applyNow(true)).status).toBe('succeeded');
  });

  it('прошлое применение оборвалось на wire (стек уже развёрнут): план повторяет wire, затем health', async () => {
    await setDraft(withRegion('eu'));
    expect((await applyNow(true)).status).toBe('succeeded');
    const stack = db.prepare("SELECT stack FROM health_state WHERE stack LIKE '%dummy-web'").get() as { stack: string };
    db.prepare("UPDATE health_state SET status = 'unknown', message = 'проверка не завершена' WHERE stack = ?").run(stack.stack);
    const plan = await getPlan();
    expect(plan.steps.map((x) => x.id)).toEqual([`${stack.stack}:hook:wire`, `${stack.stack}:hook:health`]);
    expect(plan.steps[0].summary).toContain('Повторить хук wire');
    expect((await applyNow()).status).toBe('succeeded');
    expect((await getPlan()).steps).toEqual([]);
  });
});

describe('защита применения', () => {
  it('устаревший хеш: 409', async () => {
    await setDraft(singleServer());
    const { hash } = await getPlan();
    const t = singleServer();
    t.domains.panel = 'other.example.com';
    await setDraft(t);
    const res = await send('POST', '/api/apply', { hash });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('plan_stale');
  });

  it('ошибки валидации черновика: 409 с issues', async () => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('topology', ?, 'a', 'x')").run(
      JSON.stringify({ ...singleServer(), servers: [{ id: 'main', roles: ['nope'] }] }),
    );
    const res = await send('GET', '/api/plan');
    expect(res.statusCode).toBe(409);
    expect(res.json().issues.length).toBeGreaterThan(0);
  });

  it('одновременно одно применение: 409', async () => {
    await setDraft(singleServer());
    const { hash } = await getPlan();
    let release!: () => void;
    k.api.createStack.mockImplementationOnce(() => new Promise<void>((r) => (release = r)));
    const first = await send('POST', '/api/apply', { hash });
    expect(first.statusCode).toBe(200);
    const second = await send('POST', '/api/apply', { hash });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe('apply_running');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await waitDone(first.json().procedure_id);
  });
});

describe('сбои', () => {
  it('сетевой сбой посреди применения: unknown, остальные шаги не выполнены; повтор завершает', async () => {
    await setDraft(singleServer());
    k.api.deployStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    const r = await applyNow();
    expect(r.status).toBe('unknown');
    expect(r.error).toContain('main-test-panel:stack.deploy');
    expect(k.stacks.has('main-test-sub')).toBe(false);
    expect(db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get()).toBeUndefined();
    const again = await applyNow();
    expect(again.status).toBe('succeeded');
    expect((await getPlan()).steps).toEqual([]);
  });

  it('504 на UpdateStack/CreateStack при применившемся запросе: сверка подтверждает шаг', async () => {
    await setDraft(singleServer());
    k.api.createStack.mockImplementationOnce(async (name: string, config: object) => {
      k.stacks.set(name, { config: { ...config, environment: `${(config as { environment: string }).environment}\n` }, files: new Map() });
      throw new KomodoError('/write', 504, 'gateway timeout');
    });
    expect((await applyNow()).status).toBe('succeeded');
  });

  it('504 без применения: unknown', async () => {
    await setDraft(singleServer());
    k.api.createStack.mockRejectedValueOnce(new KomodoError('/write', 504, 'gateway timeout'));
    expect((await applyNow()).status).toBe('unknown');
  });

  it('Update с success:false: failed с текстом лога', async () => {
    await setDraft(singleServer());
    k.api.deployStack.mockResolvedValueOnce({ status: 'Complete', success: false, logs: [{ stage: 'Compose Up', stderr: 'no space left' }] } as never);
    const r = await applyNow();
    expect(r.status).toBe('failed');
    expect(r.error).toContain('no space left');
  });

  it('отказ Komodo (500): failed', async () => {
    await setDraft(singleServer());
    k.api.createStack.mockRejectedValueOnce(new KomodoError('/write', 500, 'bad'));
    expect((await applyNow()).status).toBe('failed');
  });

  it('Komodo недоступен при построении плана: 502', async () => {
    k.api.listStacks.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await send('GET', '/api/plan')).statusCode).toBe(502);
  });
});

describe('GET /api/modules/:id/options', () => {
  it('значения от хука options', async () => {
    const res = await send('GET', '/api/modules/test-dummy/options?role=dummy-web&server=main');
    expect(res.json()).toEqual({ options: { region: ['eu', 'us'] } });
  });
  it('degraded: сообщение хука доходит до ответа', async () => {
    const res = await send('GET', '/api/modules/test-dummy/options?role=dummy-web&server=degraded-srv');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ options: { region: ['eu', 'us'] }, message: 'панель недоступна' });
  });
  it('модуль без хука: пусто; неизвестный модуль: 404', async () => {
    expect((await send('GET', '/api/modules/test-sub/options')).json()).toEqual({ options: {} });
    expect((await send('GET', '/api/modules/none/options')).statusCode).toBe(404);
  });
});

describe('GET /api/links/service-user-options', () => {
  it('роли panel с хуком options нет: пустой список', async () => {
    await setDraft(singleServer());
    expect((await send('GET', '/api/links/service-user-options')).json()).toEqual({ service_user: [] });
  });
});

describe('ревью пакета B', () => {
  const sitesPath = 'conf.d/sites.conf';
  const changeDomain = () => {
    const t = singleServer();
    t.domains.panel = 'p2.example.com';
    return t;
  };

  it('I1: nginx -t упал после file.write: прежнее содержимое возвращено, процедура failed с текстом nginx', async () => {
    await setDraft(singleServer());
    await applyNow();
    const before = k.stacks.get('main-ingress')!.files.get(sitesPath);
    await setDraft(changeDomain());
    k.api.executeTerminal.mockResolvedValueOnce({ lines: ['nginx: [emerg] unknown directive'], exitCode: 1 });
    const r = await applyNow(true);
    expect(r.status).toBe('failed');
    expect(r.error).toContain('[emerg] unknown directive');
    expect(r.error).toContain(sitesPath);
    expect(k.stacks.get('main-ingress')!.files.get(sitesPath)).toBe(before);
  });

  it('I2: deploy оборвался после file.write: файл уже на месте, но следующий план содержит stack.deploy', async () => {
    await setDraft(singleServer());
    await applyNow();
    await setDraft(changeDomain());
    k.api.deployStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await applyNow(true)).status).toBe('unknown');
    const ids = (await getPlan()).steps.map((s) => s.id);
    expect(ids).not.toContain('main-test-panel:file.write:docker-compose.yml');
    expect(ids).toContain('main-test-panel:stack.deploy');
  });

  it('сбой обычной выкатки (изменился файл, без force): failed с текстом compose', async () => {
    await setDraft(singleServer());
    await applyNow();
    await setDraft(changeDomain());
    k.api.deployStack.mockResolvedValueOnce({ status: 'Complete', success: false, logs: [{ stage: 'Compose Up', stderr: 'no space left' }] } as never);
    const r = await applyNow(true);
    expect(r.status).toBe('failed');
    expect(r.error).toContain('no space left');
  });

  it('on_change: restart: служба перезапускается до деплоя; после обрыва перезапуск остаётся в плане', async () => {
    const dir = mkdtempSync(`${config.modulesDir}-tmp-`); // рядом с фикстурами: хуки импортируют код по относительным путям
    try {
      cpSync(config.modulesDir, dir, { recursive: true });
      const yaml = join(dir, 'ingress-test/module.yaml');
      writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('on_change: reload', 'on_change: restart, services: [nginx]'));
      await app.close();
      await start({ ...config, modulesDir: dir });
      await setDraft(singleServer());
      await applyNow();
      expect(k.api.restartStack).not.toHaveBeenCalled(); // первый запуск
      await setDraft(changeDomain());
      k.api.restartStack.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect((await applyNow(true)).status).toBe('unknown');
      expect((await getPlan()).steps.find((s) => s.id === 'main-ingress:stack.deploy')?.restarts).toEqual(['nginx']);
      k.calls.length = 0;
      expect((await applyNow(true)).status).toBe('succeeded');
      expect(k.api.restartStack).toHaveBeenLastCalledWith('main-ingress', ['nginx']);
      expect(k.calls.indexOf('restartStack:main-ingress')).toBeLessThan(k.calls.indexOf('deployStack:main-ingress'));
      expect((await getPlan()).steps).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('I3: смена модуля ingress: один опасный ingress.switch вместо remove и create (T5)', async () => {
    await setDraft(singleServer());
    await applyNow();
    const t = singleServer();
    t.servers[0].ingress = 'test2';
    await setDraft(t);
    const steps = (await getPlan()).steps.filter((s) => s.stack === 'main-ingress');
    expect(steps[0]).toMatchObject({ id: 'main-ingress:ingress.switch', dangerous: true });
    expect(steps.some((s) => ['stack.remove', 'stack.create', 'stack.update'].includes(s.kind))).toBe(false);
  });

  it('I5: общий секрет двух ролей: одна Variable, значение от первой роли', async () => {
    const t = singleServer();
    t.servers[0].roles.push('twin-a', 'twin-b');
    t.modules['test-twin'] = {};
    await setDraft(t);
    const plan = await getPlan();
    expect(plan.steps.filter((s) => s.id.includes('TWIN')).map((s) => s.id)).toEqual(['main-twin-a:variable.create:TEST_TWIN_SHARED']);
    expect((await applyNow()).status).toBe('succeeded');
    expect(k.variables.get('TEST_TWIN_SHARED')).toBe('from-twin-a');
    expect(k.api.createVariable.mock.calls.filter((c) => (c[0] as { name: string }).name === 'TEST_TWIN_SHARED')).toHaveLength(1);
  });

  it('I6: выданный install секрет не попадает в procedures.error, details, SSE', async () => {
    await setDraft(singleServer());
    k.api.createStack.mockRejectedValueOnce(new KomodoError('/write', 500, 'cannot use token generated-secret'));
    const r = await applyNow();
    expect(r.status).toBe('failed');
    expect(r.error).toContain('cannot use token ***');
    const row = db.prepare('SELECT details, error FROM procedures').get() as { details: string; error: string };
    expect(JSON.stringify(row)).not.toContain('generated-secret');
    const events = await send('GET', '/api/procedures/1/events');
    expect(events.body).not.toContain('generated-secret');
  });

  it('I8: частичное применение: созданный стек учтён и удаляется, если роль убрана из черновика', async () => {
    await setDraft(singleServer());
    k.api.createStack.mockImplementation(async (name: string, config: object) => {
      if (name === 'main-test-sub') throw new KomodoError('/write', 500, 'bad');
      k.stacks.set(name, { config: { ...config, environment: `${(config as { environment: string }).environment}\n` }, files: new Map() });
    });
    expect((await applyNow()).status).toBe('failed');
    expect(JSON.parse((db.prepare("SELECT body FROM drafts WHERE id = 'orbit_stacks'").get() as { body: string }).body)).toEqual(['main-ingress', 'main-test-panel']);
    const t = singleServer();
    t.servers[0].roles = ['controller', 'ingress'];
    t.modules = {};
    await setDraft(t);
    const rm = (await getPlan()).steps.find((s) => s.id === 'main-test-panel:stack.remove');
    expect(rm).toMatchObject({ dangerous: true });
  });

  it('m5: пустой план: ревизия и процедура не создаются', async () => {
    await setDraft(singleServer());
    await applyNow();
    const plan = await getPlan();
    const res = await send('POST', '/api/apply', { hash: plan.hash });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ procedure_id: null, nothing_to_apply: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM procedures').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM revisions').get()).toEqual({ n: 1 });
  });

  it('m7: опасный шаг без confirm_dangerous: 400', async () => {
    await setDraft(singleServer());
    await applyNow();
    await setDraft(changeDomain());
    const plan = await getPlan();
    expect(plan.steps.some((s) => s.dangerous)).toBe(true);
    const res = await send('POST', '/api/apply', { hash: plan.hash });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('confirm_dangerous');
  });
});

describe('T7: принятый запущенный проект, сироты', () => {
  it('deployed_contents null и проект запущен, файлы совпадают: деплоя в плане нет; не запущен: есть', async () => {
    await setDraft(singleServer());
    await applyNow();
    const st = k.stacks.get('main-test-sub')!;
    st.deployed = null;
    st.running = true;
    expect((await getPlan()).steps).toEqual([]);
    st.running = false;
    expect((await getPlan()).steps.map((s) => s.id)).toEqual(['main-test-sub:file.write:docker-compose.yml', 'main-test-sub:stack.deploy']);
  });

  it('сирота: шаг удаления несёт id сервера Orbit, а не server_id Komodo', async () => {
    await setDraft(singleServer());
    await applyNow();
    const names = JSON.parse((db.prepare("SELECT body FROM drafts WHERE id = 'orbit_stacks'").get() as { body: string }).body) as string[];
    db.prepare("UPDATE drafts SET body = ? WHERE id = 'orbit_stacks'").run(JSON.stringify([...names, 'main-ghost']));
    k.stacks.set('main-ghost', { config: { server_id: '65f0c0ffee' }, files: new Map() });
    const rm = (await getPlan()).steps.find((s) => s.id === 'main-ghost:stack.remove')!;
    expect(rm.server).toBe('main');
  });
});
