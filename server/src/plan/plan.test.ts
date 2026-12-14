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

describe('порядок ingress и хуков', () => {
  it('wire/health ролей сервера идут после шагов ingress этого сервера', () => {
    const ids = plan().steps.map((s) => s.id);
    const ingressLast = Math.max(...ids.map((id, i) => (id.startsWith('main-ingress:') && !id.includes(':hook:') ? i : -1)));
    const late = ids.map((id, i) => (/:hook:(wire|health)$/.test(id) && !id.startsWith('main-ingress') ? i : -1)).filter((i) => i >= 0);
    expect(late.length).toBeGreaterThan(0);
    for (const i of late) expect(i).toBeGreaterThan(ingressLast);
  });
});

describe('стек частичного применения', () => {
  it('сервер, уже убранный из топологии, показан по имени стека, а не id Komodo', () => {
    const registry = fixtureRegistry();
    const stack = { config: { server_id: 'k123' } } as never;
    const p = buildPlan({ topology: singleServer(), applied: null, registry, orbitStacks: ['gone-ingress'], komodo: { stacks: { 'gone-ingress': stack }, variables: [] } });
    expect(p.steps.find((s) => s.id === 'gone-ingress:stack.remove')!.server).toBe('gone');
  });
});
