import { afterEach, expect, it, vi } from 'vitest';
import { ApiError, interruptedRemoval, lostRun, runningProcedure, saveDraft } from './api.ts';
import type { Topology } from './lib.ts';

afterEach(() => vi.unstubAllGlobals());

it('saveDraft отдаёт topology сервера с маркерами, а не отправленный открытый текст', async () => {
  const marker = { $secret: 'set', rev: 5 };
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ topology: { modules: { m: { config: { token: marker } } } }, issues: [] }) });
  vi.stubGlobal('fetch', fetchMock);
  const sent = { modules: { m: { config: { token: 'plain-secret' } } } } as unknown as Topology;
  const d = await saveDraft(sent);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).modules.m.config.token).toBe('plain-secret');
  expect(JSON.stringify(d.topology)).not.toContain('plain-secret');
  expect(d.topology.modules.m.config?.token).toEqual(marker);
});

it('потерянный ответ на запуск: идущая процедура из журнала; отказ сервера не потеря', async () => {
  const procedures = [{ id: 7, kind: 'apply', status: 'succeeded' }, { id: 6, kind: 'backup.run', status: 'running' }, { id: 5, kind: 'apply', status: 'running' }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ procedures }) }));
  expect(await lostRun(new Error('обрыв'), 'apply')).toEqual({ id: 5 });
  expect(await lostRun(new ApiError(504, {}), 'backup.verify')).toEqual({ id: null });
  expect(await lostRun(new ApiError(409, { error: 'busy' }), 'apply')).toBeNull();
  expect(await lostRun(new ApiError(502, { error: 'komodo_unavailable' }), 'apply')).toBeNull();
});

it('применение принято, но в журнал ещё не записано: ждём запись; без применения не ждём', async () => {
  const reply = (applying: boolean, procedures: object[] = []) => ({ ok: true, json: async () => ({ procedures, applying }) });
  const fetchMock = vi.fn().mockResolvedValueOnce(reply(true)).mockResolvedValueOnce(reply(true, [{ id: 9, kind: 'apply', status: 'running' }])).mockResolvedValue(reply(false));
  vi.stubGlobal('fetch', fetchMock);
  expect(await runningProcedure('apply', 0)).toBe(9);
  expect(await runningProcedure('apply', 0)).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('незаконченное удаление: только последнее применение и только не успешное', async () => {
  const of = async (...applies: [string, string?][]) => {
    const rows = applies.map(([status, name], i) => ({ id: 9 - i, kind: 'apply', status, details: JSON.stringify({ plan: {}, ...(name ? { remove_server: { id: null, name } } : {}) }) }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => (url === '/api/journal' ? { procedures: [{ id: 10, kind: 'backup.run', status: 'failed' }, ...rows] } : rows.find((r) => url === `/api/procedures/${r.id}`)) })));
    return interruptedRemoval();
  };
  for (const s of ['failed', 'unknown', 'running']) expect(await of([s, 'n1'], ['succeeded'])).toBe('n1');
  expect(await of(['succeeded'], ['failed', 'n1'])).toBeUndefined();
  expect(await of(['failed'], ['failed', 'n1'])).toBeUndefined();
  expect(await of(['succeeded', 'n1'])).toBeUndefined();
  expect(await of()).toBeUndefined();
});

it('журнал не прочитан: это не «ничего не идёт», а ошибка; потерянный запуск остаётся без номера', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  await expect(runningProcedure('apply', 0)).rejects.toThrow('Нет связи с Orbit');
  expect(await lostRun(new Error('обрыв'), 'apply')).toEqual({ id: null });
});

it('обрыв сети даёт понятное сообщение, а не «Failed to fetch»', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  await expect(saveDraft({} as Topology)).rejects.toThrow('Нет связи с Orbit');
});
