// Перевыпуск токенов кнопкой (CR-48): хук grant с rotate. issue не трогает прежние, revoke убирает только свои.
import { describe, expect, it } from 'vitest';
import { buildContext } from '../../../server/src/render/context.ts';
import type { HookInput } from '../../../server/src/hooks/runner.ts';
import { execute } from '../hooks/lib/io.ts';
import { grant, type Rotation } from '../hooks/lib/handlers.ts';
import { fakePanel } from './fake-panel.ts';
import { registry as makeRegistry, t1 } from './topologies.ts';

const registry = makeRegistry();
const call = async (p: ReturnType<typeof fakePanel>, role: string, action?: Rotation['action'], id = 'r1', module = 'remnawave') => {
  const g = { capability: 'remnawave.api', scopes: module === 'remnawave' ? [] : ['system:read'], consumer: { module, role, server: 'main' }, ...(action ? { rotate: { action, id } } : {}) };
  const input: HookInput = { hook: 'grant', module: 'remnawave', role: 'panel', server: 'main', context: buildContext(t1(), registry, 'main', 'panel'), secrets: { ADMIN_PASSWORD: 'Pw-1' }, grant: g };
  const r = await execute(grant, input, p.deps);
  return { code: r.code, ...(r.out ? (JSON.parse(r.out) as { status: string; secret?: string; message?: string }) : { status: 'unknown' as const, secret: undefined, message: r.err }) };
};
const names = (p: ReturnType<typeof fakePanel>) => [...p.state.tokenInfo.values()].map((t) => t.name).sort();
const seed = (p: ReturnType<typeof fakePanel>, name: string) => {
  p.state.tokens.set(`old-${name}`, ['system:read']);
  p.state.tokenInfo.set(`old-${name}`, { uuid: `u-${name}`, name });
};
const FOREIGN = ['orbit-bedolaga-bot', 'orbit-subpage-2026-01-01', 'manual'];

describe('перевыпуск токенов', () => {
  it('issue оставляет прежний, revoke убирает только семейство потребителя; discard убирает новый', async () => {
    const p = fakePanel();
    for (const n of ['orbit-2026-01-01-10-00-00', ...FOREIGN]) seed(p, n);
    const issued = await call(p, 'api', 'issue');
    expect(issued.secret).toBeTruthy();
    expect(names(p)).toContain('orbit-2026-01-01-10-00-00');
    expect((await call(p, 'api', 'revoke')).status).toBe('ok');
    expect(names(p)).toEqual(['manual', 'orbit-bedolaga-bot', 'orbit-r1', 'orbit-subpage-2026-01-01']);
    expect((await call(p, 'api', 'discard')).status).toBe('ok');
    expect(names(p)).not.toContain('orbit-r1');
  });

  it('повтор issue не копит токены; revoke без нового токена ничего не отзывает', async () => {
    const p = fakePanel();
    seed(p, 'orbit-subpage-2026-01-01');
    expect((await call(p, 'subscription-page', 'revoke')).status).toBe('fail');
    await call(p, 'subscription-page', 'issue');
    await call(p, 'subscription-page', 'issue');
    expect(names(p)).toEqual(['orbit-subpage-2026-01-01', 'orbit-subpage-r1']);
    await call(p, 'subscription-page', 'revoke');
    expect(names(p)).toEqual(['orbit-subpage-r1']);
  });

  it('обычный grant (после восстановления) убирает и выпущенные кнопкой; имя не длиннее 30', async () => {
    const p = fakePanel();
    await call(p, 'a-very-long-consumer-role', 'issue', 'rzzzzzzzz', 'bedolaga');
    expect(names(p)[0].length).toBeLessThanOrEqual(30);
    await call(p, 'a-very-long-consumer-role', undefined, 'r1', 'bedolaga');
    expect(p.state.tokenInfo.size).toBe(1);
  });

  it('обрыв выпуска: код 10; не прошедший проверку новый токен удаляется', async () => {
    const p = fakePanel();
    seed(p, 'orbit-2026-01-01-10-00-00');
    p.state.tokenCreateFails = true;
    expect((await call(p, 'api', 'issue')).code).toBe(10);
    p.state.tokenCreateFails = false;
    const fetch = p.deps.fetch;
    p.deps.fetch = (async (url: string, init?: RequestInit) => (String(url).endsWith('/api/system/metadata') ? new Response(null, { status: 401 }) : fetch(url, init))) as typeof fetch;
    expect((await call(p, 'api', 'issue')).status).toBe('fail');
    expect(names(p)).toEqual(['orbit-2026-01-01-10-00-00']);
  });
});
