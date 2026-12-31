import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { komodoStub, loginCookie } from '../../test/auth.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import { checkDomain, resolveAll } from './domain.ts';

const dnsError = (code: string) => Object.assign(new Error(code), { code });
const answer = (v: string[] | string) => () => (typeof v === 'string' ? Promise.reject(dnsError(v)) : Promise.resolve(v));
/** checkDomain поверх resolveAll с поддельным DNS: ответы на A и AAAA. */
const check = (a: string[] | string, aaaa: string[] | string, address: string | undefined = '203.0.113.5') =>
  checkDomain('a.example.com', address, (d) => resolveAll(d, { resolve4: answer(a), resolve6: answer(aaaa), cancel: () => {} }));

describe('checkDomain', () => {
  it('ok и other', async () => {
    expect((await checkDomain('a.example.com', '203.0.113.5', async () => ['203.0.113.5'])).state).toBe('ok');
    expect(await checkDomain('a.example.com', '203.0.113.5', async () => ['198.51.100.9'])).toEqual({ state: 'other', found: ['198.51.100.9'] });
  });

  it('одна запись из двух отсутствует: не ошибка; нет обеих: missing', async () => {
    expect(await check(['203.0.113.5'], 'ENODATA')).toEqual({ state: 'ok', found: ['203.0.113.5'] });
    expect((await check('ENODATA', ['2001:DB8:0::5'], '2001:db8::5')).state).toBe('ok');
    expect(await check('ENOTFOUND', 'ENODATA')).toEqual({ state: 'missing', found: [] });
  });

  it('сбой DNS или нет адреса сервера: unknown', async () => {
    expect((await check('ETIMEOUT', 'ENODATA')).state).toBe('unknown');
    expect(await check(['198.51.100.9'], 'ESERVFAIL')).toEqual({ state: 'unknown', found: ['198.51.100.9'] });
    expect((await check(['203.0.113.5'], 'ESERVFAIL')).state).toBe('ok');
    expect(await checkDomain('a.example.com', undefined, async () => ['203.0.113.5'])).toEqual({ state: 'unknown', found: ['203.0.113.5'] });
  });

  it('зависший DNS прерывается по времени', async () => {
    vi.useFakeTimers();
    let abort = () => {};
    const hang = () => new Promise<string[]>((_, reject) => { abort = () => reject(dnsError('ECANCELLED')); });
    const result = checkDomain('a.example.com', '203.0.113.5', (d) => resolveAll(d, { resolve4: hang, resolve6: answer('ENODATA'), cancel: () => abort() }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await result).state).toBe('unknown');
    vi.useRealTimers();
  });
});

describe('POST /api/domain/check', () => {
  it('проверяет ввод и отвечает результатом', async () => {
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir: resolve(import.meta.dirname, '../../test/fixtures/modules') };
    const dns = vi.fn().mockResolvedValue(['203.0.113.5']);
    const app = await buildApp(config, openDb(':memory:'), komodoStub() as never, () => ({}) as never, undefined, dns);
    const cookie = await loginCookie(app);
    const post = (payload: object) => app.inject({ method: 'POST', url: '/api/domain/check', payload, headers: { cookie } });

    expect((await app.inject({ method: 'POST', url: '/api/domain/check', payload: { domain: 'a.example.com' } })).statusCode).toBe(401);
    for (const bad of [{}, { domain: 'https://a.example.com' }, { domain: '*.example.com' }, { domain: 'a.example.com', address: 'host' }]) {
      expect((await post(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(dns).not.toHaveBeenCalled();
    expect((await post({ domain: 'a.example.com', address: '203.0.113.5' })).json()).toEqual({ state: 'ok', found: ['203.0.113.5'] });
    await app.close();
  });
});
