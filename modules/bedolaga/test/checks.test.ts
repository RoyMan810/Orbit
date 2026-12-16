import { describe, expect, it } from 'vitest';
import { renderChecks } from '../../../server/src/monitoring/checks.ts';
import { registry as makeRegistry, t1, t2 } from './topologies.ts';

const registry = makeRegistry();
const ids = (t: Parameters<typeof renderChecks>[0]) => {
  const r = renderChecks(t, registry);
  expect(r.errors).toEqual([]);
  return r.checks.filter((c) => c.module === 'bedolaga').map((c) => c.id);
};

describe('bedolaga: шаблоны checks', () => {
  it('polling: только кабинет', () => {
    expect(ids(t2('polling'))).toEqual(['https.bot1.cabinet']);
  });
  it('webhook: бот (/health) и кабинет', () => {
    const r = renderChecks(t2('webhook'), registry);
    expect(r.checks.filter((c) => c.module === 'bedolaga').map((c) => c.id).sort()).toEqual(['https.bot1.bot', 'https.bot1.cabinet']);
    const bot = r.checks.find((c) => c.id === 'https.bot1.bot')!;
    expect(bot).toMatchObject({ object: 'service:bot1:bedolaga.bot', depends: ['server:bot1'] });
    expect(bot.endpoint.url).toBe('https://bot.example.com/health');
    expect(bot.endpoint.conditions).toContain('[CERTIFICATE_EXPIRATION] > 168h');
  });
  it('без роли cabinet проверки кабинета нет', () => {
    const t = t1();
    t.servers[0].roles = t.servers[0].roles.filter((x) => x !== 'cabinet');
    expect(ids(t)).toEqual([]);
  });
});
