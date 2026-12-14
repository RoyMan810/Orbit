import { describe, expect, it } from 'vitest';
import { fixtureRegistry, singleServer, twoServers } from '../../test/topology-fixtures.ts';
import { buildPlan } from './plan.ts';

const plan = (t = singleServer()) => {
  const registry = fixtureRegistry();
  registry.get('ingress-test')!.roles.ingress.restart_dangerous = true;
  return buildPlan({ topology: t, applied: null, registry, komodo: { stacks: {}, variables: [] } });
};

describe('захват контроллера', () => {
  it('первый deploy ingress на сервере контроллера опасный', () => {
    const d = plan().steps.find((s) => s.id === 'main-ingress:stack.deploy')!;
    expect(d.dangerous).toBe(true);
    expect(d.summary).toContain('захват');
  });
  it('ingress на другом сервере: первый запуск не опасен', () => {
    const d = plan(twoServers()).steps.find((s) => s.id === 'sub-ingress:stack.deploy')!;
    expect(d.dangerous).toBe(false);
  });
});
