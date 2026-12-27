import { afterEach, expect, it, vi } from 'vitest';
import { saveDraft } from './api.ts';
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

it('обрыв сети даёт понятное сообщение, а не «Failed to fetch»', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  await expect(saveDraft({} as Topology)).rejects.toThrow('Нет связи с Orbit');
});
