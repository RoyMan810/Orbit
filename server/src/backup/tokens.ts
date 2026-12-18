// Одноразовые ссылки бэкапов (T4a, ADR 0007): ключ age, загрузка и скачивание копий.
// Токен: 32 байта случайных (base64url), в памяти только sha256, срок до 10 минут, одно использование.
// Токен виден в аргументах контейнера на сервере, поэтому срок и одноразовость обязательны; сам ключ в задание не попадает.
import { createHash, randomBytes } from 'node:crypto';

export type TokenKind = 'key' | 'upload' | 'transfer' | 'download';
export interface TokenInfo {
  kind: TokenKind;
  /** Сервер, для которого выпущен токен (привязка к процедуре и серверу). */
  server?: string;
  procedure?: number;
  /** Имя копии (upload, transfer, download). */
  file?: string;
  /** upload: ожидаемый sha256 (из записи backups); несовпадение отклоняет файл. */
  sha256?: string;
}

export const TOKEN_TTL_MS = 10 * 60_000;
// shortcut: токены в памяти процесса, рестарт Orbit их гасит (копия повторит запрос); при нескольких инстансах Orbit нужна таблица
const store = new Map<string, { info: TokenInfo; expires: number }>();
const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export function issueToken(info: TokenInfo, now = Date.now(), ttlMs = TOKEN_TTL_MS): string {
  for (const [h, v] of store) if (v.expires <= now) store.delete(h);
  const token = randomBytes(32).toString('base64url');
  store.set(hash(token), { info, expires: now + Math.min(ttlMs, TOKEN_TTL_MS) });
  return token;
}

/** Гасит токен и возвращает сведения, если он действует, нужного вида и ещё не использован; иначе null. */
export function redeemToken(token: string, kind: TokenKind, now = Date.now()): TokenInfo | null {
  const h = hash(token);
  const v = store.get(h);
  if (!v) return null;
  store.delete(h);
  return v.expires > now && v.info.kind === kind ? v.info : null;
}

/** Явное гашение после процедуры (токен мог остаться неиспользованным). */
export const revokeToken = (token: string): void => void store.delete(hash(token));
/** Только для тестов. */
export const resetTokens = (): void => store.clear();

/** Маска токена в URL для логов: /api/backup/<вид>/<токен> → /api/backup/<вид>/***. */
export const maskBackupUrl = (url: string): string => url.replace(/^(\/api\/backup\/(?:key|upload|transfer|download)\/)[^?#]*/, '$1***');

/** Ссылка контроллера для контейнера на сервере: https://<домен Orbit>/api/backup/<вид>/<токен>. */
export const tokenUrl = (domain: string, kind: TokenKind, token: string): string => `https://${domain}/api/backup/${kind}/${token}`;
