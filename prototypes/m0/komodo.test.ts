import { afterEach, describe, expect, it, vi } from 'vitest';
import { KomodoClient, parseTerminalStream } from './komodo.ts';

const client = new KomodoClient({ baseUrl: 'https://k.test', apiKey: 'K', apiSecret: 'S' });
afterEach(() => vi.unstubAllGlobals());

describe('KomodoClient', () => {
  it('шлёт заголовки и тело {type, params}', async () => {
    const f = vi.fn().mockResolvedValue(new Response('[{"id":"1","name":"a"}]'));
    vi.stubGlobal('fetch', f);
    expect(await client.listServers()).toEqual([{ id: '1', name: 'a' }]);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://k.test/read');
    expect(init.headers).toMatchObject({ 'X-Api-Key': 'K', 'X-Api-Secret': 'S' });
    expect(JSON.parse(init.body)).toEqual({ type: 'ListServers', params: {} });
  });

  it('бросает ошибку с кодом и телом на 500', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('bad token', { status: 500 })));
    await expect(client.call('read', 'GetVersion', {})).rejects.toThrow(/500.*bad token/);
  });

  it('executeTerminal: тело запроса и разбор потока', async () => {
    const f = vi.fn().mockResolvedValue(new Response('Linux x\n__KOMODO_EXIT_CODE:0\n'));
    vi.stubGlobal('fetch', f);
    expect(await client.executeTerminal('srv', 'uname -a')).toEqual({ lines: ['Linux x'], exitCode: 0 });
    expect(f.mock.calls[0][0]).toBe('https://k.test/terminal/execute');
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({
      target: { type: 'Server', params: { server: 'srv' } },
      command: 'uname -a',
      init: { command: 'bash', recreate: 'Always' },
    });
  });
});

describe('parseTerminalStream', () => {
  it('извлекает код выхода', () => {
    expect(parseTerminalStream('a\nb\n__KOMODO_EXIT_CODE:3\n')).toEqual({ lines: ['a', 'b'], exitCode: 3 });
  });
  it('без маркера код неизвестен', () => {
    expect(parseTerminalStream('a\n')).toEqual({ lines: ['a'], exitCode: null });
  });
  it('пустой или нечисловой маркер не считается успехом', () => {
    expect(parseTerminalStream('a\n__KOMODO_EXIT_CODE:\n').exitCode).toBeNull();
    expect(parseTerminalStream('a\n__KOMODO_EXIT_CODE:x1\n').exitCode).toBeNull();
    expect(parseTerminalStream('__KOMODO_EXIT_CODE:-1\n').exitCode).toBe(-1);
  });
});
