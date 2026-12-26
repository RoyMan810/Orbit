import { describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry } from '../../test/topology-fixtures.ts';
import { openDb } from '../db/index.ts';
import { buildPlan, fetchKomodoState, orbitStackNames } from '../plan/plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { UpdateFailedError, KomodoError } from '../komodo/client.ts';
import { probeSite, runApply } from './apply.ts';

const topo = (ingress: string): Topology => ({
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress'], ingress }],
  domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
});

/** Применён ingress `test`, дальше черновик со сменой на `test2`. */
async function setup() {
  const k = fakeKomodo();
  const db = openDb(':memory:');
  const registry = fixtureRegistry();
  const probe = vi.fn<(address: string, domain: string) => Promise<boolean>>(async () => true);
  const run = async (draft: Topology, applied: Topology | null) => {
    const names = orbitStackNames(draft, applied, registry);
    const plan = () => fetchKomodoState(k.api as never, names).then((komodo) => buildPlan({ topology: draft, applied, registry, komodo }));
    const status = await runApply({ db, client: k.api as never, registry, topology: draft, applied, plan: await plan(), replan: plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, probeSite: probe });
    return status;
  };
  expect(await run(topo('test'), null)).toBe('succeeded');
  const oldConfig = structuredClone(k.stacks.get('main-ingress')!.config);
  const plan = async () => buildPlan({ topology: topo('test2'), applied: topo('test'), registry, komodo: await fetchKomodoState(k.api as never, ['main-ingress']) });
  k.calls.length = 0;
  probe.mockClear();
  return { k, probe, run: () => run(topo('test2'), topo('test')), plan, oldConfig };
}

describe('смена типа ingress', () => {
  it('план: один опасный ingress.switch вместо stack.update/remove, затем запись файлов и деплой нового стека', async () => {
    const { plan } = await setup();
    const steps = (await plan()).steps.filter((s) => s.stack === 'main-ingress');
    expect(steps.map((s) => s.kind)).toEqual(['ingress.switch', 'file.write', 'file.write', 'stack.deploy']);
    expect(steps[0]).toMatchObject({ dangerous: true, restarts: ['main-ingress'] });
    expect(steps[0].summary).toContain('test → test2');
    expect(steps[3].dangerous).toBe(false);
  });

  it('без смены типа шага ingress.switch нет', async () => {
    const { k, run, plan } = await setup();
    expect(await run()).toBe('succeeded');
    k.calls.length = 0;
    expect((await plan()).steps.filter((s) => s.kind === 'ingress.switch')).toEqual([]);
  });

  it('успех: destroy старого, update новой конфигурации, deploy, проверка по доменам; повтор плана пуст', async () => {
    const { k, probe, run } = await setup();
    expect(await run()).toBe('succeeded');
    expect(k.calls.filter((c) => /^(destroyStack|updateStack|deployStack):/.test(c))).toEqual(['destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress']);
    // контроллер: Orbit в сети хоста, проверка на 127.0.0.1 с SNI домена
    expect(probe.mock.calls).toEqual([['127.0.0.1', 'komodo.example.com'], ['127.0.0.1', 'orbit.example.com']]);
    expect(k.stacks.get('main-ingress')!.config.run_directory).toBe('/opt/ingress-test2');
  });

  it('образ нового ingress скачивается до остановки старого; не скачан: старый работает дальше', async () => {
    const { k, run, plan } = await setup();
    expect((await plan()).steps[0].data!.images).toHaveLength(1);
    const real = k.api.executeTerminal;
    k.api.executeTerminal = (async (server: string, cmd: string) => (cmd.includes('docker pull') ? { lines: ['no route to host'], exitCode: 1 } : real(server, cmd))) as never;
    expect(await run()).toBe('failed');
    expect(k.calls.filter((c) => /^(destroyStack|updateStack|deployStack):/.test(c))).toEqual([]);
    k.api.executeTerminal = real;
    expect(await run()).toBe('succeeded');
    const order = k.calls.filter((c) => /^(executeTerminal|destroyStack)/.test(c));
    expect(order[0]).toMatch(/^executeTerminal/);
    expect(order.some((c) => c.startsWith('destroyStack'))).toBe(true);
  });

  it('сайт не отвечает (000): откат на прежнюю конфигурацию, итог failed', async () => {
    const { k, probe, run, oldConfig } = await setup();
    probe.mockResolvedValue(false);
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory, project_name: oldConfig.project_name });
    expect(k.calls.filter((c) => /^(destroyStack|updateStack|deployStack):/.test(c))).toEqual([
      'destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress',
      'destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress',
    ]);
  });

  it('контроллер: после смены ждём переподключения агентов Komodo (K12)', async () => {
    const { k, run } = await setup();
    // до смены Ok, затем обрыв и переподключение
    const states = ['Ok', 'NotOk', 'Ok', 'Ok'];
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: states.shift() ?? 'Ok' } }]);
    expect(await run()).toBe('succeeded');
    expect(k.api.listServers).toHaveBeenCalledTimes(4);
  });

  it('контроллер: сервер, который был не в сети до смены, не ждём', async () => {
    const { k, run } = await setup();
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: 'NotOk' } }]);
    expect(await run()).toBe('succeeded');
  });

  it('контроллер: повтор шага не забывает сервер, чей агент оторвался: не вернулся, смена откатывается', async () => {
    const { k, run } = await setup();
    k.api.destroyStack.mockRejectedValueOnce(refused());
    let first = true;
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: first ? ((first = false), 'Ok') : 'NotOk' } }]);
    expect(await run()).toBe('failed');
  });

  it('контроллер: агенты не вернулись, смена откатывается', async () => {
    const { k, run, oldConfig } = await setup();
    let first = true;
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: first ? ((first = false), 'Ok') : 'NotOk' } }]);
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
  });

  it('сервер без адреса и не контроллер: отказ до остановки старого ingress', async () => {
    const { k, plan } = await setup();
    const p = await plan();
    const draft = topo('test2');
    draft.servers[0] = { ...draft.servers[0], address: undefined, roles: ['ingress'] };
    const db = openDb(':memory:');
    const status = await runApply({ db, client: k.api as never, registry: fixtureRegistry(), topology: draft, applied: topo('test'), plan: p, replan: plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 } });
    expect(status).toBe('failed');
    expect(k.calls.filter((c) => c.startsWith('destroyStack:'))).toEqual([]);
  });

  const late = () => new UpdateFailedError({ success: false, logs: [{ stage: 'Task Error', stderr: 'ERROR: Timed out waiting for message.' }] } as never);
  it('K10: остановка старого ingress повторяется', async () => {
    const { k, run } = await setup();
    k.api.destroyStack.mockRejectedValueOnce(late());
    expect(await run()).toBe('succeeded');
    expect(k.api.destroyStack).toHaveBeenCalledTimes(2);
  });

  it('K10: повторы деплоя нового ingress получили определённый отказ: возвращается прежний', async () => {
    const { k, run, oldConfig } = await setup();
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockRejectedValueOnce(late());
    for (let i = 0; i < 3; i++) k.api.deployStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    k.api.deployStack.mockImplementation(deploy);
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
  });

  it('K10: повторы остановки старого ingress получили определённый отказ: возвращается прежний', async () => {
    const { k, run, oldConfig } = await setup();
    k.api.destroyStack.mockRejectedValueOnce(late());
    for (let i = 0; i < 3; i++) k.api.destroyStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
    expect(k.calls.at(-1)).toBe('deployStack:main-ingress');
  });

  it('деплой нового ingress принят, но его состояние не прочитано: unknown, прежний не возвращается', async () => {
    const { k, run } = await setup();
    k.api.deployStack.mockRejectedValueOnce(new Error('Update принят, состояние не прочитано', { cause: new KomodoError('/read', 500, 'x') }));
    expect(await run()).toBe('unknown');
    expect(k.api.destroyStack).toHaveBeenCalledTimes(1);
  });

  const refused = () => new UpdateFailedError({ success: false, logs: [{ stage: 'Task Error', stderr: 'Cannot send command when Server is unreachable or disabled' }] } as never);
  it('K12: новый ingress мог подняться, а остановка при откате отклонена: unknown, «возвращён» не пишем', async () => {
    const { k, run } = await setup();
    k.api.deployStack.mockRejectedValueOnce(late());
    for (let i = 0; i < 3; i++) k.api.deployStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    const destroy = k.api.destroyStack.getMockImplementation()!;
    k.api.destroyStack.mockImplementationOnce(destroy);
    for (let i = 0; i < 7; i++) k.api.destroyStack.mockRejectedValueOnce(refused());
    expect(await run()).toBe('unknown');
  });

  it('новый ingress не деплоится и не останавливается: прежний всё равно запускается, итог unknown', async () => {
    const { k, run, oldConfig } = await setup();
    const destroy = k.api.destroyStack.getMockImplementation()!;
    k.api.destroyStack.mockImplementationOnce(destroy).mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    k.api.deployStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    expect(await run()).toBe('unknown');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
    expect(k.calls.at(-1)).toBe('deployStack:main-ingress');
  });

  it('K12: повтор шага смены не запоминает новую конфигурацию вместо прежней', async () => {
    const { k, run, oldConfig } = await setup();
    const update = k.api.updateStack.getMockImplementation()!;
    k.api.updateStack.mockImplementationOnce(async (...x: Parameters<typeof update>) => { await update(...x); throw refused(); });
    k.api.deployStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
  });

  it('K10: при откате остановка нового ingress не подтверждена: unknown', async () => {
    const { k, run } = await setup();
    const destroy = k.api.destroyStack.getMockImplementation()!;
    k.api.destroyStack.mockImplementationOnce(destroy);
    for (let i = 0; i < 4; i++) k.api.destroyStack.mockRejectedValueOnce(late());
    k.api.deployStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never));
    expect(await run()).toBe('unknown');
  });

  it('сбой посреди отката: unknown', async () => {
    const { k, probe, run } = await setup();
    probe.mockResolvedValue(false);
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockImplementationOnce(deploy).mockRejectedValueOnce(new Error('обрыв'));
    expect(await run()).toBe('unknown');
  });
});

describe('смена ingress: определённый сбой после switch и повтор после прерывания', () => {
  const lifecycle = (k: Awaited<ReturnType<typeof setup>>['k']) => k.calls.filter((c) => /^(destroyStack|updateStack|deployStack):/.test(c));

  it('сбой file.write: откат на прежний ingress, итог failed', async () => {
    const { k, run, oldConfig } = await setup();
    k.api.writeStackFileContents.mockRejectedValueOnce(new KomodoError('/write', 400, 'нельзя'));
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory, project_name: oldConfig.project_name });
    expect(lifecycle(k)).toEqual(['destroyStack:main-ingress', 'updateStack:main-ingress', 'destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress']);
  });

  it('сбой deploy нового стека: откат на прежний ingress, итог failed', async () => {
    const { k, run, oldConfig } = await setup();
    const deploy = k.api.deployStack.getMockImplementation()!;
    k.api.deployStack.mockRejectedValueOnce(new UpdateFailedError({ success: false } as never)).mockImplementation(deploy);
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
    expect(lifecycle(k).slice(-3)).toEqual(['destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress']);
  });

  it('сбой UpdateStack новой конфигурации после DestroyStack: откат на прежний ingress, итог failed', async () => {
    const { k, run, oldConfig } = await setup();
    k.api.updateStack.mockRejectedValueOnce(new KomodoError('/write', 400, 'нельзя'));
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory, project_name: oldConfig.project_name });
    expect(lifecycle(k).at(-1)).toBe('deployStack:main-ingress');
  });

  it('новый проект не деплоился: сбой его DestroyStack при откате не мешает вернуть прежний', async () => {
    const { k, run, oldConfig } = await setup();
    k.api.writeStackFileContents.mockRejectedValueOnce(new KomodoError('/write', 400, 'нельзя'));
    const destroy = k.api.destroyStack.getMockImplementation()!;
    k.api.destroyStack.mockImplementationOnce(destroy).mockRejectedValueOnce(new KomodoError('/execute', 500, 'нет compose-файла'));
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory });
    expect(lifecycle(k).at(-1)).toBe('deployStack:main-ingress');
  });

  it('сбой file.write и сбой посреди отката: unknown', async () => {
    const { k, run } = await setup();
    k.api.writeStackFileContents.mockRejectedValueOnce(new KomodoError('/write', 400, 'нельзя'));
    k.api.deployStack.mockRejectedValueOnce(new Error('обрыв'));
    expect(await run()).toBe('unknown');
  });

  it('повтор после прерванного switch: принудительный DeployStack и проверка сайтов без отката', async () => {
    const { k, probe, run, plan } = await setup();
    // прерывание сразу после switch: конфигурация новая, файлов нет
    k.api.writeStackFileContents.mockRejectedValueOnce(new Error('обрыв'));
    expect(await run()).toBe('unknown');
    const steps = (await plan()).steps.filter((s) => s.stack === 'main-ingress');
    expect(steps.map((s) => s.kind)).toContain('file.write');
    expect(steps.at(-1)!.kind).toBe('stack.deploy');
    expect(steps.at(-1)!.data).toMatchObject({ force: true, verify: true });
    expect(steps.at(-1)!.dangerous).toBe(true);
    k.calls.length = 0;
    expect(await run()).toBe('succeeded');
    expect(lifecycle(k)).toEqual(['deployStack:main-ingress']);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('повтор после прерванного switch на контроллере: агенты не вернулись, предупреждение без отказа (аудит п. 22)', async () => {
    const { k, run } = await setup();
    k.api.writeStackFileContents.mockRejectedValueOnce(new Error('обрыв'));
    expect(await run()).toBe('unknown');
    k.api.listServers.mockImplementation(async () => [{ id: '1', name: 'main', info: { state: 'NotOk' } }]);
    k.calls.length = 0;
    expect(await run()).toBe('succeeded');
    expect(lifecycle(k)).toEqual(['deployStack:main-ingress']);
    expect(k.stacks.get('main-ingress')!.config.run_directory).toBe('/opt/ingress-test2');
  });

  it('повтор после прерванного switch: сайты не отвечают, итог failed, отката нет', async () => {
    const { k, probe, run } = await setup();
    k.api.writeStackFileContents.mockRejectedValueOnce(new Error('обрыв'));
    expect(await run()).toBe('unknown');
    probe.mockResolvedValue(false);
    k.calls.length = 0;
    expect(await run()).toBe('failed');
    expect(lifecycle(k)).toEqual(['deployStack:main-ingress']);
    expect(k.stacks.get('main-ingress')!.config.run_directory).toBe('/opt/ingress-test2');
  });
});

describe('probeSite', () => {
  it('нет соединения: сайт не отвечает', async () => {
    expect(await probeSite('127.0.0.1', 'example.com', 2000, 1)).toBe(false);
  });
});
