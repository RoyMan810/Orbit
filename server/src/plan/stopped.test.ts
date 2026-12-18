// Остановленный стек (info.state === 'down'): план переписывает файлы и перезапускает стек, даже если remote_contents совпадает (устаревший кэш Komodo).
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { runApply } from '../apply/apply.ts';
import { openDb, type Db } from '../db/index.ts';
import type { Topology } from '../topology/types.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, type Plan } from './plan.ts';

const registry = fixtureRegistry();
let db: Db;
let k: ReturnType<typeof fakeKomodo>;
const STACK = 'main-test-panel';

const topo = (): Topology => singleServer();
const planOf = async (t: Topology, extra: Partial<Parameters<typeof buildPlan>[0]> = {}): Promise<Plan> =>
  buildPlan({ topology: t, applied: t, registry, komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, t, registry)), ...extra });
const run = (t: Topology, plan: Plan) =>
  runApply({ db, client: k.api as never, registry, topology: t, applied: t, plan, replan: async () => plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 } });
const mine = (p: Plan) => p.steps.filter((s) => s.stack === STACK);

beforeEach(async () => {
  db = openDb(':memory:');
  k = fakeKomodo();
  const t = topo();
  expect(await run(t, buildPlan({ topology: t, applied: null, registry, komodo: { stacks: {}, variables: [] } }))).toBe('succeeded');
  expect(await planOf(t)).toMatchObject({ steps: [] });
});

describe('стек в состоянии down', () => {
  it('remote_contents совпадает: файлы пишутся заново, деплой принудительный с причиной', async () => {
    k.stacks.get(STACK)!.running = false;
    const steps = mine(await planOf(topo()));
    const files = steps.filter((s) => s.kind === 'file.write');
    expect(files.length).toBe(k.stacks.get(STACK)!.files.size);
    const d = steps.find((s) => s.kind === 'stack.deploy')!;
    expect(d.data).toEqual({ force: true });
    expect(d.summary).toContain('стек не запущен (down)');
  });
  it('running: ничего лишнего', async () => {
    expect(mine(await planOf(topo()))).toEqual([]);
  });
  it('недоступный сервер: шагов нет, предупреждение прежнее', async () => {
    k.stacks.get(STACK)!.running = false;
    const p = await planOf(topo(), { unreachable: { main: 'нет связи' } });
    expect(p.steps).toEqual([]);
    expect(p.warnings?.join()).toContain('недоступен');
  });
  it('сквозной: применение поднимает стек, повторный план пуст', async () => {
    const t = topo();
    k.stacks.get(STACK)!.running = false;
    expect(await run(t, await planOf(t))).toBe('succeeded');
    expect(k.stacks.get(STACK)!.running).toBe(true);
    expect((await planOf(t)).steps).toEqual([]);
  });
});
