// Вход в Komodo в два шага (ТЗ 17). Клиент cookie не хранит: её держит серверная сессия Orbit не дольше 180 с.
// baseUrl должен быть https://KOMODO_HOST: cookie `id` с Secure и Domain=KOMODO_HOST на http://localhost не сохраняется.
import { KomodoError, assertHttps, authHeaders, komodoFetch } from './client.ts';

export type LoginResult =
  | { type: 'jwt'; jwt: string }
  | { type: 'totp'; cookie: string }
  | { type: 'passkey' };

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
  if (data.type === 'Passkey') return { type: 'passkey' };
  throw new Error(`Komodo: неожиданный ответ LoginLocalUser: ${data.type}`);
}

export async function completeTotpLogin(baseUrl: string, cookie: string, code: string): Promise<string> {
  const res = await postJson(baseUrl, '/auth/login/CompleteTotpLogin', { code }, { Cookie: `id=${cookie}` });
  // На стенде (Komodo 2.3.4) ответ {jwt}, а не {type:"Jwt", data:{jwt}}, как у LoginLocalUser
  const data = (await res.json()) as { jwt?: string };
  if (!data.jwt) throw new Error('Komodo: ответ CompleteTotpLogin без поля jwt');
  return data.jwt;
}

// Проверено на стенде (docs/m1/stand-results.md): тело {}, ответ {uri, png} и cookie `id` (Max-Age 180),
// в которой Komodo держит ожидающее подключение; без неё ConfirmTotpEnrollment отвечает 401.
export async function beginTotpEnrollment(baseUrl: string, jwt: string): Promise<{ uri: string; png: string; cookie: string }> {
  const res = await postJson(baseUrl, '/auth/manage/BeginTotpEnrollment', {}, authHeaders({ type: 'jwt', jwt }));
  const cookie = parseIdCookie(res);
  if (!cookie) throw new Error('Komodo: BeginTotpEnrollment без cookie id');
  const data = (await res.json()) as { uri: string; png: string };
  return { uri: data.uri, png: data.png, cookie };
}

/** Возвращает коды восстановления: на стенде поле `recovery_codes`, 10 кодов. */
export async function confirmTotpEnrollment(baseUrl: string, jwt: string, cookie: string, code: string): Promise<{ recovery_codes: string[] }> {
  const res = await postJson(baseUrl, '/auth/manage/ConfirmTotpEnrollment', { code }, { ...authHeaders({ type: 'jwt', jwt }), Cookie: `id=${cookie}` });
  return (await res.json()) as { recovery_codes: string[] };
}

// Проверено на стенде (docs/m1/stand-results.md): init admin меняет себе имя и пароль, ответ 200 {}.
export async function updateUsername(baseUrl: string, jwt: string, username: string): Promise<void> {
  await postJson(baseUrl, '/auth/manage/UpdateUsername', { username }, authHeaders({ type: 'jwt', jwt }));
}
export async function updatePassword(baseUrl: string, jwt: string, password: string): Promise<void> {
  await postJson(baseUrl, '/auth/manage/UpdatePassword', { password }, authHeaders({ type: 'jwt', jwt }));
}
