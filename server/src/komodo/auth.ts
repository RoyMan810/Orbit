// Вход в Komodo в два шага (ТЗ 17). Клиент cookie не хранит: её держит серверная сессия Orbit не дольше 180 с.
// baseUrl должен быть https://KOMODO_HOST: cookie `id` с Secure и Domain=KOMODO_HOST на http://localhost не сохраняется.
import { KomodoError, assertHttps, authHeaders, komodoFetch } from './client.ts';

export type LoginResult =
  | { type: 'jwt'; jwt: string }
  | { type: 'totp'; cookie: string };

async function postJson(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  assertHttps(baseUrl);
  const res = await komodoFetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new KomodoError(path, res.status, await res.text());
  return res;
}

/** Значение cookie `id` из Set-Cookie или null. */
export function parseIdCookie(res: Response): string | null {
  for (const c of res.headers.getSetCookie()) {
    const m = /^id=([^;]*)/.exec(c);
    if (m) return m[1];
  }
  return null;
}

export async function loginLocalUser(baseUrl: string, username: string, password: string): Promise<LoginResult> {
  const res = await postJson(baseUrl, '/auth/login/LoginLocalUser', { username, password });
  const data = (await res.json()) as { type: string; data?: { jwt?: string } };
  if (data.type === 'Jwt') {
    if (!data.data?.jwt) throw new Error('Komodo: ответ Jwt без поля jwt');
    return { type: 'jwt', jwt: data.data.jwt };
  }
  if (data.type === 'Totp') {
    const cookie = parseIdCookie(res);
    if (!cookie) throw new Error('Komodo: ответ Totp без cookie id');
    return { type: 'totp', cookie };
  }
  throw new Error(`Komodo: неожиданный ответ LoginLocalUser: ${data.type}`);
}

export async function completeTotpLogin(baseUrl: string, cookie: string, code: string): Promise<string> {
  const res = await postJson(baseUrl, '/auth/login/CompleteTotpLogin', { code }, { Cookie: `id=${cookie}` });
  const data = (await res.json()) as { type: string; data?: { jwt?: string } };
  if (data.type !== 'Jwt') throw new Error(`Komodo: неожиданный ответ CompleteTotpLogin: ${data.type}`);
  if (!data.data?.jwt) throw new Error('Komodo: ответ Jwt без поля jwt');
  return data.data.jwt;
}

// TODO(не подтверждено): тело запроса BeginTotpEnrollment (здесь пустой объект).
export async function beginTotpEnrollment(baseUrl: string, jwt: string): Promise<{ uri: string; png: string }> {
  const res = await postJson(baseUrl, '/auth/manage/BeginTotpEnrollment', {}, authHeaders({ type: 'jwt', jwt }));
  return (await res.json()) as { uri: string; png: string };
}

/** Возвращает коды восстановления (на стенде 10 штук). TODO(не подтверждено): имя поля ответа. */
export async function confirmTotpEnrollment(baseUrl: string, jwt: string, code: string): Promise<{ recovery_codes: string[] }> {
  const res = await postJson(baseUrl, '/auth/manage/ConfirmTotpEnrollment', { code }, authHeaders({ type: 'jwt', jwt }));
  return (await res.json()) as { recovery_codes: string[] };
}
