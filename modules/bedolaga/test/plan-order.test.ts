import { describe, expect, it } from 'vitest';
import { buildPlan } from '../../../server/src/plan/plan.ts';
import { registry, t2 } from './topologies.ts';

describe('порядок шагов bedolaga на T2', () => {
  it('панель → grant токена → бот → кабинет', () => {
    const ids = buildPlan({ topology: t2(), applied: null, registry: registry(), komodo: { stacks: {}, variables: ['BEDOLAGA_BOT_TOKEN'] } }).steps.map((s) => s.id);
    const at = (re: RegExp) => ids.findIndex((id) => re.test(id));
    const panel = at(/^main-panel:stack\./);
    const wire = at(/main-panel:hook:wire$/);
    const grant = at(/bot1-bot:hook:grant:REMNAWAVE_API_KEY$/);
    const bot = at(/^bot1-bot:stack\./);
    const cabinet = at(/^bot1-cabinet:stack\./);
    for (const [name, i] of Object.entries({ panel, wire, grant, bot, cabinet })) expect(i, name).toBeGreaterThanOrEqual(0);
    expect(panel).toBeLessThan(wire);
    expect(wire).toBeLessThan(grant);
    expect(grant).toBeLessThan(bot);
    expect(bot).toBeLessThan(cabinet);
  });
});
