import { randomBytes } from 'node:crypto';
import fastifyCookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { KomodoError } from '../komodo/client.ts';
import * as komodoAuth from '../komodo/auth.ts';
import { getUser } from '../komodo/client.ts';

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

const TOTP_TTL_MS = 180_000; // ТЗ 17: cookie Komodo в сессии не дольше 180 с
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60_000;
// Кэш проверки через GET /user: иначе каждый запрос консоли ходил бы в Komodo.
const CHECK_TTL_MS = 30_000;

const cookieOpts = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' } as const;

// shortcut: сессии и счётчики неудач в памяти процесса, теряются при перезапуске Orbit
// (JWT Komodo нельзя писать в SQLite и логи, ТЗ 17); счётчики чистятся только при обращении к ключу.
export interface Session { username: string; jwt: string; checkedAt: number }
interface Pending { cookie: string; username: string; expires: number }

declare module 'fastify' {
  interface FastifyRequest {
    /** Сессия вошедшего пользователя; задана на всех защищённых /api/* маршрутах. */
    session?: Session;
  }
}

export async function registerAuth(app: FastifyInstance, komodoUrl: string, komodo: KomodoDeps) {
  await app.register(fastifyCookie);
  const sessions = new Map<string, Session>();
  const pendings = new Map<string, Pending>();
  const fails = new Map<string, number[]>();
  const newId = () => randomBytes(32).toString('hex');

  /** Секунд до разблокировки или 0. */
  const blockedFor = (keys: string[]): number => {
    const now = Date.now();
    let wait = 0;
    for (const k of keys) {
      const recent = (fails.get(k) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
      fails.set(k, recent);
      if (recent.length >= MAX_FAILS) wait = Math.max(wait, Math.ceil((recent[0] + FAIL_WINDOW_MS - now) / 1000));
    }
    return wait;
  };
  const addFail = (keys: string[]) => keys.forEach((k) => fails.set(k, [...(fails.get(k) ?? []), Date.now()]));
  const keysOf = (ip: string, username: string) => [`ip:${ip}`, `user:${username.toLowerCase()}`];

  const startSession = (reply: FastifyReply, username: string, jwt: string) => {
    const id = newId();
    sessions.set(id, { username, jwt, checkedAt: Date.now() });
    reply.setCookie('orbit_session', id, cookieOpts).clearCookie('orbit_login', { path: '/' });
  };

  /** Сессия запроса или null; сессия, не прошедшая getUser, удаляется. */
  async function authenticate(request: FastifyRequest): Promise<Session | null> {
    const id = request.cookies.orbit_session;
    const s = id ? sessions.get(id) : undefined;
    if (!id || !s) return null;
    if (Date.now() - s.checkedAt > CHECK_TTL_MS) {
      const user = await komodo.getUser(komodoUrl, s.jwt);
      if (!user) {
        sessions.delete(id);
        return null;
      }
      s.checkedAt = Date.now();
    }
    return s;
  }

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    if (!path.startsWith('/api/') || path === '/api/health' || /^\/api\/(auth|setup)(\/|$)/.test(path)) return;
    const session = await authenticate(request);
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    request.session = session;
  });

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
      const keys = keysOf(request.ip, username);
      const wait = blockedFor(keys);
      if (wait) return tooMany(reply, wait);
      try {
        const res = await komodo.loginLocalUser(komodoUrl, username, password);
        if (res.type === 'jwt') {
          startSession(reply, username, res.jwt);
          return { ok: true };
        }
        const id = newId();
        pendings.set(id, { cookie: res.cookie, username, expires: Date.now() + TOTP_TTL_MS });
        reply.setCookie('orbit_login', id, { ...cookieOpts, maxAge: TOTP_TTL_MS / 1000 });
        return { totp: true };
      } catch (e) {
        if (e instanceof KomodoError && e.status === 429) {
          return reply.code(429).send({ error: 'komodo_rate_limited', message: 'Komodo временно ограничил вход' });
        }
        if (e instanceof KomodoError && e.status >= 400 && e.status < 500) {
          addFail(keys);
          return reply.code(401).send({ error: 'invalid_credentials' });
        }
        request.log.error({ err: e instanceof Error ? e.message : String(e) }, 'login: Komodo недоступен');
        return reply.code(502).send({ error: 'komodo_unavailable' });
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
      const keys = keysOf(request.ip, p.username);
      const wait = blockedFor(keys);
      if (wait) return tooMany(reply, wait);
      try {
        const jwt = await komodo.completeTotpLogin(komodoUrl, p.cookie, request.body.code);
        startSession(reply, p.username, jwt);
        return { ok: true };
      } catch (e) {
        if (e instanceof KomodoError && e.status === 429) {
          return reply.code(429).send({ error: 'komodo_rate_limited', message: 'Komodo временно ограничил вход' });
        }
        addFail(keys);
        return reply.clearCookie('orbit_login', { path: '/' }).code(401).send({ restart: true });
      }
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const id = request.cookies.orbit_session;
    if (id) sessions.delete(id);
    return reply.clearCookie('orbit_session', { path: '/' }).send({ ok: true });
  });

  app.get('/api/auth/me', async (request, reply) => {
    const s = await authenticate(request);
    return s ? { username: s.username } : reply.code(401).send({ error: 'unauthorized' });
  });
}
