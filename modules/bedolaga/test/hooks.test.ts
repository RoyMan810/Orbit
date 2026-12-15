import { describe, expect, it } from 'vitest';
import { buildContext } from '../../../server/src/render/context.ts';
import type { HookInput } from '../../../server/src/hooks/runner.ts';
import { health, install } from '../hooks/lib/handlers.ts';
import { execute, type Deps } from '../hooks/lib/io.ts';
import { registry as makeRegistry, t1, t2 } from './topologies.ts';

const registry = makeRegistry();
const input = (hook: string, role: string, server: string, topo = t1(), secrets: Record<string, string> = {}): HookInput => ({
  hook,
  module: 'bedolaga',
  role,
  server,
  context: buildContext(topo, registry, server, role),
  secrets,
});
/** Фейковая сеть: ответы по подстроке URL; список вызванных адресов. */
function fakeDeps(routes: Record<string, { status?: number; json?: unknown } | Error>, now = new Date('2026-12-15T12:00:00Z')) {
  const calls: string[] = [];
  const deps: Deps = {
    fetch: (async (url: string) => {
      calls.push(String(url));
      const key = Object.keys(routes).find((k) => String(url).includes(k));
      const r = key ? routes[key] : new Error('нет маршрута');
      if (r instanceof Error) throw r;
      return { status: r.status ?? 200, json: async () => r.json } as Response;
    }) as unknown as typeof fetch,
    sleep: async () => {},
    now: () => now,
  };
  return { deps, calls };
}
const TOKEN = '123456:SECRET-TOKEN-VALUE';

describe('install', () => {
  it('генерирует недостающие секреты бота, BOT_TOKEN и REMNAWAVE_API_KEY не трогает, существующие сохраняет', async () => {
    const r = await install(input('install', 'bot', 'main'), fakeDeps({}).deps);
    expect(Object.keys(r.secrets!).sort()).toEqual(['CABINET_JWT_SECRET', 'POSTGRES_PASSWORD', 'WEBHOOK_SECRET_TOKEN', 'WEB_API_DEFAULT_TOKEN']);
    expect(r.secrets!.WEBHOOK_SECRET_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    const again = await install(input('install', 'bot', 'main', t1(), { POSTGRES_PASSWORD: 'x', WEB_API_DEFAULT_TOKEN: 'y', CABINET_JWT_SECRET: 'z', WEBHOOK_SECRET_TOKEN: 'w' }), fakeDeps({}).deps);
    expect(again.secrets).toEqual({});
    expect((await install(input('install', 'cabinet', 'main'), fakeDeps({}).deps)).secrets).toBeUndefined();
  });
});

describe('health', () => {
  it('бот polling на контроллере: /health на loopback с портом из формы', async () => {
    const { deps, calls } = fakeDeps({ '/health': {} });
    expect((await health(input('health', 'bot', 'main'), deps)).status).toBe('ok');
    expect(calls).toEqual(['http://127.0.0.1:8088/health']);
  });

  it('бот на другом сервере: публичный домен; не 200 или сеть → fail', async () => {
    const a = fakeDeps({ '/health': {} });
    await health(input('health', 'bot', 'bot1', t2()), a.deps);
    expect(a.calls).toEqual(['https://bot.example.com/health']);
    expect(await health(input('health', 'bot', 'bot1', t2()), fakeDeps({ '/health': { status: 503 } }).deps)).toMatchObject({ status: 'fail' });
    expect(await execute(health, input('health', 'bot', 'bot1', t2()), fakeDeps({}).deps)).toMatchObject({ status: 'fail' });
  });

  it('кабинет: 200 на /', async () => {
    const { deps, calls } = fakeDeps({ '/': {} });
    expect((await health(input('health', 'cabinet', 'bot1', t2()), deps)).status).toBe('ok');
    expect(calls).toEqual(['https://cabinet.example.com/']);
  });

  describe('webhook', () => {
    const wh = (result: Record<string, unknown>) => fakeDeps({ '/health': {}, 'api.telegram.org': { json: { ok: true, result } } });
    const inp = () => input('health', 'bot', 'bot1', t2('webhook'), { BOT_TOKEN: TOKEN });
    const nowS = Math.floor(new Date('2026-12-15T12:00:00Z').getTime() / 1000);

    it('url совпадает и ошибок нет → ok', async () => {
      const f = wh({ url: 'https://bot.example.com/webhook' });
      expect((await health(inp(), f.deps)).status).toBe('ok');
      expect(f.calls).toContain(`https://api.telegram.org/bot${TOKEN}/getWebhookInfo`);
    });
    it('старая ошибка доставки не мешает, свежая → degraded', async () => {
      expect((await health(inp(), wh({ url: 'https://bot.example.com/webhook', last_error_date: nowS - 86_400 }).deps)).status).toBe('ok');
      expect(await health(inp(), wh({ url: 'https://bot.example.com/webhook', last_error_date: nowS - 60, last_error_message: 'Wrong response' }).deps)).toMatchObject({ status: 'degraded', message: expect.stringContaining('Wrong response') });
    });
    it('чужой или пустой url → fail; токен в сообщения не попадает', async () => {
      const r = await health(inp(), wh({ url: '' }).deps);
      expect(r.status).toBe('fail');
      expect(JSON.stringify(r)).not.toContain('SECRET-TOKEN');
    });
    it('Bot API недоступен → degraded, без токена в тексте', async () => {
      const r = await health(inp(), fakeDeps({ '/health': {}, 'api.telegram.org': new Error(`connect ${TOKEN}`) }).deps);
      expect(r.status).toBe('degraded');
      expect(JSON.stringify(r)).not.toContain('SECRET-TOKEN');
    });
  });
});

describe('health: ожидание готовности', () => {
  it('бот ещё стартует (502), затем 200: ok после повторов', async () => {
    let n = 0;
    const { deps, calls } = fakeDeps({});
    deps.fetch = (async (url: string) => { calls.push(String(url)); return { status: ++n < 3 ? 502 : 200 } as Response; }) as unknown as typeof fetch;
    expect((await health(input('health', 'bot', 'bot1', t2()), deps)).status).toBe('ok');
    expect(calls).toHaveLength(3);
  });

  it('постоянный 404: без ожидания, сразу fail', async () => {
    const { deps, calls } = fakeDeps({ '/health': { status: 404 } });
    expect((await health(input('health', 'bot', 'bot1', t2()), deps)).status).toBe('fail');
    expect(calls).toHaveLength(1);
  });
});
