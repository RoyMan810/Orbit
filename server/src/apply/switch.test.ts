import { describe, expect, it } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry } from '../../test/topology-fixtures.ts';
import { openDb } from '../db/index.ts';
import { buildPlan, fetchKomodoState, orbitStackNames } from '../plan/plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { UpdateFailedError, KomodoError } from '../komodo/client.ts';
import { runApply } from './apply.ts';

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
  const run = async (draft: Topology, applied: Topology | null) => {
    const names = orbitStackNames(draft, applied, registry);
    const plan = () => fetchKomodoState(k.api as never, names).then((komodo) => buildPlan({ topology: draft, applied, registry, komodo }));
    const status = await runApply({ db, client: k.api as never, registry, topology: draft, applied, plan: await plan(), replan: plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 } });
    return status;
  };
  expect(await run(topo('test'), null)).toBe('succeeded');
  const oldConfig = structuredClone(k.stacks.get('main-ingress')!.config);
  const plan = async () => buildPlan({ topology: topo('test2'), applied: topo('test'), registry, komodo: await fetchKomodoState(k.api as never, ['main-ingress']) });
  k.calls.length = 0;
  return { k, run: () => run(topo('test2'), topo('test')), plan, oldConfig };
}
const curl = (c?: string) => !!c?.includes('curl');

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
    const { k, run } = await setup();
    expect(await run()).toBe('succeeded');
    expect(k.calls.filter((c) => /^(destroyStack|updateStack|deployStack):/.test(c))).toEqual(['destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress']);
    const cmds = k.api.executeTerminal.mock.calls.map((c) => String(c[1])).filter(curl);
    expect(cmds).toHaveLength(2);
    expect(cmds[0]).toContain("--resolve 'komodo.example.com:443:127.0.0.1'");
    expect(k.stacks.get('main-ingress')!.config.run_directory).toBe('/opt/ingress-test2');
  });

  it('сайт не отвечает (000): откат на прежнюю конфигурацию, итог failed', async () => {
    const { k, run, oldConfig } = await setup();
    k.api.executeTerminal.mockImplementation(async (_s?: string, c?: string) => ({ lines: curl(c) ? ['000'] : ['ok'], exitCode: 0 }));
    expect(await run()).toBe('failed');
    expect(k.stacks.get('main-ingress')!.config).toMatchObject({ run_directory: oldConfig.run_directory, project_name: oldConfig.project_name });
    expect(k.calls.filter((c) => /^(destroyStack|updateStack|deployStack):/.test(c))).toEqual([
      'destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress',
      'destroyStack:main-ingress', 'updateStack:main-ingress', 'deployStack:main-ingress',
    ]);
  });

  it('сбой посреди отката: unknown', async () => {
    const { k, run } = await setup();
    k.api.executeTerminal.mockImplementation(async (_s?: string, c?: string) => ({ lines: curl(c) ? ['000'] : ['ok'], exitCode: 0 }));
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
    const { k, run, plan } = await setup();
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
    expect(k.api.executeTerminal.mock.calls.map((c) => String(c[1])).filter(curl)).toHaveLength(2);
  });

  it('повтор после прерванного switch: сайты не отвечают, итог failed, отката нет', async () => {
    const { k, run } = await setup();
    k.api.writeStackFileContents.mockRejectedValueOnce(new Error('обрыв'));
    expect(await run()).toBe('unknown');
    k.api.executeTerminal.mockImplementation(async (_s?: string, c?: string) => ({ lines: curl(c) ? ['000'] : ['ok'], exitCode: 0 }));
    k.calls.length = 0;
    expect(await run()).toBe('failed');
    expect(lifecycle(k)).toEqual(['deployStack:main-ingress']);
    expect(k.stacks.get('main-ingress')!.config.run_directory).toBe('/opt/ingress-test2');
  });
});
