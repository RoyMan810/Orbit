import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemnawaveClient, redactInbound } from './remnawave.ts';

const client = new RemnawaveClient({ baseUrl: 'https://p.test', token: 'T' });
afterEach(() => vi.unstubAllGlobals());

describe('RemnawaveClient', () => {
  it('заголовки, разворачивание response', async () => {
    const f = vi.fn().mockResolvedValue(new Response('{"response":{"secretKey":"s","pubKey":"p"}}'));
    vi.stubGlobal('fetch', f);
    expect(await client.getKeygen()).toEqual({ secretKey: 's', pubKey: 'p' });
    expect(f.mock.calls[0][1].headers).toMatchObject({
      Authorization: 'Bearer T',
      'X-Forwarded-For': expect.any(String),
      'X-Forwarded-Proto': 'https',
    });
  });

  it('createNode передаёт port явно', async () => {
    const f = vi.fn().mockResolvedValue(new Response('{"response":{}}'));
    vi.stubGlobal('fetch', f);
    await client.createNode({ name: 'n', address: '1.2.3.4', port: 2222, profileUuid: 'p', inboundUuids: ['i'] });
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({
      name: 'n',
      address: '1.2.3.4',
      port: 2222,
      configProfile: { activeConfigProfileUuid: 'p', activeInbounds: ['i'] },
    });
  });

  it('getSubscription шлёт User-Agent и возвращает текст', async () => {
    const f = vi.fn().mockResolvedValue(new Response('{"x":1}'));
    vi.stubGlobal('fetch', f);
    expect(await client.getSubscription('abc', 'json')).toBe('{"x":1}');
    expect(f.mock.calls[0][0]).toBe('https://p.test/api/sub/abc/json');
    expect(f.mock.calls[0][1].headers['User-Agent']).toBeTruthy();
  });

  it('ошибка на не-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('no', { status: 403 })));
    await expect(client.getKeygen()).rejects.toThrow(/403/);
  });
});

describe('redactInbound', () => {
  it('убирает privateKey и ключи TLS на любой глубине', () => {
    const out = redactInbound([
      { tag: 't', rawInbound: { streamSettings: { realitySettings: { privateKey: 'SECRET', shortIds: ['a'] } } } },
      { rawInbound: { tlsSettings: { certificates: [{ key: ['K'], certificate: ['C'] }] } } },
      { rawInbound: { settings: { obfs: { password: 'PW' }, secretKey: 'SK' } } },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/SECRET|"K"|"C"|PW|SK/);
    expect(JSON.stringify(out)).toContain('shortIds');
  });
});
