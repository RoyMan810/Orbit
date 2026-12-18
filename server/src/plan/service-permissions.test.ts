import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { KomodoClient, type StackApi } from '../komodo/client.ts';
import { buildPlan } from './plan.ts';
import { applyServicePermissions, collectServicePermissions } from './service-permissions.ts';

const group = (all?: Record<string, unknown>) => ({ _id: { $oid: 'g1' }, name: 'orbit-service', users: [], all });
const clientWith = (groups: ReturnType<typeof group>[]) => ({ listUserGroups: vi.fn().mockResolvedValue(groups), updatePermissionOnResourceType: vi.fn().mockResolvedValue({}) }) as unknown as StackApi;
const planFor = async (c: StackApi) =>
  buildPlan({ topology: singleServer(), applied: null, registry: fixtureRegistry(), komodo: { stacks: {}, variables: [] }, servicePermissions: await collectServicePermissions(c) });
const find = (p: { steps: { kind: string }[] }) => p.steps.filter((s) => s.kind === 'service.permissions');

afterEach(() => vi.unstubAllGlobals());

describe('шаг service.permissions (CR-29 п. 2)', () => {
  it('Write уже есть (строкой или объектом): шага нет', async () => {
    expect(find(await planFor(clientWith([group({ Stack: 'Write' })])))).toHaveLength(0);
    expect(find(await planFor(clientWith([group({ Stack: { level: 'Write', specific: [] } })])))).toHaveLength(0);
  });

  it('Read, нет права или нет all: шаг первым в плане с данными для применения', async () => {
    for (const all of [{ Stack: { level: 'Read', specific: [] } }, {}, undefined]) {
      const p = await planFor(clientWith([group(all)]));
      expect(find(p)).toHaveLength(1);
      expect(p.steps[0]).toMatchObject({ id: 'service:service.permissions', data: { group_id: 'g1', level: 'Write' }, dangerous: false });
    }
  });

  it('группы нет (мастер не пройден) или клиент без метода: шага нет', async () => {
    expect(find(await planFor(clientWith([])))).toHaveLength(0);
    expect(find(await planFor({} as StackApi))).toHaveLength(0);
  });

  it('после применения (Write) повторный план без шага; применение шлёт Write по _id группы', async () => {
    const c = clientWith([group({ Stack: 'Read' })]);
    const step = (await planFor(c)).steps[0];
    await applyServicePermissions(step, c);
    expect(c.updatePermissionOnResourceType).toHaveBeenCalledWith({ group: 'g1', resource_type: 'Stack', level: 'Write' });
    expect(find(await planFor(clientWith([group({ Stack: 'Write' })])))).toHaveLength(0);
  });

  it('тело запроса Komodo: Write строкой, Read с specific', async () => {
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: { body: string }) => { calls.push(JSON.parse(init.body)); return new Response('{}'); });
    const k = new KomodoClient({ baseUrl: 'https://k.test', auth: { type: 'jwt', jwt: 'J' } });
    await k.updatePermissionOnResourceType({ group: 'g1', resource_type: 'Stack', level: 'Write' });
    await k.updatePermissionOnResourceType({ group: 'g1', resource_type: 'Server', level: 'Read', specific: ['Terminal'] });
    expect(calls).toEqual([
      { type: 'UpdatePermissionOnResourceType', params: { user_target: { type: 'UserGroup', id: 'g1' }, resource_type: 'Stack', permission: 'Write' } },
      { type: 'UpdatePermissionOnResourceType', params: { user_target: { type: 'UserGroup', id: 'g1' }, resource_type: 'Server', permission: { level: 'Read', specific: ['Terminal'] } } },
    ]);
  });
});
