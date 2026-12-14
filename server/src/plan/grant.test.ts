// CR-22: шаг grant в плане, проверка R6 и применение (Variable потребителя, секрет вне логов).
import { describe, expect, it } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { runApply, type ApplyEvent } from '../apply/apply.ts';
import { openDb } from '../db/index.ts';
import { validateTopology } from '../topology/validate.ts';
import { buildPlan } from './plan.ts';

const topo = () => {
  const t = singleServer();
  t.servers[0].roles.push('test-consumer');
  t.modules['test-consumer'] = {};
  return t;
};
const plan = (variables: string[] = [], registry = fixtureRegistry()) => buildPlan({ topology: topo(), applied: null, registry, komodo: { stacks: {}, variables } });
const GRANT = 'main-test-consumer:hook:grant:API_TOKEN';

describe('шаг grant в плане', () => {
  it('есть, если Variable потребителя нет: после wire/health поставщика, перед стеком потребителя, без install и variable.create', () => {
    const ids = plan().steps.map((s) => s.id);
    expect(ids).toContain(GRANT);
    expect(ids.indexOf(GRANT)).toBeGreaterThan(ids.indexOf('main-test-panel:stack.deploy'));
    expect(ids.indexOf(GRANT)).toBeLessThan(ids.indexOf('main-test-consumer:stack.create'));
    expect(ids.filter((i) => i.startsWith('main-test-consumer:')).slice(0, 1)).toEqual([GRANT]);
    expect(ids.some((i) => i.includes('test-consumer:hook:install') || i.includes('variable.create:TEST_CONSUMER'))).toBe(false);
    const d = plan().steps.find((s) => s.id === GRANT)!.data!;
    expect(d).toMatchObject({ hook: 'grant', module: 'test-panel', role: 'test-panel', server: 'main', scopes: ['a:read', 'b:read'], variable: 'TEST_CONSUMER_API_TOKEN', consumer: { module: 'test-consumer', role: 'test-consumer', server: 'main' } });
  });
  it('нет, если Variable уже есть (повтор не выпускает второй токен)', () => {
    expect(plan(['TEST_CONSUMER_API_TOKEN']).steps.some((s) => s.id === GRANT)).toBe(false);
  });
});

describe('R6: поставщик без хука grant', () => {
  it('ошибка проверки топологии с понятным текстом', () => {
    const registry = fixtureRegistry();
    expect(validateTopology(topo(), registry).filter((i) => i.rule === 'R6')).toEqual([]);
    delete registry.get('test-panel')!.hooks!.grant;
    const r6 = validateTopology(topo(), registry).filter((i) => i.rule === 'R6');
    expect(r6).toHaveLength(1);
    expect(r6[0].message).toContain('нет хука grant');
  });
});

describe('применение grant', () => {
  it('значение сохраняется в Variable потребителя и не попадает в события и журнал', async () => {
    const step = plan().steps.find((s) => s.id === GRANT)!;
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const events: ApplyEvent[] = [];
    const status = await runApply({ db, client: k.api as never, registry: fixtureRegistry(), topology: topo(), applied: null, plan: { steps: [step], hash: '' }, replan: async () => ({ steps: [], hash: '' }), author: 'a', procedure: 1, emit: (e) => events.push(e), poll: { intervalMs: 1 } });
    expect(status).toBe('succeeded');
    const secret = 'tok-test-consumer-a:read+b:read';
    expect(k.variables.get('TEST_CONSUMER_API_TOKEN')).toBe(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain(secret);
  });
});
