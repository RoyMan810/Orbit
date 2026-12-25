// Перевыпуск токенов (CR-48): хук grant удаляет только uuid, выпущенные этим контроллером, и не трогает чужие и ручные.
import { describe, expect, it } from 'vitest';
import { buildContext } from '../../../server/src/render/context.ts';
import type { GrantInput, HookInput, HookOutput } from '../../../server/src/hooks/runner.ts';
import { execute } from '../hooks/lib/io.ts';
import { grant } from '../hooks/lib/handlers.ts';
import { fakePanel } from './fake-panel.ts';
import { registry as makeRegistry, t1 } from './topologies.ts';

const registry = makeRegistry();
type Panel = ReturnType<typeof fakePanel>;
const call = async (p: Panel, g: Partial<GrantInput> & { role: string; secret: string; module?: string }) => {
  const { role, secret, module = 'remnawave', ...rest } = g;
  const full: GrantInput = { capability: 'remnawave.api', scopes: module === 'remnawave' ? [] : ['system:read'], consumer: { module, role, server: 'main' }, secret, ...rest };
  const input: HookInput = { hook: 'grant', module: 'remnawave', role: 'panel', server: 'main', context: buildContext(t1(), registry, 'main', 'panel'), secrets: { ADMIN_PASSWORD: 'Pw-1' }, grant: full };
  const r = await execute(grant, input, p.deps);
  return { code: r.code, ...(r.out ? (JSON.parse(r.out) as HookOutput) : { status: 'unknown' as const, secret: undefined, token: undefined, manual: undefined, also: undefined, message: r.err }) };
};
const names = (p: Panel) => [...p.state.tokenInfo.values()].map((t) => t.name).sort();
const seed = (p: Panel, name: string) => {
  p.state.tokens.set(`old-${name}`, ['system:read']);
  p.state.tokenInfo.set(`old-${name}`, { uuid: `u-${name}`, name });
};
const API = { role: 'panel', secret: 'API_TOKEN' };
const SUB = { role: 'subscription-page', secret: 'SUB_API_TOKEN' };
/** Токены другого контроллера и ручные: имена того же вида. */
const FOREIGN = ['manual', 'orbit-2026-02-02-10-00-00', 'orbit-bedolaga-bot', 'orbit-subpage-2026-01-01'];

describe('перевыпуск токенов', () => {
  it('revoke удаляет только перечисленные uuid; чужие токены того же вида остаются', async () => {
    const p = fakePanel();
    for (const n of ['orbit-mine', ...FOREIGN]) seed(p, n);
    const issued = await call(p, { ...API, rotate: { action: 'issue', id: 'r1' } });
    expect(issued.token).toMatchObject({ name: 'orbit-r1' });
    expect(names(p)).toContain('orbit-mine');
    const r = await call(p, { ...API, rotate: { action: 'revoke', id: 'r1' }, revoke: ['u-orbit-mine', 'u-gone-already'], keep: issued.token!.id });
    expect(r).toMatchObject({ status: 'ok', revoked: ['u-orbit-mine', 'u-gone-already'], manual: [] });
    expect(names(p)).toEqual([...FOREIGN, 'orbit-r1'].sort());
  });

  it('прежний выпущен до учёта uuid: по имени ничего не удаляется, имена называются для ручного удаления', async () => {
    const p = fakePanel();
    for (const n of FOREIGN) seed(p, n);
    const issued = await call(p, { ...SUB, rotate: { action: 'issue', id: 'r1' } });
    const r = await call(p, { ...SUB, rotate: { action: 'revoke', id: 'r1' }, revoke: [], keep: issued.token!.id, legacy: true });
    expect(r.manual).toEqual(['orbit-subpage-2026-01-01']);
    expect(r.message).toContain('удалите в панели вручную');
    expect(names(p)).toEqual([...FOREIGN, 'orbit-subpage-r1'].sort());
  });

  it('действующего токена нет, а прежние есть: отзыв отклонён; нет и прежних: уже отозвано', async () => {
    const p = fakePanel();
    seed(p, 'orbit-mine');
    expect((await call(p, { ...API, rotate: { action: 'revoke', id: 'r1' }, revoke: ['u-orbit-mine'], keep: 'u-lost' })).status).toBe('fail');
    expect(names(p)).toEqual(['orbit-mine']);
    expect((await call(p, { ...API, rotate: { action: 'revoke', id: 'r1' }, revoke: ['u-absent'], keep: 'u-lost' })).status).toBe('ok');
  });

  it('повтор issue ничего не удаляет и называет прошлую попытку в also; discard убирает только новый', async () => {
    const p = fakePanel();
    const first = await call(p, { ...SUB, rotate: { action: 'issue', id: 'r1' } });
    const second = await call(p, { ...SUB, rotate: { action: 'issue', id: 'r1' } });
    expect(second.also).toEqual([first.token]);
    expect(p.state.tokenInfo.size).toBe(2);
    await call(p, { ...SUB, rotate: { action: 'discard', id: 'r1' }, revoke: [second.token!.id] });
    expect([...p.state.tokenInfo.values()].map((t) => t.uuid)).toEqual([first.token!.id]);
  });

  it('обычный grant удаляет только переданные uuid; имя не длиннее 30', async () => {
    const p = fakePanel();
    const role = { module: 'bedolaga', role: 'a-very-long-consumer-role', secret: 'KEY' };
    const a = await call(p, { ...role, rotate: { action: 'issue', id: 'rzzzzzzzz' } });
    expect(a.token!.name.length).toBeLessThanOrEqual(30);
    seed(p, 'manual');
    await call(p, { ...role, revoke: [a.token!.id] });
    expect(p.state.tokenInfo.size).toBe(2);
  });

  it('обрыв выпуска: код 10; не прошедший проверку новый токен удаляется', async () => {
    const p = fakePanel();
    seed(p, 'orbit-mine');
    p.state.tokenCreateFails = true;
    expect((await call(p, { ...API, rotate: { action: 'issue', id: 'r1' } })).code).toBe(10);
    p.state.tokenCreateFails = false;
    const fetch = p.deps.fetch;
    p.deps.fetch = (async (url: string, init?: RequestInit) => (String(url).endsWith('/api/system/metadata') ? new Response(null, { status: 401 }) : fetch(url, init))) as typeof fetch;
    expect((await call(p, { ...API, rotate: { action: 'issue', id: 'r1' } })).status).toBe('fail');
    expect(names(p)).toEqual(['orbit-mine']);
  });
});
