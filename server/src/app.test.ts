import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';

let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  const consoleDir = mkdtempSync(join(tmpdir(), 'orbit-console-'));
  writeFileSync(join(consoleDir, 'index.html'), '<html>orbit</html>');
  app = await buildApp({ ...loadConfig({}), consoleDir, dataDir: ':memory:' });
  app.get('/test/ip', async (request) => ({ ip: request.ip }));
  await app.ready();
});

afterAll(() => app.close());

describe('app', () => {
  it('GET /api/health -> 200 ok', async () => {
    const res = await app.inject('/api/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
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

  it('неизвестный /api путь даёт 404 JSON', async () => {
    const res = await app.inject('/api/nope');
    expect(res.statusCode).toBe(404);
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
  it('по умолчанию слушает 127.0.0.1', () => {
    expect(loadConfig({}).host).toBe('127.0.0.1');
  });
  it('ошибка на неверном порте', () => {
    expect(() => loadConfig({ ORBIT_PORT: 'abc' })).toThrow(/ORBIT_PORT/);
  });
});
