// Клиент API Komodo 2.3.4 на встроенном fetch (ADR 0002: npm-пакет komodo_client не используем, он под GPL).
// Образец: prototypes/m0/komodo.ts. Справочник запросов: https://docs.rs/komodo_client/latest/komodo_client/api/index.html

/** Ключ служебного пользователя или JWT вошедшего пользователя. */
export type KomodoAuth =
  | { type: 'apiKey'; apiKey: string; apiSecret: string }
  | { type: 'jwt'; jwt: string };

export interface KomodoOptions {
  /** https://KOMODO_HOST, без завершающего слэша. */
  baseUrl: string;
  auth: KomodoAuth;
}

export type KomodoGroup = 'read' | 'write' | 'execute';

/** Ошибка HTTP от Komodo. Komodo на неверный JWT отвечает 500, а не 401. */
export class KomodoError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(path: string, status: number, body: string) {
    super(`Komodo ${path}: HTTP ${status}: ${body}`);
    this.name = 'KomodoError';
    this.status = status;
    this.body = body;
  }
}

/** ТЗ 17: Komodo только по HTTPS (иначе ключи и пароль уйдут открытым текстом). */
export function assertHttps(baseUrl: string): void {
  if (new URL(baseUrl).protocol !== 'https:') throw new Error('Komodo: baseUrl должен быть https');
}

const DEFAULT_TIMEOUT_MS = 30_000;
const TERMINAL_TIMEOUT_MS = 10 * 60_000;

/** fetch без редиректов (иначе ключи и тело с секретами уйдут на чужой адрес) и с таймаутом. */
export function komodoFetch(url: string, init: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
  return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
}

export function authHeaders(auth: KomodoAuth): Record<string, string> {
  return auth.type === 'apiKey'
    ? { 'X-Api-Key': auth.apiKey, 'X-Api-Secret': auth.apiSecret }
    : { Authorization: `Bearer ${auth.jwt}` };
}

const EXIT_MARKER = '__KOMODO_EXIT_CODE:';

/** Разбор потока терминала: строки вывода и код выхода из последней строки-маркера. */
export function parseTerminalStream(text: string): { lines: string[]; exitCode: number | null } {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let exitCode: number | null = null;
  const last = lines.at(-1);
  if (last?.startsWith(EXIT_MARKER)) {
    const raw = last.slice(EXIT_MARKER.length).trim();
    // пустой или нечисловой маркер = исход неизвестен (Number("") дал бы 0, то есть ложный успех)
    exitCode = /^-?\d+$/.test(raw) ? Number(raw) : null;
    lines.pop();
  }
  // null = маркера нет: исход неизвестен, не выдаём за успех
  return { lines, exitCode };
}

export interface KomodoServerItem {
  id: string;
  name: string;
  // Поля подтверждены на стенде M1 (docs/m1/stand-results.md); в info есть и другие, они не нужны.
  info: { state?: string; version?: string; err?: string | null; address?: string };
}

export interface OnboardingKey {
  public_key: string;
  name: string;
  enabled?: boolean;
  /** Абсолютное unix-время в мс, 0 = бессрочный. */
  expires?: number;
  /** Серверы, подключённые этим ключом. */
  onboarded?: string[];
}

export interface KomodoUser {
  _id: { $oid: string };
  username: string;
  admin?: boolean;
  enabled?: boolean;
}

export class KomodoClient {
  private readonly opts: KomodoOptions;
  constructor(opts: KomodoOptions) {
    assertHttps(opts.baseUrl);
    this.opts = opts;
  }

  private async post(path: string, body: unknown, timeoutMs?: number): Promise<Response> {
    const res = await komodoFetch(
      `${this.opts.baseUrl}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(this.opts.auth) },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    if (!res.ok) throw new KomodoError(path, res.status, await res.text());
    return res;
  }

  async call<T = unknown>(group: KomodoGroup, type: string, params: object = {}): Promise<T> {
    const res = await this.post(`/${group}`, { type, params });
    return (await res.json()) as T;
  }

  getVersion() {
    return this.call<{ version: string }>('read', 'GetVersion');
  }

  listServers() {
    return this.call<KomodoServerItem[]>('read', 'ListServers');
  }

  deleteServer(id: string) {
    return this.call('write', 'DeleteServer', { id });
  }

  /** expires: абсолютное unix-время в мс, 0 = без срока (стенд M1). */
  createOnboardingKey(p: { name: string; expires?: number }) {
    return this.call<{ private_key: string; created: OnboardingKey }>('write', 'CreateOnboardingKey', p);
  }

  listOnboardingKeys() {
    return this.call<OnboardingKey[]>('read', 'ListOnboardingKeys');
  }

  deleteOnboardingKey(publicKey: string) {
    return this.call('write', 'DeleteOnboardingKey', { public_key: publicKey });
  }

  // TODO(не подтверждено): полный набор полей CreateServiceUser (на стенде: username, description).
  createServiceUser(p: { username: string; description?: string }) {
    return this.call<KomodoUser>('write', 'CreateServiceUser', p);
  }

  // TODO(не подтверждено): поля ответа и параметр expires у CreateApiKeyForServiceUser.
  createApiKeyForServiceUser(p: { user_id: string; name: string; expires?: number }) {
    return this.call<{ key: string; secret: string }>('write', 'CreateApiKeyForServiceUser', p);
  }

  createVariable(p: { name: string; value: string; is_secret?: boolean }) {
    return this.call('write', 'CreateVariable', p);
  }

  // TODO(не подтверждено): форма ответа GetVariable (поле is_secret) проверить на стенде.
  getVariable(name: string) {
    return this.call<{ name: string; is_secret?: boolean }>('read', 'GetVariable', { name });
  }

  // Запросы мастера (T6). TODO(не подтверждено): проверить в T8 формы и имена всех пяти запросов ниже.
  listUsers() {
    return this.call<KomodoUser[]>('read', 'ListUsers');
  }

  createLocalUser(p: { username: string; password: string }) {
    return this.call<KomodoUser>('write', 'CreateLocalUser', p);
  }

  updateUserAdmin(p: { user_id: string; admin: boolean }) {
    return this.call('write', 'UpdateUserAdmin', p);
  }

  updateUserBasePermissions(p: { user_id: string; enabled: boolean }) {
    return this.call('write', 'UpdateUserBasePermissions', p);
  }

  updateVariableValue(p: { name: string; value: string }) {
    return this.call('write', 'UpdateVariableValue', p);
  }

  /** Команда на сервере. Нужны Server Read + специальное право Terminal. */
  async executeTerminal(server: string, command: string, terminal = 'orbit', timeoutMs = TERMINAL_TIMEOUT_MS) {
    const res = await this.post('/terminal/execute', {
      target: { type: 'Server', params: { server } },
      terminal,
      command,
      init: { command: 'bash', recreate: 'Always' },
    }, timeoutMs);
    // TODO(не подтверждено): потоковое чтение по мере прихода; здесь читаем тело целиком
    return parseTerminalStream(await res.text());
  }
}

/** Проверка сессии: 200 = пользователь, любой другой ответ (в т.ч. 500) = сессия закончена. */
export async function getUser(baseUrl: string, jwt: string): Promise<KomodoUser | null> {
  assertHttps(baseUrl);
  const res = await komodoFetch(`${baseUrl}/user`, { headers: authHeaders({ type: 'jwt', jwt }) });
  if (res.status !== 200) return null;
  return (await res.json()) as KomodoUser;
}
