// Перевыпуск ключей потребителей после восстановления панели: пометка roles.regrant, grant и перезапуск в плане, снятие после деплоя.
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer, twoServers } from '../../test/topology-fixtures.ts';
import { readOrbitStacks, runApply } from '../apply/apply.ts';
import { openDb, type Db } from '../db/index.ts';
import { markRegrant, readRegrant, writeRegrant } from '../monitoring/role-secrets.ts';
import type { Topology } from '../topology/types.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, PlanError, type Plan } from './plan.ts';

const VAR = 'TEST_CONSUMER_API_TOKEN';
const GRANT = 'main-test-consumer:hook:grant:API_TOKEN';
const DEPLOY = 'main-test-consumer:stack.deploy';
const registry = fixtureRegistry();
let db: Db;
let k: ReturnType<typeof fakeKomodo>;

const one = (): Topology => {
  const t = singleServer();
  t.servers[0].roles.push('test-consumer');
  t.modules['test-consumer'] = {};
  return t;
};
/** Потребитель на main и на sub: одна Variable на два сервера. */
const two = (): Topology => {
  const t = twoServers();
  t.servers[0].roles.push('test-consumer');
  t.servers[1].roles.push('test-consumer');
  t.modules['test-consumer'] = {};
  return t;
};
const planOf = async (t: Topology, extra: Partial<Parameters<typeof buildPlan>[0]> = {}): Promise<Plan> =>
  buildPlan({ topology: t, applied: t, registry, orbitStacks: readOrbitStacks(db), regrant: readRegrant(db), komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, t, registry, readOrbitStacks(db))), ...extra });
const run = (t: Topology, plan: Plan) =>
  runApply({ db, client: k.api as never, registry, topology: t, applied: t, plan, replan: async () => plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 } });
const idx = (p: Plan, id: string) => p.steps.findIndex((s) => s.id === id);
/** Применённое состояние: сначала полный первый план. */
async function installed(t: Topology) {
  expect(await run(t, buildPlan({ topology: t, applied: null, registry, komodo: { stacks: {}, variables: [] } }))).toBe('succeeded');
  expect((await planOf(t)).steps).toEqual([]);
}

beforeEach(() => {
  db = openDb(':memory:');
  k = fakeKomodo();
});

describe('план: пометки перевыпуска', () => {
  it('grant: шаг grant раньше перезапуска потребителя, причина в описании; Variable записывается', async () => {
    const t = one();
    await installed(t);
    markRegrant(db, [VAR]);
    const p = await planOf(t);
    expect(idx(p, GRANT)).toBeGreaterThanOrEqual(0);
    expect(idx(p, GRANT)).toBeLessThan(idx(p, DEPLOY));
    expect(idx(p, 'main-test-panel:hook:health')).toBeLessThan(idx(p, GRANT));
    const d = p.steps[idx(p, DEPLOY)];
    expect(d.data).toEqual({ force: true });
    expect(d.restarts).toEqual(['main-test-consumer']);
    expect(d.summary).toContain('перевыпускается после восстановления панели');
  });
  it('deploy: только перезапуск потребителя, без grant', async () => {
    const t = one();
    await installed(t);
    writeMark('deploy');
    const p = await planOf(t);
    expect(idx(p, GRANT)).toBe(-1);
    expect(p.steps[idx(p, DEPLOY)].data).toEqual({ force: true });
  });
  it('одновременная смена BOT_TOKEN администратора порядок не ломает', async () => {
    const t = one();
    t.servers[0].roles.push('test-secret');
    const bot = (rev: number) => ({ config: { certs: { 'panel.example.com': { key: { $secret: 'set' as const, rev: 1 } } }, bot_token: { $secret: 'set' as const, rev } } });
    t.modules['test-secret'] = bot(1);
    // Variables test-secret заданы в форме модуля: создаём их, как при сохранении формы
    for (const n of ['BOT_TOKEN', 'API_KEY', 'CERTS_PANEL_EXAMPLE_COM_KEY']) await k.api.createVariable({ name: `TEST_SECRET_${n}`, value: 'v' });
    await installed(t);
    markRegrant(db, [VAR]);
    const next = structuredClone(t);
    next.modules['test-secret'] = bot(2);
    const p = await planOf(next, { applied: t });
    expect(idx(p, GRANT)).toBeGreaterThanOrEqual(0);
    expect(idx(p, GRANT)).toBeLessThan(idx(p, DEPLOY));
    expect(idx(p, 'main-test-secret:stack.deploy')).toBeGreaterThanOrEqual(0);
  });
});

describe('применение: пометка снимается после деплоя потребителей', () => {
  it('сквозной: grant -> фаза deploy -> деплой -> пометка снята, повторный план пуст', async () => {
    const t = one();
    await installed(t);
    markRegrant(db, [VAR]);
    const before = k.variables.get(VAR);
    expect(await run(t, await planOf(t))).toBe('succeeded');
    expect(k.variables.get(VAR)).toBe('tok-test-consumer-a:read+b:read');
    expect(before).toBe(k.variables.get(VAR));
    expect(readRegrant(db)).toEqual([]);
    expect((await planOf(t)).steps).toEqual([]);
  });
  it('сбой деплоя: пометка в фазе deploy, повторный план снова содержит перезапуск без grant', async () => {
    const t = one();
    await installed(t);
    k.variables.set(VAR, 'old');
    markRegrant(db, [VAR]);
    k.api.deployStack.mockRejectedValueOnce(new PlanError('деплой упал'));
    expect(await run(t, await planOf(t))).toBe('failed');
    expect(k.variables.get(VAR)).toBe('tok-test-consumer-a:read+b:read');
    expect(readRegrant(db)).toEqual([{ variable: VAR, phase: 'deploy' }]);
    const again = await planOf(t);
    expect(idx(again, GRANT)).toBe(-1);
    expect(again.steps[idx(again, DEPLOY)].data).toEqual({ force: true });
    expect(await run(t, again)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([]);
  });
  it('обычный деплой (без force, например обновление модуля) пометку не снимает', async () => {
    const t = one();
    await installed(t);
    writeMark('deploy');
    const p = await planOf(t);
    const plain = { ...p, steps: p.steps.map((s) => (s.kind === 'stack.deploy' ? { ...s, data: {} } : s)) };
    expect(await run(t, plain)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([{ variable: VAR, phase: 'deploy' }]);
  });
  it('неизвестный исход деплоя пометку не снимает', async () => {
    const t = one();
    await installed(t);
    writeMark('deploy');
    k.api.deployStack.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await run(t, await planOf(t))).toBe('unknown');
    expect(readRegrant(db)).toEqual([{ variable: VAR, phase: 'deploy' }]);
  });
  it('два потребителя на разных серверах: пометка снимается только после обоих', async () => {
    const t = two();
    await installed(t);
    writeMark('deploy');
    const p = await planOf(t);
    const subDeploy = 'sub-test-consumer:stack.deploy';
    expect(idx(p, DEPLOY)).toBeGreaterThanOrEqual(0);
    expect(idx(p, subDeploy)).toBeGreaterThanOrEqual(0);
    // сервер sub недоступен: его шаги убраны, пометка остаётся
    const partial = { ...p, steps: p.steps.filter((s) => s.server !== 'sub'), skipped_servers: ['sub'] };
    expect(await run(t, partial)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([{ variable: VAR, phase: 'deploy' }]);
    const rest = await planOf(t);
    expect(idx(rest, subDeploy)).toBeGreaterThanOrEqual(0);
    expect(await run(t, rest)).toBe('succeeded');
    expect(readRegrant(db)).toEqual([]);
  });
});

function writeMark(phase: 'grant' | 'deploy') {
  writeRegrant(db, [{ variable: VAR, phase }]);
}
