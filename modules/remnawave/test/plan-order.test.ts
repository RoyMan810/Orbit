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

describe('панель на сервере, который в топологии идёт позже (перенос A11)', () => {
  it('стеки страницы подписки и ноды на первом сервере идут после запуска панели', () => {
    const t = t1(true);
    t.servers[0].roles = t.servers[0].roles.filter((r) => r !== 'panel');
    t.servers.push({ id: 'zz', address: '203.0.113.13', roles: ['ingress', 'panel'], ingress: 'nginx' });
    t.modules.backup = { config: {} };
    const ids = idsOf(t).map((s) => s.id);
    const deploy = ids.indexOf('zz-panel:stack.deploy');
    expect(deploy).toBeGreaterThanOrEqual(0);
    // стек бэкапа раньше хуков ролей с данными: восстановление нужно и тогда, когда health роли не проходит на пустой БД (A11)
    const backup = ids.indexOf('zz-backup:stack.deploy');
    expect(backup).toBeGreaterThanOrEqual(0);
    expect(backup).toBeLessThan(ids.indexOf('zz-panel:hook:health'));
    for (const s of ['main-subscription-page', 'main-node']) {
      const first = ids.findIndex((id) => id.startsWith(`${s}:`));
      expect(first, s).toBeGreaterThan(deploy);
    }
  });
});
