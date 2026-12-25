// Общая заглушка входа в тестах: Orbit пускает только администратора Komodo с TOTP, поэтому вход в два шага.
import type { FastifyInstance } from 'fastify';
import { vi } from 'vitest';

export const ADMIN = { username: 'admin', admin: true, enabled: true };

export const komodoStub = () => ({
  loginLocalUser: vi.fn().mockResolvedValue({ type: 'totp', cookie: 'KID' }),
  completeTotpLogin: vi.fn().mockResolvedValue('JWT'),
  getUser: vi.fn().mockResolvedValue(ADMIN),
});

/** Проходит оба шага входа и возвращает заголовок Cookie с сессией (`orbit_session=...`). */
export async function loginCookie(app: FastifyInstance, username = 'admin', headers: Record<string, string> = {}): Promise<string> {
  const first = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'pw' }, headers });
  const second = await app.inject({ method: 'POST', url: '/api/auth/totp', payload: { code: '123456' }, headers, cookies: { orbit_login: first.cookies[0].value } });
  const session = second.cookies.find((c) => c.name === 'orbit_session');
  if (!session) throw new Error(`вход не удался: ${second.statusCode} ${second.body}`);
  return `orbit_session=${session.value}`;
}
