import { describe, expect, it } from 'vitest';
import { buildPlan } from '../../../server/src/plan/plan.ts';
import { registry, t1, t3 } from './topologies.ts';

const idsOf = (t = t1()) => buildPlan({ topology: t, applied: null, registry: registry(), komodo: { stacks: {}, variables: [] } }).steps;

describe('порядок шагов на настоящих модулях', () => {
  for (const [name, topo] of [['T1', t1], ['T3', t3]] as const) {
    it(`${name}: ingress сервера до первого wire/health на нём; install страницы после wire панели`, () => {
      const steps = idsOf(topo());
      const ids = steps.map((s) => s.id);
      const late = (s: { id: string; kind: string }) => s.kind === 'hook' && /:hook:(wire|health)$/.test(s.id);
      for (const server of new Set(steps.map((s) => s.server))) {
        const own = steps.filter((s) => s.server === server);
        const ing = own.filter((s) => s.stack.endsWith('-ingress') && s.kind !== 'hook').map((s) => steps.indexOf(s));
        const first = steps.findIndex((s) => s.server === server && late(s) && !s.stack.endsWith('-ingress'));
        if (ing.length && first >= 0) expect(Math.max(...ing), server).toBeLessThan(first);
      }
      const wire = ids.findIndex((id) => id.endsWith('-panel:hook:wire'));
      const sub = ids.findIndex((id) => id.includes('subscription') && id.endsWith(':hook:install'));
      expect(wire).toBeGreaterThanOrEqual(0);
      expect(sub).toBeGreaterThan(wire);
    });
  }
});
