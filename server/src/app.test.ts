import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  const consoleDir = mkdtempSync(join(tmpdir(), 'orbit-console-'));
  writeFileSync(join(consoleDir, 'index.html'), '<html>orbit</html>');
  app = await buildApp({ ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), consoleDir, dataDir: ':memory:' });
  app.get('/test/ip', async (request) => ({ ip: request.ip }));
  await app.ready();
});

afterAll(() => app.close());

describe('app', () => {
  it('GET /api/health -> 200 ok', async () => {
    const res = await app.inject('/api/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', version: (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version });
  });

  it('путь вне /api отдаёт index.html', async () => {
    const res = await app.inject('/servers/1');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('orbit');
  });

  it('/api, /api?x и пути с расширением не отдают index.html; HEAD разрешён', async () => {
    for (const url of ['/api', '/api?x=1', '/assets/x.js']) {
      expect((await app.inject(url)).statusCode).toBe(404);
    }
    expect((await app.inject({ method: 'HEAD', url: '/servers/1' })).statusCode).toBe(200);
  });

  it('неизвестный /api путь без сессии даёт 401', async () => {
    const res = await app.inject('/api/nope');
    expect(res.statusCode).toBe(401);
  });

  it('X-Forwarded-For учитывается только от 127.0.0.1', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.7' };
    const viaProxy = await app.inject({ url: '/test/ip', headers, remoteAddress: '127.0.0.1' });
    expect(viaProxy.json().ip).toBe('203.0.113.7');
    const direct = await app.inject({ url: '/test/ip', headers, remoteAddress: '198.51.100.9' });
    expect(direct.json().ip).toBe('198.51.100.9');
  });
});

describe('loadConfig', () => {
  it('KOMODO_URL обязателен и только https', () => {
    expect(() => loadConfig({})).toThrow(/KOMODO_URL/);
    expect(() => loadConfig({ KOMODO_URL: 'http://k.test' })).toThrow(/KOMODO_URL/);
  });
  it('KOMODO_URL: http только для loopback, тогда нужен KOMODO_PUBLIC_URL', () => {
    for (const h of ['127.0.0.1:9120', '[::1]:9120', 'localhost']) {
      expect(() => loadConfig({ KOMODO_URL: `http://${h}` })).toThrow(/KOMODO_PUBLIC_URL/);
    }
    const c = loadConfig({ KOMODO_URL: 'http://127.0.0.1:9120', KOMODO_PUBLIC_URL: 'https://k.test/' });
    expect(c.komodoUrl).toBe('http://127.0.0.1:9120');
    expect(c.komodoPublicUrl).toBe('https://k.test');
    expect(() => loadConfig({ KOMODO_URL: 'http://127.0.0.1:9120', KOMODO_PUBLIC_URL: 'http://k.test' })).toThrow(/KOMODO_PUBLIC_URL/);
    expect(() => loadConfig({ KOMODO_URL: 'http://127.0.0.1.evil.test', KOMODO_PUBLIC_URL: 'https://k.test' })).toThrow(/KOMODO_URL/);
  });
  it('ORBIT_DOMAIN приводится к нижнему регистру: браузер шлёт Origin строчными', () => {
    expect(loadConfig({ KOMODO_URL: 'https://k.test', ORBIT_DOMAIN: 'Orbit.Example.com' }).orbitDomain).toBe('orbit.example.com');
  });
  it('по умолчанию слушает 127.0.0.1', () => {
    expect(loadConfig({ KOMODO_URL: 'https://k.test' }).host).toBe('127.0.0.1');
  });
  it('ошибка на неверном порте', () => {
    expect(() => loadConfig({ ORBIT_PORT: 'abc', KOMODO_URL: 'https://k.test' })).toThrow(/ORBIT_PORT/);
  });
});
