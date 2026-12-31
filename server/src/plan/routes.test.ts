import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { applyLock } from '../apply/apply.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { singleServer, tenServers, twoServers } from '../../test/topology-fixtures.ts';
import { textProblems } from '../../test/message-check.ts';
import type { Topology } from '../topology/types.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
};

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
const send = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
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

describe('план: всё на одном сервере', () => {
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

describe('значения проверяются снова перед применением', () => {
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

describe('GET /api/links/found', () => {
  const LINK = { from: 'main', to: null, address: 'exit.example.com', outbound: 'vless', bridge_port: 10444, exact: false };
  let dir = '';
  /** Приложение с размещённой ролью, у которой есть link_options и хук options с данным телом. */
  const withHook = async (body: string) => {
    dir = mkdtempSync(`${config.modulesDir}-tmp-`);
    cpSync(config.modulesDir, dir, { recursive: true });
    const yaml = join(dir, 'test-dummy/module.yaml');
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace('description: Тестовая веб-роль', '$&\n    link_options: true'));
    writeFileSync(join(dir, 'test-dummy/hooks/options.ts'), `let raw = '';\nfor await (const c of process.stdin) raw += c;\nconst input = JSON.parse(raw);\n${body}`);
    await app.close();
    await start({ ...config, modulesDir: dir });
    const t = singleServer();
    t.servers.push({ id: 'web', address: '203.0.113.12', roles: ['dummy-web', 'ingress'], ingress: 'test' });
    t.modules['test-dummy'] = {};
    t.domains.dummy = 'dummy.example.com';
    await setDraft(t);
  };
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });
  const get = () => send('GET', '/api/links/found');

  it('без сессии 401', async () => {
    expect((await app.inject('/api/links/found')).statusCode).toBe(401);
  });

  it('панели в черновике нет: пустой список с сообщением', async () => {
    await setDraft(singleServer());
    const r = (await get()).json();
    expect(r).toEqual({ links: [], message: expect.any(String) });
    expect(textProblems([r], [])).toEqual([]);
  });

  it('запрос links доходит до хука, лишние поля и неверные типы отбрасываются', async () => {
    const good = { ...LINK, to: 'sub', exact: true, service_user: 'cascade' };
    const list = [
      { ...good, privateKey: 'SECRET' }, { ...LINK, service_user: 5 }, null, 'x',
      { ...LINK, from: 1 }, { ...LINK, to: undefined }, { ...LINK, address: null }, { ...LINK, outbound: 'trojan' }, { ...LINK, bridge_port: '10444' }, { ...LINK, bridge_port: 70000 }, { ...LINK, exact: 'yes' },
    ];
    await withHook(`console.log(JSON.stringify({ status: 'degraded', message: input.query, options: { links: ${JSON.stringify(list)}, extra: 'SECRET' } }));`);
    const r = await get();
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ links: [good, LINK], message: 'links' });
  });

  it.each([
    ['status fail', `console.log(JSON.stringify({ status: 'fail', message: 'Панель не отвечает' }));`, 'Панель не отвечает'],
    ['код выхода 1', `console.error('SECRET'); process.exit(1);`, 'Каскады не прочитаны'],
    ['поля links нет', `console.log(JSON.stringify({ status: 'ok', options: {} }));`, 'Каскады не прочитаны'],
  ])('отказ хука (%s): 502, а не пустой список', async (_n, body, message) => {
    await withHook(body);
    const r = await get();
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: 'hook_failed', message: expect.stringContaining(message) });
    expect(r.body).not.toContain('SECRET');
  });
});

describe('сбои и повторы применения', () => {
  const sitesPath = 'conf.d/sites.conf';
  const changeDomain = () => {
    const t = singleServer();
    t.domains.panel = 'p2.example.com';
    return t;
  };

  it('nginx -t упал после file.write: прежнее содержимое возвращено, процедура failed с текстом nginx', async () => {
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

  it('deploy оборвался после file.write: файл уже на месте, но следующий план содержит stack.deploy', async () => {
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

  it('смена модуля ingress: один опасный ingress.switch вместо remove и create', async () => {
    await setDraft(singleServer());
    await applyNow();
    const t = singleServer();
    t.servers[0].ingress = 'test2';
    await setDraft(t);
    const steps = (await getPlan()).steps.filter((s) => s.stack === 'main-ingress');
    expect(steps[0]).toMatchObject({ id: 'main-ingress:ingress.switch', dangerous: true });
    expect(steps.some((s) => ['stack.remove', 'stack.create', 'stack.update'].includes(s.kind))).toBe(false);
  });

  it('общий секрет двух ролей: одна Variable, значение от первой роли', async () => {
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

  it('выданный install секрет не попадает в procedures.error, details, SSE', async () => {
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

  it('частичное применение: созданный стек учтён и удаляется, если роль убрана из черновика', async () => {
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

describe('убрать сервер', () => {
  /** Как у консоли: сервер, его домен и модуль без ролей уходят из черновика. */
  const withoutSub = (t = twoServers()) => {
    t.servers = t.servers.filter((s) => s.id !== 'sub');
    delete t.modules['test-sub'];
    t.domains = { ...t.domains };
    delete t.domains.subscription;
    return t;
  };
  const remove = async (name = 'sub') => {
    const plan = await getPlan();
    const res = await send('POST', '/api/apply', { hash: plan.hash ?? '', confirm_dangerous: true, remove_server: name });
    const id = res.statusCode === 200 ? (res.json().procedure_id as number) : null;
    return { res, plan, id, ...(id === null ? { status: 'rejected', error: null } : await waitDone(id)) };
  };
  const forget = (name = 'sub', body: object = { forget: true }) => send('DELETE', `/api/servers/id-${name}`, { confirm: name, ...body });
  const topology = (id: string) => JSON.parse((db.prepare('SELECT body FROM drafts WHERE id = ?').get(id) as { body: string }).body) as Topology;
  const ids = (id: string) => topology(id).servers.map((s) => s.id);
  const details = (id: number) => JSON.parse((db.prepare('SELECT details FROM procedures WHERE id = ?').get(id) as { details: string }).details) as { remove_server?: object };
  /** Komodo отвечает, что сервер в этом состоянии. */
  const stateOf = (name: string, state: string | undefined) => {
    const list = k.api.listServers.getMockImplementation()!;
    k.api.listServers.mockImplementation(async () => (await list()).map((s) => (s.name === name ? { ...s, info: { state } } : s)));
  };
  const deploy = async (t = twoServers()) => { await setDraft(t); expect((await applyNow(true)).status).toBe('succeeded'); };
  const stops = () => k.calls.filter((c) => c.startsWith('destroyStack'));

  it('успех: запись Komodo удаляется один раз и после последней остановки; итог говорит об агенте', async () => {
    await deploy();
    await setDraft(withoutSub());
    k.calls.length = 0;
    const r = await remove();
    expect(r).toMatchObject({ status: 'succeeded', error: null });
    expect(k.api.deleteServer.mock.calls).toEqual([['id-sub']]);
    expect(stops().sort()).toEqual(['destroyStack:sub-ingress', 'destroyStack:sub-test-sub']);
    expect(k.calls.indexOf('deleteServer:id-sub')).toBeGreaterThan(Math.max(...k.calls.flatMap((c, i) => (/^(destroy|delete)Stack/.test(c) ? [i] : []))));
    expect(details(r.id!).remove_server).toEqual({ id: 'id-sub', name: 'sub' });
    expect(ids('applied')).toEqual(['main']);
    const events = (await send('GET', `/api/procedures/${r.id}/events`)).body;
    expect(events).toMatch(/"type":"done","status":"succeeded","message":"[^"]*Агент Komodo на нём остаётся/);
    expect((await getPlan()).steps).toEqual([]);
  });
  it('без remove_server обычное применение сервер из Komodo не удаляет', async () => {
    await deploy();
    await setDraft(withoutSub());
    expect((await applyNow(true)).status).toBe('succeeded');
    expect(k.api.deleteServer).not.toHaveBeenCalled();
  });
  it.each([
    ['отказ', new KomodoError('/execute', 500, 'bad'), 'failed'],
    ['обрыв', new TypeError('fetch failed'), 'unknown'],
  ])('остановка: %s: запись остаётся, повтор доводит до конца', async (_name, error, status) => {
    await deploy();
    await setDraft(withoutSub());
    k.api.destroyStack.mockRejectedValueOnce(error);
    expect((await remove()).status).toBe(status);
    expect(k.api.deleteServer).not.toHaveBeenCalled();
    expect(ids('applied')).toEqual(['main', 'sub']);
    expect((await remove()).status).toBe('succeeded');
    expect(k.api.deleteServer).toHaveBeenCalledTimes(1);
  });
  it('сервисы остановлены, удаление записи не ответило: unknown; повтор с пустым планом доводит и закрывает прежнюю', async () => {
    await deploy();
    await setDraft(withoutSub());
    k.api.deleteServer.mockRejectedValueOnce(new TypeError('fetch failed'));
    const first = await remove();
    expect(first.status).toBe('unknown');
    expect(first.error).toContain('sub не отключён');
    const again = await remove();
    expect(again.plan.steps).toEqual([]);
    expect(again.status).toBe('succeeded');
    expect(k.api.deleteServer).toHaveBeenCalledTimes(2);
    expect(proc(first.id!).status).toBe('succeeded');
    expect((await remove()).res.statusCode).toBe(404);
  });
  it('ответ потерялся, а запись удалена: сверка подтверждает', async () => {
    await deploy();
    await setDraft(withoutSub());
    const real = k.api.deleteServer.getMockImplementation()!;
    k.api.deleteServer.mockImplementationOnce(async (id: string) => { await real(id); throw new KomodoError('/write', 504, 'timeout'); });
    expect((await remove()).status).toBe('succeeded');
  });
  it('Orbit остановлен после удаления записи: повтор завершает и без неё', async () => {
    await deploy();
    await setDraft(withoutSub());
    k.api.deleteServer.mockRejectedValueOnce(new TypeError('fetch failed'));
    const first = await remove();
    const list = await k.api.listServers();
    k.api.listServers.mockImplementation(async () => list.filter((s) => s.name !== 'sub'));
    expect((await remove()).status).toBe('succeeded');
    expect(k.api.deleteServer).toHaveBeenCalledTimes(1);
    expect(proc(first.id!).status).toBe('succeeded');
  });
  it('сервер ещё в черновике, другие изменения: 409, ничего не тронуто', async () => {
    await deploy();
    k.calls.length = 0;
    expect((await remove()).res.json()).toMatchObject({ error: 'still_in_draft' });
    const changes: ((t: Topology) => void)[] = [
      (t) => { t.domains.panel = 'p2.example.com'; },
      (t) => { t.backups = { schedule: '0 3 * * *' }; },
      (t) => { t.servers[0].address = '203.0.113.99'; },
      (t) => { t.modules['test-dummy'] = {}; },
      (t) => { t.modules['test-sub'] = { auto_update: true }; },
      (t) => { t.firewall.admin_allow_from = []; },
      (t) => { t.servers.push({ id: 'a', roles: [] }); },
    ];
    for (const change of changes) {
      const t = withoutSub();
      change(t);
      await setDraft(t);
      const { res } = await remove();
      expect(res.statusCode, String(change)).toBe(409);
      expect(res.json(), String(change)).toMatchObject({ error: 'other_changes', message: expect.stringContaining('другие изменения') });
    }
    expect(k.api.deleteServer).not.toHaveBeenCalled();
    expect(stops()).toEqual([]);
  });
  it('следы убранного сервера и порядок ролей другими изменениями не считаются', async () => {
    const t = tenServers();
    t.firewall.per_server = { sub: { manage: false } };
    t.links = [{ id: 'l1', kind: 'cascade', from: 'node1', to: 'sub', outbound: 'vless', bridge_port: 8443, expected_exit_ip: '203.0.113.12' }];
    await deploy(t);
    const next = withoutSub(structuredClone(t));
    next.links = [];
    next.firewall.per_server = {};
    next.servers[0].roles.reverse();
    next.modules['test-sub'] = {}; // модуль без ролей может и остаться прежним
    await setDraft(next);
    expect((await remove()).status).toBe('succeeded');
  });
  it('контроллер: 409 в обоих маршрутах, по применённому и по черновику', async () => {
    await setDraft(twoServers());
    expect((await forget('main')).json()).toMatchObject({ error: 'controller' }); // ещё не применено
    await deploy();
    const t = twoServers();
    t.servers[0].roles = ['ingress', 'test-panel'];
    await setDraft(t);
    stateOf('main', 'NotOk');
    for (const res of [(await remove('main')).res, await forget('main'), await forget('main', {})]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'controller' });
    }
    expect(k.api.deleteServer).not.toHaveBeenCalled();
  });
  it('сервер не в сети: 409, а не «успех» без остановки', async () => {
    await deploy();
    await setDraft(withoutSub());
    stateOf('sub', 'NotOk');
    expect((await remove()).res.json()).toMatchObject({ error: 'server_unreachable' });
    expect(k.api.deleteServer).not.toHaveBeenCalled();
    expect(ids('applied')).toEqual(['main', 'sub']);
  });
  it('сервер Orbit из настроек установки: 409, даже если контроллера нет ни в применённом, ни в черновике', async () => {
    await app.close();
    await start({ ...config, controller: { serverName: 'sub', certMode: 'custom' } });
    await deploy();
    await setDraft(withoutSub());
    k.calls.length = 0;
    const { res } = await remove();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'controller' });
    expect(k.api.deleteServer).not.toHaveBeenCalled();
    expect(stops()).toEqual([]);
  });
  /** Сервер переименован в Komodo: id прежний, стеки по-прежнему привязаны к нему. */
  const rename = async (from: string, to: string, state = 'Ok') => {
    const list = await k.api.listServers();
    k.api.listServers.mockImplementation(async () => list.map((s) => (s.name === from ? { ...s, name: to, info: { state } } : s)));
  };
  it.each(['Ok', 'NotOk'])('переименован в Komodo (%s): 409 во всех маршрутах, прежнее имя названо', async (state) => {
    await deploy();
    await rename('sub', 'renamed', state);
    k.calls.length = 0;
    const byId = (body: object) => send('DELETE', '/api/servers/id-sub', { confirm: 'renamed', ...body });
    const answers = [await byId({}), await byId({ forget: true }), (await remove('renamed')).res];
    await setDraft(withoutSub());
    answers.push((await remove('sub')).res);
    for (const res of answers) {
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: 'renamed', message: expect.stringContaining('sub') });
    }
    expect(k.api.deleteServer).not.toHaveBeenCalled();
    expect(stops()).toEqual([]);
    expect(ids('applied')).toEqual(['main', 'sub']);
  });
  it('сервер Orbit переименован в Komodo: тот же запрет', async () => {
    await deploy();
    await rename('main', 'renamed', 'NotOk');
    for (const res of [await send('DELETE', '/api/servers/id-main', { confirm: 'renamed', forget: true }), (await remove('renamed')).res]) expect(res.json()).toMatchObject({ error: 'controller' });
    expect(k.api.deleteServer).not.toHaveBeenCalled();
  });
  it('на место переименованного подключён новый с прежним именем: сервисы чужой записи не останавливаются', async () => {
    await deploy();
    await rename('sub', 'renamed');
    const list = await k.api.listServers();
    k.api.listServers.mockImplementation(async () => [...list, { id: 'id-new', name: 'sub', info: { state: 'Ok' } }]);
    await setDraft(withoutSub());
    expect((await remove('sub')).res.json()).toMatchObject({ error: 'renamed' });
    expect(k.api.deleteServer).not.toHaveBeenCalled();
  });
  it('стек удалён в Komodo вручную, имя осталось в учёте: сервер отключается', async () => {
    await deploy();
    await setDraft(withoutSub());
    expect((await applyNow(true)).status).toBe('succeeded');
    db.prepare("UPDATE drafts SET body = '[\"main-ingress\",\"main-test-panel\",\"sub-test-sub\"]' WHERE id = 'orbit_stacks'").run();
    expect((await getPlan()).steps).toEqual([]);
    // список стеков не получен: удалять нельзя, учёту верим как раньше
    k.api.listStacks.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await forget('sub', {})).json()).toMatchObject({ error: 'has_services' });
    expect((await forget('sub', {})).statusCode).toBe(200);
    expect(k.api.deleteServer).toHaveBeenCalledTimes(1);
  });
  it('список стеков не получен, сервер выглядит ненастроенным: 502, запись цела', async () => {
    await deploy();
    k.api.listStacks.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await forget('node1', {})).statusCode).toBe(502);
    expect(k.api.deleteServer).not.toHaveBeenCalled();
  });
  it('Komodo требует недавнего входа: DELETE отвечает 403, итог процедуры говорит войти снова', async () => {
    const relogin = new KomodoError('/write/DeleteServer', 403, '{"error":"Reauthentication required"}');
    await deploy();
    k.api.deleteServer.mockRejectedValueOnce(relogin);
    const res = await forget('node1', {});
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'relogin_required', message: expect.stringContaining('войдите снова') });
    await setDraft(withoutSub());
    k.api.deleteServer.mockRejectedValueOnce(relogin);
    const r = await remove();
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/^План выполнен, но сервер sub не отключён\. Komodo разрешает .* войдите снова и повторите\.$/);
    expect((await remove()).status).toBe('succeeded');
  });
  it('неизвестный сервер: 404', async () => {
    await deploy();
    expect((await remove('nope')).res.statusCode).toBe(404);
  });
  it('принятая установка: команд остановки нет, стек отвязан до удаления', async () => {
    k.api.executeTerminal.mockImplementation(async () => ({ lines: ['c /web id created started 0 running'], exitCode: 0 }));
    const t = twoServers();
    t.servers[1] = { id: 'sub', address: '203.0.113.12', ingress: 'external', roles: ['test-sub'], adopted: [{ project: 'web', run_directory: '/srv/web', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-sub': { containers: ['web'] } } }] };
    await deploy(t);
    await setDraft(withoutSub(structuredClone(t)));
    k.calls.length = 0;
    expect((await remove()).status).toBe('succeeded');
    expect(stops()).toEqual([]);
    expect(k.calls.indexOf('updateStack:sub-adopted-web')).toBeLessThan(k.calls.indexOf('deleteStack:sub-adopted-web'));
    expect(k.calls).toContain('deleteServer:id-sub');
  });
  it('единственная панель нужна ноде другого сервера: черновик не сохраняется, текст понятен', async () => {
    const t = twoServers();
    t.servers = [{ id: 'main', roles: ['controller', 'ingress'], ingress: 'test' }, { id: 'a', address: '203.0.113.13', roles: ['ingress', 'test-panel'], ingress: 'test' }, t.servers[1]];
    await deploy(t);
    const next = structuredClone(t);
    next.servers.splice(1, 1);
    const res = await send('PUT', '/api/draft', next);
    expect(res.statusCode).toBe(422);
    const errors = (res.json().issues as { severity: string; message: string; hint: string; server?: string }[]).filter((i) => i.severity === 'error');
    expect(errors).toEqual([expect.objectContaining({ message: expect.stringContaining('Не хватает роли'), server: 'sub' })]);
    // «Забыть» отказывает по той же причине: иначе следующий план не построился бы
    stateOf('a', 'NotOk');
    expect((await forget('a')).json()).toMatchObject({ error: 'still_needed', message: expect.stringContaining('Не хватает роли') });
    expect(k.api.deleteServer).not.toHaveBeenCalled();
  });

  describe('забыть', () => {
    /** Без адресов администратора: иначе адрес каждого сервера стоит в списке доступа на контроллере, и план его оттуда уберёт. */
    const open = () => { const t = twoServers(); t.firewall.admin_allow_from = []; return t; };
    it('адрес забытого сервера уходит из доступа к Orbit: шаги только на контроллере', async () => {
      await deploy();
      stateOf('sub', 'NotOk');
      expect((await forget()).statusCode).toBe(200);
      expect((await getPlan()).steps.map((s) => s.id)).toEqual(['main-ingress:file.write:conf.d/sites.conf', 'main-ingress:reload']);
    });
    it.each(['NotOk', 'Disabled'])('%s: нет в черновике и применённом, данных по имени нет, следующий план пуст', async (state) => {
      await deploy(open());
      db.prepare("INSERT INTO unfinished_stacks (stack) VALUES ('sub-test-sub')").run();
      db.prepare("INSERT INTO firewall_apply (server, started_at) VALUES ('sub', 'x'), ('main', 'x')").run();
      db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('adoption.discovered', ?, 'x')").run(JSON.stringify({ sub: {}, main: {} }));
      stateOf('sub', state);
      k.calls.length = 0;
      const res = await forget();
      expect(res.statusCode, res.body).toBe(200);
      expect(ids('topology')).toEqual(['main']);
      expect(ids('applied')).toEqual(['main']);
      expect(topology('applied').domains).not.toHaveProperty('subscription');
      expect(topology('applied').modules).toEqual({ 'test-panel': {} });
      expect(stops()).toEqual([]);
      expect([...k.stacks.keys()].sort()).toEqual(['main-ingress', 'main-test-panel']);
      expect(db.prepare('SELECT stack FROM unfinished_stacks').all()).toEqual([]);
      expect(db.prepare('SELECT server FROM firewall_apply').all()).toEqual([{ server: 'main' }]);
      expect(JSON.stringify(db.prepare("SELECT body AS v FROM drafts UNION ALL SELECT value FROM settings").all())).not.toMatch(/\bsub\b(?!\.example)/);
      expect((await getPlan()).steps).toEqual([]);
    });
    it('сервер ещё нужен другим: исправить черновик, применить, забыть', async () => {
      const t = open();
      t.servers = [{ id: 'main', roles: ['controller', 'ingress'], ingress: 'test' }, { id: 'a', address: '203.0.113.13', roles: ['ingress', 'test-panel'], ingress: 'test' }, t.servers[1]];
      await deploy(t);
      stateOf('a', 'NotOk');
      expect((await forget('a')).json()).toMatchObject({ error: 'still_needed' });
      const next = structuredClone(t);
      next.servers.splice(1, 1);
      next.servers[0].roles.push('test-panel');
      await setDraft(next);
      expect((await forget('a')).json()).toMatchObject({ error: 'still_needed' }); // ещё не применено
      expect((await applyNow(true)).status).toBe('succeeded');
      expect(ids('applied')).toContain('a');
      const res = await forget('a');
      expect(res.statusCode, res.body).toBe(200);
      expect(ids('applied').sort()).toEqual(['main', 'sub']);
      expect(topology('applied').domains.panel).toBe('panel.example.com');
      expect((await getPlan()).steps).toEqual([]);
    });
    it('принятая установка: следующий план не предлагает её снять, привязанный стек не удаляется', async () => {
      k.api.executeTerminal.mockImplementation(async () => ({ lines: ['c /web id created started 0 running'], exitCode: 0 }));
      const t = open();
      t.servers[1] = { id: 'sub', address: '203.0.113.12', ingress: 'external', roles: ['test-sub'], adopted: [{ project: 'web', run_directory: '/srv/web', files: ['docker-compose.yml'], level: 'observe', roles: { 'test-sub': { containers: ['web'] } } }] };
      await deploy(t);
      stateOf('sub', 'NotOk');
      k.api.deleteServer.mockImplementationOnce(async () => {}); // Komodo не отвязал стек
      expect((await forget()).statusCode).toBe(200);
      expect(k.api.deleteStack).not.toHaveBeenCalled();
      expect((await getPlan()).steps).toEqual([]);
    });
    it.each([['Ok', 'has_services'], [undefined, 'state_unknown'], ['Weird', 'state_unknown']])('состояние %s, есть сервисы: 409, и без forget тоже', async (state, error) => {
      await deploy();
      await setDraft(withoutSub()); // решает применённое, а не черновик
      stateOf('sub', state);
      for (const body of [{ forget: true }, {}]) {
        const res = await forget('sub', body);
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ error });
      }
      expect(k.api.deleteServer).not.toHaveBeenCalled();
      expect(ids('applied')).toEqual(['main', 'sub']);
    });
    it('Komodo не ответил: 502; идёт применение: 409; применённое цело', async () => {
      await deploy();
      stateOf('sub', 'NotOk');
      k.api.listServers.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect((await forget()).statusCode).toBe(502);
      applyLock.running = true;
      try { expect((await forget()).json()).toMatchObject({ error: 'busy' }); } finally { applyLock.running = false; }
      expect(ids('applied')).toEqual(['main', 'sub']);
      expect(k.api.deleteServer).not.toHaveBeenCalled();
      expect((await forget()).statusCode).toBe(200);
      expect(applyLock.running).toBe(false);
    });
    it('удаление записи оборвалось: конфигурация цела, повтор завершает и тогда, когда записи уже нет', async () => {
      await deploy();
      stateOf('sub', 'NotOk');
      k.api.deleteServer.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect((await forget()).statusCode).toBe(502);
      expect(ids('applied')).toEqual(['main', 'sub']);
      expect(proc(2).status).toBe('unknown');
      const list = await k.api.listServers();
      k.api.listServers.mockImplementation(async () => list.filter((s) => s.name !== 'sub'));
      expect((await forget()).statusCode).toBe(200);
      expect(ids('applied')).toEqual(['main']);
      expect(proc(2).status).toBe('succeeded');
      expect((await forget()).statusCode).toBe(404);
    });
    it('запись удалена, но «Забыть» оборвалось: повтор планом, как из консоли, доходит до конца', async () => {
      await deploy(open());
      stateOf('sub', 'NotOk');
      const drop = k.api.deleteServer.getMockImplementation()!;
      k.api.deleteServer.mockImplementationOnce(async (id) => {
        await drop(id);
        k.api.listServers.mockRejectedValueOnce(new TypeError('fetch failed'));
        throw new TypeError('fetch failed');
      });
      expect((await forget()).statusCode).toBe(502);
      expect((await k.api.listServers()).map((s) => s.name)).not.toContain('sub');
      expect(k.stacks.get('sub-test-sub')!.config.server_id).toBe('');
      expect(ids('applied')).toEqual(['main', 'sub']);
      const [first] = db.prepare("SELECT id FROM procedures WHERE kind = 'server.delete'").all() as { id: number }[];
      k.calls.length = 0;
      await setDraft(withoutSub(open()));
      const r = await remove();
      expect(r, r.res.body).toMatchObject({ status: 'succeeded', error: null });
      expect(stops()).toEqual([]);
      expect([...k.stacks.keys()].filter((n) => n.startsWith('sub-'))).toEqual([]);
      expect(ids('applied')).toEqual(['main']);
      expect(proc(first.id).status).toBe('succeeded');
      expect((await getPlan()).steps).toEqual([]);
    });
    it('под тем же именем подключён новый сервер: прерванное удаление старого его не трогает', async () => {
      await deploy();
      stateOf('sub', 'NotOk');
      k.api.deleteServer.mockRejectedValueOnce(new TypeError('fetch failed'));
      await forget();
      const list = await k.api.listServers();
      k.api.listServers.mockImplementation(async () => list.map((s) => (s.name === 'sub' ? { ...s, id: 'new', info: { state: 'Ok' } } : s)));
      expect((await forget()).statusCode).toBe(404);
      expect(ids('applied')).toEqual(['main', 'sub']);
    });
    it('тексты отказов без кодов, путей и имён полей', async () => {
      await deploy();
      const online = (await forget()).json() as { message: string };
      stateOf('sub', 'NotOk');
      await setDraft(withoutSub());
      const off = (await remove()).res.json() as { message: string };
      expect(textProblems([{ message: 'x', hint: online.message }, { message: 'x', hint: off.message }], [])).toEqual([]);
    });
  });
});

describe('принятый запущенный проект, сироты', () => {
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
