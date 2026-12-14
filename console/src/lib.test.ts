import { describe, expect, it } from 'vitest';
import { applyOptions, groupSteps, issuesAt, parseDiff, setRole, type Issue, type Topology } from './lib.ts';

const issue = (path: string): Issue => ({ rule: 'R1', severity: 'error', path, message: 'm', hint: 'h' });

describe('issuesAt', () => {
  const list = [issue('servers[0]'), issue('servers[0].roles[1]'), issue('servers[01]'), issue('domains.panel')];
  it('точное совпадение', () => expect(issuesAt(list, 'servers[0]')).toHaveLength(1));
  it('вложенные не путает с похожими префиксами', () => expect(issuesAt(list, 'servers[0]', true).map((i) => i.path)).toEqual(['servers[0]', 'servers[0].roles[1]']));
});

describe('parseDiff', () => {
  it('классифицирует строки', () => {
    expect(parseDiff('--- было\n+++ стало\n@@ -1 +1 @@\n-a\n+b\n c').map((l) => l.kind)).toEqual(['meta', 'meta', 'hunk', 'del', 'add', 'ctx']);
  });
});

describe('applyOptions', () => {
  const schema = { $schema: 'x', type: 'object', properties: { profile: { type: 'string', title: 'P' }, other: { type: 'string' } } };
  it('скаляры в enum', () => {
    const r = applyOptions(schema, { profile: ['a', 'b'] }) as { $schema?: string; properties: Record<string, Record<string, unknown>> };
    expect(r.$schema).toBeUndefined();
    expect(r.properties.profile).toEqual({ type: 'string', title: 'P', enum: ['a', 'b'] });
    expect(r.properties.other).toEqual({ type: 'string' });
  });
  it('{const,title} (ответ хука remnawave) в oneOf, неизвестные поля игнорируются', () => {
    const r = applyOptions(schema, { profile: [{ const: 'u1', title: 'Основной' }], nope: ['x'] }) as { properties: Record<string, Record<string, unknown>> };
    expect(r.properties.profile.oneOf).toEqual([{ const: 'u1', title: 'Основной' }]);
    expect(r.properties.nope).toBeUndefined();
  });
});

describe('setRole и groupSteps', () => {
  const t: Topology = { version: 1, servers: [{ id: 'a', roles: ['x'], role_config: { x: { k: 1 } } }], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
  it('добавляет без дублей и убирает с role_config', () => {
    expect(setRole(setRole(t, 'a', 'y', true), 'a', 'y', true).servers[0].roles).toEqual(['x', 'y']);
    expect(setRole(t, 'a', 'x', false).servers[0]).toEqual({ id: 'a', roles: [], role_config: {} });
  });
  it('группирует шаги', () => {
    const g = groupSteps([{ server: 'a', stack: 's1' }, { server: 'b', stack: 's2' }, { server: 'a', stack: 's1' }]);
    expect(g.map((x) => [x.server, x.stacks[0].steps.length])).toEqual([['a', 2], ['b', 1]]);
  });
});
