import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fastifyCookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { KomodoError, type KomodoUser } from '../komodo/client.ts';
import * as komodoAuth from '../komodo/auth.ts';
import { getUser } from '../komodo/client.ts';
import type { Db } from '../db/index.ts';
import { canonAddr } from '../firewall/desired.ts';
import { parseRouteAddress } from '../topology/address.ts';
import { getSetting, setSetting } from '../setup/index.ts';

/** Вызовы Komodo, подменяемые в тестах. */
export interface KomodoDeps {
  loginLocalUser: typeof komodoAuth.loginLocalUser;
  completeTotpLogin: typeof komodoAuth.completeTotpLogin;
  getUser: typeof getUser;
}
export const defaultKomodo: KomodoDeps = {
  loginLocalUser: komodoAuth.loginLocalUser,
  completeTotpLogin: komodoAuth.completeTotpLogin,
  getUser,
};

const TOTP_TTL_MS = 180_000; // cookie Komodo в сессии не дольше 180 с
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60_000;
const DEVICE_TTL_S = 180 * 86_400;
// Кэш проверки через GET /user: иначе каждый запрос консоли ходил бы в Komodo.
const CHECK_TTL_MS = 30_000;

const cookieOpts = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' } as const;

// shortcut: сессии и счётчики неудач в памяти процесса, теряются при перезапуске Orbit
// (JWT Komodo нельзя писать в SQLite и логи); счётчики чистятся таймером раз в минуту.
/** Сессия без запросов дольше суток удаляется: JWT Komodo живёт сутки. */
const SESSION_IDLE_MS = 86_400_000;
export interface Session { username: string; jwt: string; checkedAt: number }
interface Pending { cookie: string; username: string; expires: number }

declare module 'fastify' {
  interface FastifyRequest {
    /** Сессия вошедшего пользователя; задана на всех защищённых /api/* маршрутах. */
    session?: Session;
  }
}

/** Адрес клиента, если с него можно ходить по интернету: для «разрешить SSH только мой адрес». Петлевой и частный дают null. */
function publicAddress(ip: string): string | null {
  // та же проверка частных сетей, что у адреса сервера: она принимает строку таблицы маршрутов
  const found = parseRouteAddress(`src ${ip.replace(/^::ffff:(?=\d+\.)/i, '')}`);
  return found?.public ? found.address : null;
}

/** Открытые без сессии маршруты (шаблоны Fastify, не сырой URL: путь раскодируется роутером). */
const PUBLIC_ROUTES = new Set(['/api/health', '/api/auth/login', '/api/auth/totp', '/api/auth/logout', '/api/auth/me']);
/** Одноразовые ссылки бэкапов: без сессии, но только по действующему токену из пути (server/src/backup/tokens.ts). */
const TOKEN_ROUTES = new Set(['/api/backup/key/:token', '/api/backup/upload/:token', '/api/backup/transfer/:token', '/api/backup/download/:token']);
const SETUP_ROUTES = new Set([
  '/api/setup/start', '/api/setup/state', '/api/setup/admin', '/api/setup/admin/totp',
  '/api/setup/relogin', '/api/setup/telegram/test', '/api/setup/telegram/confirm', '/api/setup/telegram/skip', '/api/setup/backup-key', '/api/setup/backup-key/confirm', '/api/setup/complete',
  '/api/setup/restore/upload', '/api/setup/restore/inspect', '/api/setup/restore/apply', '/api/setup/restore/status',
]);
/** Шаблон маршрута ('' для неизвестных; для SPA/статики это шаблон-подстановка). */
export const routeOf = (request: FastifyRequest): string => request.routeOptions?.url ?? '';
/** Раскодированный путь: неизвестные маршруты и статика под /api/ не должны проходить без сессии. */
const decodedPath = (request: FastifyRequest): string => {
  const path = request.url.split('?')[0];
  try { return decodeURIComponent(path); } catch { return path; }
};
const isApi = (request: FastifyRequest) => routeOf(request).startsWith('/api/') || decodedPath(request).startsWith('/api/');

export interface AuthHandle {
  /** JWT любой живой сессии администратора или null (для фоновых задач). */
  anyJwt(): string | null;
  /** Вызывается после успешного входа. */
  onLogin: ((jwt: string) => void)[];
}

export async function registerAuth(app: FastifyInstance, komodoUrl: string, komodo: KomodoDeps, orbitDomain: string, db: Db): Promise<AuthHandle> {
  const handle: AuthHandle = { anyJwt: () => [...sessions.values()].sort((a, b) => b.checkedAt - a.checkedAt)[0]?.jwt ?? null, onLogin: [] };
  await app.register(fastifyCookie);
  const sessions = new Map<string, Session>();
  const pendings = new Map<string, Pending>();
  const fails = new Map<string, number[]>();
  const newId = () => randomBytes(32).toString('hex');

  /**
   * Синхронно проверяет лимит и засчитывает попытку ДО вызова Komodo, иначе параллельные
   * запросы обходят лимит. Возвращает метку попытки или секунды ожидания при блокировке.
   */
  const reserve = (keys: string[]): { ts: number } | { wait: number } => {
    const now = Date.now();
    let wait = 0;
    for (const k of keys) {
      const recent = (fails.get(k) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
      if (recent.length) fails.set(k, recent);
      else fails.delete(k);
      if (recent.length >= MAX_FAILS) wait = Math.max(wait, Math.ceil((recent[0] + FAIL_WINDOW_MS - now) / 1000));
    }
    if (wait) return { wait };
    for (const k of keys) fails.set(k, [...(fails.get(k) ?? []), now]);
    return { ts: now };
  };
  /** Снимает попытку: вход удался или ответ Komodo не является неудачей входа. */
  const release = (keys: string[], ts: number) => {
    for (const k of keys) {
      const arr = fails.get(k) ?? [];
      const i = arr.indexOf(ts);
      if (i >= 0) arr.splice(i, 1);
      if (!arr.length) fails.delete(k);
    }
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of fails) {
      const recent = arr.filter((t) => now - t < FAIL_WINDOW_MS);
      if (recent.length) fails.set(k, recent);
      else fails.delete(k);
    }
    for (const [id, s] of sessions) if (now - s.checkedAt > SESSION_IDLE_MS) sessions.delete(id);
  }, 60_000);
  sweep.unref();
  app.addHook('onClose', async () => clearInterval(sweep));

  // Cookie устройства (OWASP, Device Cookies): устройство, уже входившее с TOTP, считается отдельно,
  // поэтому чужой перебор с других адресов не закрывает администратору вход. Ключ не покидает БД.
  const deviceMac = (body: string) => {
    let key = getSetting(db, 'auth.device_key');
    if (!key) setSetting(db, 'auth.device_key', (key = newId()));
    return createHmac('sha256', key).update(body).digest();
  };
  const nameOf = (username: string) => Buffer.from(username.toLowerCase()).toString('base64url');
  const deviceCookie = (username: string) => {
    const body = `${nameOf(username)}.${Date.now() + DEVICE_TTL_S * 1000}-${randomBytes(16).toString('hex')}`;
    return `${body}.${deviceMac(body).toString('base64url')}`;
  };
  /** nonce действительной cookie этого пользователя, иначе null. */
  const deviceNonce = (cookie: string | undefined, username: string): string | null => {
    const [name, nonce, sig, extra] = cookie?.split('.') ?? [];
    if (!sig || extra !== undefined || name !== nameOf(username)) return null;
    const want = deviceMac(`${name}.${nonce}`);
    const got = Buffer.from(sig, 'base64url');
    return got.length === want.length && timingSafeEqual(got, want) && parseInt(nonce) > Date.now() ? nonce : null;
  };
  const keysOf = (request: FastifyRequest, username: string) => {
    const nonce = deviceNonce(request.cookies.orbit_device, username);
    // IPv6 по /64: абоненту выдают подсеть целиком; для IPv4 canonAddr вернёт null
    return nonce ? [`device:${nonce}`] : [`ip:${canonAddr(`${request.ip}/64`) ?? request.ip}`, `user:${username.toLowerCase()}`];
  };

  const startSession = (reply: FastifyReply, username: string, jwt: string) => {
    const id = newId();
    sessions.set(id, { username, jwt, checkedAt: Date.now() });
    for (const cb of handle.onLogin) cb(jwt);
    reply.setCookie('orbit_session', id, cookieOpts)
      .setCookie('orbit_device', deviceCookie(username), { ...cookieOpts, maxAge: DEVICE_TTL_S })
      .clearCookie('orbit_login', { path: '/' });
  };

  /** В Orbit пускают только включённого администратора Komodo. */
  const isAdmin = (user: KomodoUser) => user.admin === true && user.enabled !== false;

  /** Сессия запроса или null; сессия, не прошедшая getUser или потерявшая права администратора, удаляется. */
  async function authenticate(request: FastifyRequest): Promise<Session | null> {
    const id = request.cookies.orbit_session;
    const s = id ? sessions.get(id) : undefined;
    if (!id || !s) return null;
    if (Date.now() - s.checkedAt > CHECK_TTL_MS) {
      const user = await komodo.getUser(komodoUrl, s.jwt);
      if (!user || !isAdmin(user)) {
        sessions.delete(id);
        return null;
      }
      s.checkedAt = Date.now();
    }
    return s;
  }

  if (!orbitDomain) app.log.warn('ORBIT_DOMAIN не задан: проверка Origin отключена (допустимо только в dev)');
  app.addHook('onRequest', async (request, reply) => {
    // CSRF: изменяющие запросы к /api/* только со страницы Orbit
    if (orbitDomain && isApi(request) && !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
      && !TOKEN_ROUTES.has(routeOf(request)) && request.headers.origin !== `https://${orbitDomain}`) {
      return reply.code(403).send({ error: 'bad_origin' });
    }
  });
  app.addHook('onRequest', async (request, reply) => {
    const route = routeOf(request);
    if (!isApi(request) || PUBLIC_ROUTES.has(route) || TOKEN_ROUTES.has(route) || SETUP_ROUTES.has(route)) return;
    let session: Session | null;
    try {
      session = await authenticate(request);
    } catch (e) {
      return komodoFailure(request, reply, e); // не 401: сессия жива, проверить её пока нечем
    }
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    request.session = session;
  });

  const komodoFailure = (request: FastifyRequest, reply: FastifyReply, e: unknown) => {
    if (e instanceof KomodoError && e.status === 429) {
      return reply.code(429).send({ error: 'komodo_rate_limited', message: 'Komodo временно ограничил вход' });
    }
    request.log.error({ err: e instanceof Error ? e.message : String(e) }, 'вход: Komodo недоступен или отклонил запрос');
    return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo недоступен или отклонил запрос' });
  };

  const tooMany = (reply: FastifyReply, wait: number) =>
    reply.code(429).header('Retry-After', wait).send({ error: 'too_many_attempts', retryAfter: wait });

  app.post<{ Body: { username: string; password: string } }>(
    '/api/auth/login',
    {
      schema: {
        body: {
          type: 'object',
          required: ['username', 'password'],
          additionalProperties: false,
          properties: {
            username: { type: 'string', minLength: 1, maxLength: 256 },
            password: { type: 'string', minLength: 1, maxLength: 1024 },
          },
        },
      },
    },
    async (request, reply) => {
      const { username, password } = request.body;
      const keys = keysOf(request, username);
      const slot = reserve(keys);
      if ('wait' in slot) return tooMany(reply, slot.wait);
      try {
        const res = await komodo.loginLocalUser(komodoUrl, username, password, request.ip);
        release(keys, slot.ts);
        // Komodo выдал JWT без второго шага: у записи нет TOTP. JWT не сохраняется.
        if (res.type === 'jwt') {
          return reply.code(403).send({ error: 'totp_required', message: 'Для входа в Orbit нужна двухфакторная защита. Включите 2FA (TOTP) в профиле Komodo и войдите снова.' });
        }
        // ключ доступа привязан к адресу Komodo, на домене Orbit его не проверить
        if (res.type === 'passkey') {
          return reply.code(403).send({ error: 'passkey_unsupported', message: 'Запись Komodo защищена ключом доступа (passkey), а Orbit принимает только коды TOTP. Замените его в профиле Komodo на TOTP и войдите снова.' });
        }
        const id = newId();
        pendings.set(id, { cookie: res.cookie, username, expires: Date.now() + TOTP_TTL_MS });
        setTimeout(() => pendings.delete(id), TOTP_TTL_MS).unref(); // cookie Komodo не дольше 180 с
        reply.setCookie('orbit_login', id, { ...cookieOpts, maxAge: TOTP_TTL_MS / 1000 });
        return { totp: true };
      } catch (e) {
        if (e instanceof KomodoError && e.status === 401) {
          return reply.code(401).send({ error: 'invalid_credentials' }); // попытка остаётся засчитанной
        }
        release(keys, slot.ts);
        return komodoFailure(request, reply, e);
      }
    },
  );

  app.post<{ Body: { code: string } }>(
    '/api/auth/totp',
    {
      schema: {
        body: {
          type: 'object',
          required: ['code'],
          additionalProperties: false,
          properties: { code: { type: 'string', minLength: 1, maxLength: 64 } },
        },
      },
    },
    async (request, reply) => {
      const id = request.cookies.orbit_login;
      const p = id ? pendings.get(id) : undefined;
      if (id) pendings.delete(id); // один шаг = одна попытка, при любом исходе
      if (!p || p.expires <= Date.now()) {
        return reply.clearCookie('orbit_login', { path: '/' }).code(401).send({ restart: true });
      }
      const keys = keysOf(request, p.username);
      const slot = reserve(keys);
      if ('wait' in slot) return tooMany(reply, slot.wait);
      try {
        const jwt = await komodo.completeTotpLogin(komodoUrl, p.cookie, request.body.code, request.ip);
        release(keys, slot.ts); // пароль и код верны: дальнейшие отказы лимит неудач не тратят
        const user = await komodo.getUser(komodoUrl, jwt).catch(() => null);
        // любая ошибка проверки, в т.ч. 401, это недоступный Komodo, а не неверный код
        if (!user) throw new Error('GET /user не подтвердил сессию');
        if (!isAdmin(user)) {
          return reply.clearCookie('orbit_login', { path: '/' }).code(403).send({ error: 'not_admin', message: 'Входить в Orbit может только включённый администратор Komodo.' });
        }
        startSession(reply, p.username, jwt);
        return { ok: true };
      } catch (e) {
        if (e instanceof KomodoError && e.status === 401) {
          return reply.clearCookie('orbit_login', { path: '/' }).code(401).send({ restart: true });
        }
        release(keys, slot.ts);
        return komodoFailure(request, reply, e);
      }
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const id = request.cookies.orbit_session;
    if (id) sessions.delete(id);
    return reply.clearCookie('orbit_session', { path: '/' }).send({ ok: true });
  });

  app.get('/api/auth/me', async (request, reply) => {
    try {
      const s = await authenticate(request);
      return s ? { username: s.username, address: publicAddress(request.ip) } : reply.code(401).send({ error: 'unauthorized' });
    } catch (e) {
      return komodoFailure(request, reply, e);
    }
  });
  return handle;
}
