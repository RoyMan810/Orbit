import { afterEach, describe, expect, it, vi } from 'vitest';
import { KomodoClient, KomodoError, getUser, parseTerminalStream } from './client.ts';
import { completeTotpLogin, loginLocalUser } from './auth.ts';

const base = 'https://k.test';
const keyClient = new KomodoClient({ baseUrl: base, auth: { type: 'apiKey', apiKey: 'K', apiSecret: 'S' } });
const jwtClient = new KomodoClient({ baseUrl: base, auth: { type: 'jwt', jwt: 'J' } });
const mockFetch = (res: Response) => {
  const f = vi.fn().mockImplementation(() => Promise.resolve(res.clone()));
  vi.stubGlobal('fetch', f);
  return f;
};
afterEach(() => vi.unstubAllGlobals());

describe('KomodoClient', () => {
  it('ключ: заголовки X-Api-* и тело {type, params}', async () => {
    const f = mockFetch(new Response('[{"id":"1","name":"a","info":{"state":"Ok"}}]'));
    expect((await keyClient.listServers())[0].info.state).toBe('Ok');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://k.test/read');
    expect(init.headers).toMatchObject({ 'X-Api-Key': 'K', 'X-Api-Secret': 'S' });
    expect(JSON.parse(init.body)).toEqual({ type: 'ListServers', params: {} });
  });

  it('JWT: Authorization Bearer без ключей', async () => {
    const f = mockFetch(new Response('{"version":"2.3.4"}'));
    expect(await jwtClient.getVersion()).toEqual({ version: '2.3.4' });
    expect(f.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer J' });
    expect(f.mock.calls[0][1].headers['X-Api-Key']).toBeUndefined();
  });

  it('типизированные методы формируют нужные запросы', async () => {
    const f = mockFetch(new Response('{}'));
    await keyClient.createOnboardingKey({ name: 'n', expires: 0 });
    await keyClient.deleteOnboardingKey('pub');
    await keyClient.createVariable({ name: 'V', value: 'x', is_secret: true });
    await keyClient.updateServer('s1', { mem_warning: 60 });
    const bodies = f.mock.calls.map((c) => JSON.parse(c[1].body));
    expect(bodies[0]).toEqual({ type: 'CreateOnboardingKey', params: { name: 'n', expires: 0 } });
    expect(bodies[1]).toEqual({ type: 'DeleteOnboardingKey', params: { public_key: 'pub' } });
    expect(bodies[2]).toEqual({ type: 'CreateVariable', params: { name: 'V', value: 'x', is_secret: true } });
    expect(bodies[3]).toEqual({ type: 'UpdateServer', params: { id: 's1', config: { mem_warning: 60 } } });
    expect(f.mock.calls[0][0]).toBe('https://k.test/write');
  });

  it('KomodoError со статусом и текстом на 500', async () => {
    mockFetch(new Response('bad token', { status: 500 }));
    const err = (await keyClient.call("read", "GetVersion").catch((e: unknown) => e)) as KomodoError;
    expect(err).toBeInstanceOf(KomodoError);
    expect(err).toMatchObject({ status: 500, body: 'bad token' });
    expect(err.message).toMatch(/500.*bad token/);
  });

  it('executeTerminal: запросы к одному терминалу по очереди, к другому сразу; сбой не держит очередь', async () => {
    const release: ((r: Response) => void)[] = [];
    const f = vi.fn(() => new Promise<Response>((r) => release.push(r)));
    vi.stubGlobal('fetch', f);
    const a = keyClient.executeTerminal('s', '1', 't').catch(() => 'fail');
    const b = keyClient.executeTerminal('s', '2', 't');
    const c = keyClient.executeTerminal('s', '3', 'other');
    await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(2));
    release[1](new Response('__KOMODO_EXIT_CODE:0\n'));
    await c;
    expect(f).toHaveBeenCalledTimes(2);
    release[0](new Response('bad', { status: 500 }));
    expect(await a).toBe('fail');
    await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(3));
    release[2](new Response('__KOMODO_EXIT_CODE:0\n'));
    expect((await b).exitCode).toBe(0);
  });

  it('executeTerminal: длинная команда уходит короткими строками без потерь', async () => {
    const f = mockFetch(new Response('__KOMODO_EXIT_CODE:0\n'));
    const command = `echo 'я${'x'.repeat(20_000)}' | wc -c`;
    await keyClient.executeTerminal('srv', command);
    const sent = (JSON.parse(f.mock.calls[0][1].body) as { command: string }).command;
    expect(Math.max(...sent.split('\n').map((l) => l.length))).toBeLessThan(1100);
    expect(Buffer.from(/^eval "\$\(echo '([A-Za-z0-9+/=\n]+)' \| base64 -d\)"$/.exec(sent)![1], 'base64').toString()).toBe(command);
  });

  it.each([['Failed to create Server Terminal on Periphery', 500], ["Cannot open a terminal: Server 'srv' is not reachable", 409]])('executeTerminal: %s (агент переподключается): один повтор; другой отказ не повторяется', async (error, status) => {
    const f = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status })).mockResolvedValueOnce(new Response('ok\n__KOMODO_EXIT_CODE:0\n'));
    vi.stubGlobal('fetch', f);
    expect((await keyClient.executeTerminal('srv', 'true')).exitCode).toBe(0);
    expect(f).toHaveBeenCalledTimes(2);
    const g = vi.fn().mockResolvedValue(new Response('{"error":"Failed to execute command on Terminal"}', { status: 500 }));
    vi.stubGlobal('fetch', g);
    await expect(keyClient.executeTerminal('srv', 'true')).rejects.toThrow('Failed to execute');
    expect(g).toHaveBeenCalledTimes(1);
  });

  it('executeTerminal: тело запроса и разбор потока', async () => {
    const f = mockFetch(new Response('Linux x\n__KOMODO_EXIT_CODE:0\n'));
    expect(await keyClient.executeTerminal('srv', 'uname -a')).toEqual({ lines: ['Linux x'], exitCode: 0 });
    expect(f.mock.calls[0][0]).toBe('https://k.test/terminal/execute');
    expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({
      target: { type: 'Server', params: { server: 'srv' } },
      command: 'uname -a',
      init: { command: 'bash', recreate: 'Always' },
    });
  });
});

describe('getUser', () => {
  it('200: пользователь; 401 и 500: null; 502, 503, 504: ошибка', async () => {
    for (const [status, want] of [[200, 'user'], [401, null], [500, null], [502, 'throw'], [503, 'throw'], [504, 'throw']] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(status === 200 ? '{"username":"a"}' : 'x', { status })));
      const r = getUser(base, 'J');
      if (want === 'throw') await expect(r, String(status)).rejects.toBeInstanceOf(KomodoError);
      else expect(await r, String(status)).toEqual(want === 'user' ? { username: 'a' } : null);
    }
  });
});

describe('безопасность запросов', () => {
  it('redirect: error и таймаут во всех запросах', async () => {
    const f = vi.fn().mockRejectedValue(new TypeError('unexpected redirect'));
    vi.stubGlobal('fetch', f);
    await expect(keyClient.getVersion()).rejects.toThrow(/redirect/);
    await expect(loginLocalUser(base, 'u', 'p')).rejects.toThrow(/redirect/);
    await expect(getUser(base, 'J')).rejects.toThrow(/redirect/);
    for (const [, init] of f.mock.calls) {
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });
  it('ответ 302 -> KomodoError, не успех', async () => {
    mockFetch(new Response('', { status: 302, headers: { Location: 'https://evil.test' } }));
    await expect(keyClient.getVersion()).rejects.toBeInstanceOf(KomodoError);
  });
  it('http допустим только на loopback', () => {
    for (const h of ['127.0.0.1:9120', '[::1]:9120', 'localhost']) expect(() => new KomodoClient({ baseUrl: `http://${h}`, auth: { type: 'jwt', jwt: 'J' } })).not.toThrow();
    expect(() => new KomodoClient({ baseUrl: 'http://127.0.0.1.evil.test', auth: { type: 'jwt', jwt: 'J' } })).toThrow(/https/);
  });
  it('не-https baseUrl отклоняется', async () => {
    const f = mockFetch(new Response('{}'));
    expect(() => new KomodoClient({ baseUrl: 'http://k.test', auth: { type: 'jwt', jwt: 'J' } })).toThrow(/https/);
    await expect(getUser('http://k.test', 'J')).rejects.toThrow(/https/);
    await expect(loginLocalUser('http://k.test', 'u', 'p')).rejects.toThrow(/https/);
    await expect(completeTotpLogin('http://k.test', 'C', '1')).rejects.toThrow(/https/);
    expect(f).not.toHaveBeenCalled();
  });
  it('Jwt без поля jwt -> понятная ошибка', async () => {
    mockFetch(new Response('{"type":"Jwt"}'));
    await expect(loginLocalUser(base, 'u', 'p')).rejects.toThrow(/без поля jwt/);
    await expect(completeTotpLogin(base, 'C', '1')).rejects.toThrow(/без поля jwt/);
  });
});

describe('getUser', () => {
  it('200 -> пользователь, GET /user с Bearer', async () => {
    const f = mockFetch(new Response('{"username":"admin"}'));
    expect(await getUser(base, 'J')).toMatchObject({ username: 'admin' });
    expect(f.mock.calls[0][0]).toBe('https://k.test/user');
    expect(f.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer J' });
  });
  it('500 -> null', async () => {
    mockFetch(new Response('invalid jwt', { status: 500 }));
    expect(await getUser(base, 'bad')).toBeNull();
  });
});

describe('auth', () => {
  it('LoginLocalUser: JWT сразу', async () => {
    const f = mockFetch(new Response('{"type":"Jwt","data":{"jwt":"abc"}}'));
    expect(await loginLocalUser(base, 'u', 'p')).toEqual({ type: 'jwt', jwt: 'abc' });
    expect(f.mock.calls[0][0]).toBe('https://k.test/auth/login/LoginLocalUser');
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ username: 'u', password: 'p' });
  });
  it.each(['id', '__Host-id'])('cookie %s (Komodo 2.3.4 и 2.4.0): берётся из Set-Cookie и уходит обратно как есть', async (name) => {
    const headers = new Headers();
    headers.append('Set-Cookie', 'other=1; Path=/');
    headers.append('Set-Cookie', `${name}=COOKIE123; HttpOnly; Secure; SameSite=Lax; Max-Age=180`);
    mockFetch(new Response('{"type":"Totp","data":{}}', { headers }));
    expect(await loginLocalUser(base, 'u', 'p')).toEqual({ type: 'totp', cookie: `${name}=COOKIE123` });
    const f = mockFetch(new Response('{"jwt":"j2"}'));
    await completeTotpLogin(base, `${name}=COOKIE123`, '123456');
    expect(f.mock.calls[0][1].headers).toMatchObject({ Cookie: `${name}=COOKIE123` });
  });
  it('Totp без cookie -> ошибка', async () => {
    mockFetch(new Response('{"type":"Totp","data":{}}'));
    await expect(loginLocalUser(base, 'u', 'p')).rejects.toThrow(/cookie/);
  });
  it('CompleteTotpLogin шлёт Cookie: id=… и код', async () => {
    // форма ответа Komodo 2.3.4: {jwt}
    const f = mockFetch(new Response('{"jwt":"j2"}'));
    expect(await completeTotpLogin(base, 'id=C', '123456')).toBe('j2');
    expect(f.mock.calls[0][1].headers).toMatchObject({ Cookie: 'id=C' });
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ code: '123456' });
  });
  it('неверный код -> KomodoError', async () => {
    mockFetch(new Response('bad code', { status: 401 }));
    await expect(completeTotpLogin(base, 'C', '0')).rejects.toBeInstanceOf(KomodoError);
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

describe('IP клиента при входе', () => {
  it('X-Forwarded-For в обоих шагах входа', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ type: 'Jwt', data: { jwt: 'J' } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ jwt: 'J' })));
    vi.stubGlobal('fetch', f);
    await loginLocalUser('https://k.test', 'u', 'p', '203.0.113.7');
    await completeTotpLogin('https://k.test', 'KID', '1', '203.0.113.7');
    for (const call of f.mock.calls) expect(call[1].headers['X-Forwarded-For']).toBe('203.0.113.7');
    vi.unstubAllGlobals();
  });
});
