// Обработчики хуков модуля bedolaga. Хук один на все роли, роль берётся из входа.
import { randomBytes } from 'node:crypto';
import type { Handler, HookInput, HookOutput } from './io.ts';

const FRESH_ERROR_S = 900; // ошибка доставки webhook моложе 15 минут считается свежей
const TIMEOUT_MS = 10_000;
// После deploy бот ещё поднимает веб-API (стенд M3, T2: 502 около 20 с); ~90 с, в пределах hooks_timeout_s манифеста
const READY_MS = 90_000;
const READY_INTERVAL_MS = 3000;
/** Бот ещё стартует: ingress отвечает 502–504 или соединения нет. Остальные коды ждать бессмысленно. */
const starting = (c: number | Error) => c instanceof Error || c === 502 || c === 503 || c === 504;

type Ctx = NonNullable<HookInput['context']> & { module: { config: Record<string, unknown> } };
const ok = (message: string, extra: Partial<HookOutput> = {}): HookOutput => ({ status: 'ok', message, ...extra });
const fail = (message: string): HookOutput => ({ status: 'fail', message });
const degraded = (message: string): HookOutput => ({ status: 'degraded', message });

/** Хуки исполняются на контроллере: loopback годится, только если сервер роли и есть контроллер. */
const loopbackOk = (ctx: Ctx): boolean => !!ctx.placed_roles.controller?.includes(ctx.server.id);

export const install: Handler = async (input) => {
  if (input.role !== 'bot') return ok('Секреты роли не нужны');
  // BOT_TOKEN вводит администратор, REMNAWAVE_API_KEY выдаёт grant: здесь только генерируемые; openssl rand -hex 32 совместимо
  // с допустимыми символами secret_token Telegram (A-Za-z0-9_-, 1-256)
  const out: Record<string, string> = {};
  for (const k of ['POSTGRES_PASSWORD', 'WEB_API_DEFAULT_TOKEN', 'CABINET_JWT_SECRET', 'WEBHOOK_SECRET_TOKEN']) if (!input.secrets[k]) out[k] = randomBytes(32).toString('hex');
  return ok(Object.keys(out).length ? `Выданы секреты: ${Object.keys(out).join(', ')}` : 'Секреты уже есть', { secrets: out });
};

/** Один GET: код ответа или текст ошибки (без адреса с токеном). */
async function status(deps: Parameters<Handler>[1], url: string): Promise<number | Error> {
  try {
    return (await deps.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })).status;
  } catch (e) {
    return e as Error;
  }
}

/** Проверка webhook через Bot API: url совпадает и нет свежей ошибки доставки. Токен в сообщения не попадает. */
async function webhookCheck(input: HookInput, ctx: Ctx, deps: Parameters<Handler>[1]): Promise<HookOutput | null> {
  const token = input.secrets.BOT_TOKEN;
  if (!token) return fail('Нет BOT_TOKEN: webhook не проверить');
  let info: { ok?: boolean; result?: { url?: string; last_error_date?: number; last_error_message?: string } };
  try {
    const r = await deps.fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    info = (await r.json()) as typeof info;
  } catch {
    return { status: 'degraded', message: 'Telegram Bot API недоступен: webhook не проверен' };
  }
  if (!info.ok || !info.result) return fail('getWebhookInfo: Telegram отклонил запрос (проверьте BOT_TOKEN)');
  const want = `https://${ctx.domains.bot}/webhook`;
  if (info.result.url !== want) return fail(`Webhook в Telegram: "${info.result.url || 'не задан'}", ожидается "${want}"`);
  const age = info.result.last_error_date ? deps.now().getTime() / 1000 - info.result.last_error_date : Infinity;
  if (age < FRESH_ERROR_S) return degraded(`Telegram недавно не смог доставить обновление (доставка могла восстановиться): ${info.result.last_error_message ?? 'причина не указана'}`);
  return null;
}

export const health: Handler = async (input, deps) => {
  if (!input.context) return fail('В контексте хука нет данных роли');
  const ctx = input.context as Ctx;
  const cfg = ctx.module.config;
  const isBot = input.role === 'bot';
  const port = Number(isBot ? cfg.web_api_port : cfg.cabinet_port);
  const domain = isBot ? ctx.domains.bot : ctx.domains.cabinet;
  const path = isBot ? '/health' : '/';
  // loopback сервера роли, иначе публичный домен (на /health бота ключ не нужен, B6)
  const url = loopbackOk(ctx) ? `http://127.0.0.1:${port}${path}` : `https://${domain}${path}`;
  const deadline = deps.now().getTime() + READY_MS;
  let code = await status(deps, url);
  // число попыток ограничено и при замороженных часах (тесты)
  for (let i = 1; i < READY_MS / READY_INTERVAL_MS && starting(code) && deps.now().getTime() < deadline; i++) {
    await deps.sleep(READY_INTERVAL_MS);
    code = await status(deps, url);
  }
  if (code instanceof Error) return fail(`${url}: ${code.message}`);
  if (code !== 200) return fail(`${url}: HTTP ${code}`);
  if (isBot && cfg.run_mode === 'webhook') {
    const bad = await webhookCheck(input, ctx, deps);
    if (bad) return bad;
    return ok('Бот отвечает, webhook установлен и без свежих ошибок');
  }
  return ok(isBot ? 'Бот отвечает (polling)' : 'Кабинет отвечает');
};
