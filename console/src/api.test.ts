import { afterEach, expect, it, vi } from 'vitest';
import { ApiError, lostRun, saveDraft } from './api.ts';
import type { Topology } from './lib.ts';

afterEach(() => vi.unstubAllGlobals());

it('saveDraft отдаёт topology сервера с маркерами, а не отправленный открытый текст', async () => {
  const marker = { $secret: 'set', rev: 5 };
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ topology: { modules: { m: { config: { token: marker } } } }, issues: [] }) });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('dispatchEvent', vi.fn()); // в node нет window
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

it('обрыв сети даёт понятное сообщение, а не «Failed to fetch»', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  await expect(saveDraft({} as Topology)).rejects.toThrow('Нет связи с Orbit');
});
