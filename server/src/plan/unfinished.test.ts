// Сорванный деплой после stack.update: environment в Komodo уже новая, контейнер ещё со старой. Повтор обязан его передеплоить.
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { readUnfinished, runApply, type ApplyEvent } from '../apply/apply.ts';
import { openDb, type Db } from '../db/index.ts';
import { KomodoError } from '../komodo/client.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, type Plan } from './plan.ts';

const registry = fixtureRegistry();
const STACK = 'main-test-panel';
const t = singleServer();
let db: Db;
let k: ReturnType<typeof fakeKomodo>;

const planOf = async (): Promise<Plan> =>
  buildPlan({ topology: t, applied: t, registry, unfinished: readUnfinished(db), komodo: await fetchKomodoState(k.api as never, orbitStackNames(t, t, registry)) });
const run = async (emit: (e: ApplyEvent) => void = () => {}, plan?: Plan) =>
  runApply({ db, client: k.api as never, registry, topology: t, applied: t, plan: plan ?? await planOf(), replan: planOf, author: 'a', procedure: 1, emit, poll: { intervalMs: 1 } });
const kinds = async () => (await planOf()).steps.filter((s) => s.stack === STACK && s.kind !== 'hook').map((s) => s.kind);

const registryFiles = () => [...k.stacks.get(STACK)!.files].map(() => 'file.write');

beforeEach(async () => {
  db = openDb(':memory:');
  k = fakeKomodo();
  expect(await run(undefined, buildPlan({ topology: t, applied: null, registry, komodo: { stacks: {}, variables: [] } }))).toBe('succeeded');
  k.stacks.get(STACK)!.config.environment = 'OLD=1\n'; // черновик меняет .env
  expect(await kinds()).toEqual(['stack.update', 'stack.deploy']);
  k.api.deployStack.mockClear();
});

describe('деплой сорвался после stack.update', () => {
  const repeated = async () => {
    const deploy = (await planOf()).steps.find((s) => s.id === `${STACK}:stack.deploy`);
    // контейнер будет пересоздан: перезапуск показан и требует подтверждения, как в первый раз
    expect(deploy).toMatchObject({ restarts: [STACK], dangerous: true, data: { force: true }, summary: expect.stringContaining('прошлый запуск не завершился') });
    expect(await run()).toBe('succeeded');
    expect(k.api.deployStack).toHaveBeenLastCalledWith(STACK);
    expect((await planOf()).steps).toEqual([]);
  };
  it('деплой отказал: повтор передеплоивает, затем план пуст', async () => {
    k.api.deployStack.mockRejectedValueOnce(new KomodoError('/execute', 500, 'pre_deploy failed'));
    expect(await run()).toBe('failed');
    await repeated();
  });
  it('Orbit убит между шагами: повтор передеплоивает, затем план пуст', async () => {
    await expect(run((e) => { if (e.type === 'step' && e.id === `${STACK}:stack.deploy`) throw new Error('убит'); })).rejects.toThrow('убит');
    expect(k.api.deployStack).not.toHaveBeenCalled();
    await repeated();
  });
});

it('сервер удалён из Komodo и подключён снова: стек привязывается, файлы пишутся заново, затем план пуст', async () => {
  expect(await run()).toBe('succeeded');
  k.stacks.get(STACK)!.config.server_id = ''; // DeleteServer отвязывает стеки, а список и файлы остаются прежними
  expect(await kinds()).toEqual(['stack.update', ...registryFiles(), 'stack.deploy']);
  expect(await run()).toBe('succeeded');
  expect(k.stacks.get(STACK)!.config.server_id).toBe('main');
  expect((await planOf()).steps).toEqual([]);
});

it('stack.update без деплоя подтверждён сверкой после 504: пометки и лишнего деплоя нет', async () => {
  expect(await run()).toBe('succeeded');
  k.stacks.get(STACK)!.config.config_files = [{ path: 'old', services: [], requires: 'None' }];
  expect(await kinds()).toEqual(['stack.update']);
  k.api.updateStack.mockImplementationOnce(async (id: string, config: object) => {
    Object.assign(k.stacks.get(id)!.config, config);
    throw new KomodoError('/write', 504, 'нет ответа');
  });
  expect(await run()).toBe('succeeded');
  expect(readUnfinished(db)).toEqual([]);
  expect((await planOf()).steps).toEqual([]);
});
