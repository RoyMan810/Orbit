import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { textProblems } from '../../test/message-check.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, twoServers } from '../../test/topology-fixtures.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import type { Plan } from '../plan/plan.ts';
import type { Limits, Topology } from '../topology/types.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
  modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules'),
};
const DEFAULTS: Limits = { cpu: { warning: 90, critical: 99 }, mem: { warning: 75, critical: 95 }, disk: { warning: 75, critical: 95 } };
const mine: Limits = { ...DEFAULTS, mem: { warning: 60, critical: 80 } };
const withLimits = (resources?: Limits, t = twoServers()): Topology => ({ ...t, ...(resources ? { monitoring: { resources } } : {}) });

let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
let cookie = '';
const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) => app.inject({ method, url, payload, headers: { cookie } });
const setDraft = async (t: Topology) => { const r = await send('PUT', '/api/draft', t); expect(r.statusCode, r.body).toBe(200); };
const getPlan = async () => (await send('GET', '/api/plan')).json<Plan>();
const limitSteps = (p: Plan) => p.steps.filter((s) => s.kind === 'monitoring.limits');
const applyNow = async (extra: object = {}) => {
  const res = await send('POST', '/api/apply', { hash: (await getPlan()).hash, confirm_dangerous: true, ...extra });
  expect(res.statusCode, res.body).toBe(200);
  const read = () => db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(res.json().procedure_id) as { status: string; error: string | null };
  await vi.waitFor(() => expect(read().status).not.toBe('running'), { timeout: 5000 });
  return read();
};
const down = (name: string) => {
  const list = k.api.listServers.getMockImplementation()!;
  k.api.listServers.mockImplementation(async () => (await list()).map((s) => (s.name === name ? { ...s, info: { ...s.info, state: 'NotOk' } } : s)));
};

beforeEach(async () => {
  k = fakeKomodo();
  db = openDb(':memory:');
  app = await buildApp(config, db, komodoStub() as never, () => k.api as never);
  cookie = await loginCookie(app);
  await setDraft(twoServers());
  expect((await applyNow()).status).toBe('succeeded');
});
afterEach(() => app.close());

describe('пороги нагрузки в плане', () => {
  it('не заданы: шага нет при любых значениях в Komodo', async () => {
    k.thresholds.set('id-main', { cpu_warning: 1, cpu_critical: 2 });
    expect((await getPlan()).steps).toEqual([]);
  });

  it('отличаются: шаг на каждый сервер черновика, различия словами', async () => {
    await setDraft(withLimits(mine));
    const p = await getPlan();
    expect(p.steps.map((s) => [s.id, s.server, s.dangerous, s.restarts])).toEqual([
      ['monitoring:monitoring.limits:main', 'main', false, []],
      ['monitoring:monitoring.limits:sub', 'sub', false, []],
    ]);
    expect(p.steps[0]).toMatchObject({
      summary: 'Пороги предупреждений: main',
      data: { id: 'id-main', config: { cpu_warning: 90, cpu_critical: 99, mem_warning: 60, mem_critical: 80, disk_warning: 75, disk_critical: 95 } },
    });
    expect(p.steps[0].diff).toContain('-Память: предупредить 75 %, срочно 95 %\n+Память: предупредить 60 %, срочно 80 %');
    expect(p.steps[0].diff).toMatch(/^--- сейчас\n\+\+\+ будет\n/);
    expect(textProblems([{ message: p.steps[0].summary, hint: p.steps[0].diff }], [fixtureRegistry()])).toEqual([]);
    // пороги видны в шагах: замечание о настройках, которые сохранятся заодно, не нужно
    expect(p.warnings).toBeUndefined();
  });

  it('совпадают на одном сервере: шаг только для другого; совпадают везде: только сохранение настроек', async () => {
    const same = { mem_warning: 60, mem_critical: 80 };
    k.thresholds.set('id-main', same);
    await setDraft(withLimits(mine));
    expect(limitSteps(await getPlan()).map((s) => s.server)).toEqual(['sub']);
    k.thresholds.set('id-sub', same);
    expect((await getPlan()).steps.map((s) => s.kind)).toEqual(['topology.save']);
  });

  it('действующие пороги неизвестны: шаг есть, «неизвестно» не выдаётся за совпадение', async () => {
    k.api.listServers.mockImplementation(async () => ['main', 'sub'].map((name) => ({ id: `id-${name}`, name, info: { state: 'Ok' } })));
    await setDraft(withLimits(DEFAULTS));
    const steps = limitSteps(await getPlan());
    expect(steps).toHaveLength(2);
    expect(steps[0].diff).toContain('-неизвестно');
  });

  it('сервер не в сети шаг получает: меняется только Komodo', async () => {
    down('sub');
    await setDraft(withLimits(mine));
    const p = await getPlan();
    expect(limitSteps(p).map((s) => s.server)).toEqual(['main', 'sub']);
    expect(p.skipped_servers).toBeUndefined();
  });

  it('применение пишет пороги, повторный план пуст', async () => {
    await setDraft(withLimits(mine));
    expect(await applyNow()).toEqual({ status: 'succeeded', error: null });
    expect(k.thresholds.get('id-sub')).toMatchObject({ mem_warning: 60, mem_critical: 80 });
    expect((await getPlan()).steps).toEqual([]);
  });

  it('сервер, который удаляется, шага не получает', async () => {
    const t = withLimits(mine);
    t.servers = t.servers.filter((s) => s.id !== 'sub');
    t.modules = { 'test-panel': {} };
    t.domains = { ...t.domains };
    delete t.domains.subscription;
    await setDraft(t);
    expect(limitSteps(await getPlan()).map((s) => s.server)).toEqual(['main']);
  });
});

describe('прерванный шаг порогов', () => {
  const lost = () => new KomodoError('/write', 504, 'нет ответа');
  const real = () => k.api.updateServer.getMockImplementation()!;

  it('ответа нет, а пороги записаны: сверка подтверждает, даже если у сервера есть пропущенные шаги', async () => {
    const write = real();
    k.api.updateServer.mockImplementation(async (...a: Parameters<typeof write>) => { await write(...a); throw lost(); });
    k.stacks.get('sub-test-sub')!.config.project_name = 'other';
    down('sub');
    await setDraft(withLimits(mine));
    expect((await getPlan()).skipped_servers).toEqual(['sub']);
    expect(await applyNow()).toEqual({ status: 'succeeded', error: null });
  });

  it('ответа нет и пороги прежние: исход неизвестен, шаг остаётся в плане', async () => {
    k.api.updateServer.mockRejectedValue(lost());
    await setDraft(withLimits(mine));
    const r = await applyNow();
    expect(r.status).toBe('unknown');
    expect(r.error).toContain('Komodo не ответил');
    expect(limitSteps(await getPlan())).toHaveLength(2);
  });

  it('Komodo отказал: понятная ошибка без ответа API', async () => {
    k.api.updateServer.mockRejectedValue(new KomodoError('/write', 500, 'mem_warning invalid'));
    await setDraft(withLimits(mine));
    const r = await applyNow();
    expect(r.status).toBe('failed');
    expect(r.error).toContain('Komodo не принял пороги сервера main');
    expect(r.error).not.toMatch(/HTTP|mem_warning/);
  });
});

it('возврат к прежним настройкам возвращает и пороги', async () => {
  await setDraft(withLimits(mine));
  await applyNow();
  const { id } = db.prepare('SELECT id FROM revisions WHERE topology IS NOT NULL ORDER BY id DESC').get() as { id: number };
  await setDraft(withLimits(DEFAULTS));
  await applyNow();
  const c = (await send('POST', `/api/revisions/${id}/candidate`)).json<{ topology: Topology; errors: unknown[] }>();
  expect(c.errors).toEqual([]);
  expect(c.topology.monitoring).toEqual({ resources: mine });
});
