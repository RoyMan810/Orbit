// Клиент API панели Remnawave 3.4.11 для хуков. Формы запросов: docs/m0/stand-results.md, фаза D.
// Всё, что не подтверждено на стенде, помечено TODO(не проверено).

export interface Deps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** Таймаут одного запроса, мс (по умолчанию 15000). */
  timeoutMs?: number;
}

/** Панель ответила отказом (4xx, 500): исход известен. */
export class PanelError extends Error {
  status: number;
  constructor(method: string, path: string, status: number, body: string) {
    // тело ответа нужно для диагностики, но ограничено по длине; токены в ответах ошибок не приходят
    super(`Remnawave ${method} ${path}: HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    this.name = 'PanelError';
    this.status = status;
  }
}
/** Панель не отвечает (чтение): исход известен, ничего не менялось. */
export class PanelUnreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PanelUnreachable';
  }
}
/** Запрос на запись без ответа (сеть, таймаут, 502/503/504): мог примениться, хук выходит с кодом 10. */
export class UnknownOutcomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnknownOutcomeError';
  }
}

const SECRET_KEYS = new Set(['privateKey', 'keyFile', 'key', 'certificate', 'certificateFile', 'password', 'secretKey']);
/** Убирает закрытые ключи Reality и TLS из rawInbound. */
export function redactInbound<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redactInbound) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.has(k) ? '[redacted]' : redactInbound(v)])) as T;
  }
  return value;
}

export interface PanelNode {
  uuid: string;
  name: string;
  address: string;
  port: number | null;
  isConnected?: boolean;
  isConnecting?: boolean;
  isDisabled?: boolean;
  configProfile?: { activeConfigProfileUuid?: string | null; activeInbounds?: (string | { uuid: string })[] };
}
export interface PanelUser {
  uuid?: string;
  id?: string;
  username: string;
  status?: string;
  shortUuid: string;
  activeInternalSquads?: { uuid: string }[];
  subscriptionUrl?: string;
  expireAt?: string | null;
  trafficLimitBytes?: number | null;
  /** Использованный трафик в 3.x лежит здесь (стенд M5, R4: приходит в ответе by-username). */
  userTraffic?: { usedTrafficBytes?: number | null } | null;
  vlessUuid?: string;
}

type Auth = { token: string } | { jwt: string } | null;
const UNKNOWN_STATUSES = new Set([502, 503, 504]);

export class PanelClient {
  private readonly urls: string[];
  private readonly deps: Deps;
  private base: string | undefined;

  /** urls: кандидаты адреса панели по порядку (loopback на сервере панели, затем публичный домен). */
  constructor(urls: string[], deps: Deps) {
    this.urls = [...new Set(urls.map((u) => u.replace(/\/+$/, '')))];
    this.deps = deps;
  }

  private async send(base: string, method: string, path: string, auth: Auth, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return this.deps.fetch(`${base}${path}`, {
      method,
      headers: {
        // без них панель рвёт соединение (ТЗ 8.2, С-П3-3)
        'X-Forwarded-For': '127.0.0.1',
        'X-Forwarded-Proto': 'https',
        ...(auth && 'token' in auth ? { Authorization: `Bearer ${auth.token}` } : {}),
        // JWT администратора принимается только с этим заголовком (С-П3-1)
        ...(auth && 'jwt' in auth ? { Authorization: `Bearer ${auth.jwt}`, 'x-remnawave-client-type': 'browser' } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // пароль и токен панели не должны уехать по чужому адресу из Location
      redirect: 'manual',
      signal: AbortSignal.timeout(this.deps.timeoutMs ?? 15_000),
    }).catch((e: Error) => {
      // «fetch failed» без причины бесполезен: имя не найдено, порт закрыт или сертификату нет доверия, написано в cause
      const c = e.cause as { message?: string; code?: string } | undefined;
      throw c ? new Error(`${e.message}: ${c.message || c.code}`, { cause: c }) : e;
    });
  }

  /** Первый кандидат, который отвечает на /api/auth/status; результат запоминается. */
  async resolve(): Promise<string> {
    if (this.base) return this.base;
    const errors: string[] = [];
    for (const u of this.urls) {
      try {
        const res = await this.send(u, 'GET', '/api/auth/status', null, undefined);
        if (res.ok) return (this.base = u);
        errors.push(`${u}: HTTP ${res.status}`);
      } catch (e) {
        errors.push(`${u}: ${(e as Error).message}`);
      }
    }
    throw new PanelUnreachable(`Панель не отвечает (${errors.join('; ') || 'адрес панели не задан'})`);
  }

  /** Ждёт, пока панель ответит на /api/auth/status. */
  async waitReady(timeoutMs: number, intervalMs = 2000): Promise<void> {
    const deadline = this.deps.now().getTime() + timeoutMs;
    for (;;) {
      try {
        await this.resolve();
        return;
      } catch (e) {
        if (this.deps.now().getTime() >= deadline) throw e;
        await this.deps.sleep(intervalMs);
      }
    }
  }

  /** write: сбой без ответа превращается в UnknownOutcomeError. Ответы панели обёрнуты в {response}. */
  private async call<T>(method: string, path: string, auth: Auth, body?: unknown, write = method !== 'GET'): Promise<T> {
    const base = await this.resolve();
    let res: Response;
    try {
      res = await this.send(base, method, path, auth, body);
    } catch (e) {
      if (write) throw new UnknownOutcomeError(`Remnawave ${method} ${path}: нет ответа (${(e as Error).message}), исход неизвестен`);
      throw new PanelUnreachable(`Remnawave ${method} ${path}: нет ответа (${(e as Error).message})`);
    }
    if (res.status >= 300 && res.status < 400) throw new PanelError(method, path, res.status, 'панель ответила перенаправлением, по нему не переходим: проверьте адрес панели');
    if (!res.ok) {
      if (write && UNKNOWN_STATUSES.has(res.status)) throw new UnknownOutcomeError(`Remnawave ${method} ${path}: HTTP ${res.status}, исход неизвестен`);
      throw new PanelError(method, path, res.status, await res.text().catch(() => ''));
    }
    const text = await res.text();
    if (!text) return undefined as T;
    let json: { response?: T };
    try {
      json = JSON.parse(text) as { response?: T };
    } catch {
      // текст ошибки JSON.parse цитирует тело ответа, а оно может содержать секреты
      throw new PanelUnreachable(`Remnawave ${method} ${path}: ответ не JSON`);
    }
    return (json.response ?? json) as T;
  }

  // TODO(не проверено на стенде): форма ответа /api/auth/status; стенд подтвердил только поле isRegisterAllowed
  authStatus() {
    return this.call<{ isRegisterAllowed?: boolean }>('GET', '/api/auth/status', null);
  }
  // login {username, password} -> {response: {accessToken}} подтверждён (docs/m2/stand-results.md); TODO(не проверено на стенде): поля тела register взяты из контракта
  async register(username: string, password: string): Promise<string> {
    return (await this.call<{ accessToken: string }>('POST', '/api/auth/register', null, { username, password })).accessToken;
  }
  async login(username: string, password: string): Promise<string> {
    return (await this.call<{ accessToken: string }>('POST', '/api/auth/login', null, { username, password }, false)).accessToken;
  }
  /** Токен выпускает только JWT администратора; scopes всегда явно (без них токен получает полный доступ). */
  async createToken(jwt: string, p: { name: string; scopes: string[]; expiresInDays: number }): Promise<{ token: string; uuid: string }> {
    return this.call<{ token: string; uuid: string }>('POST', '/api/tokens', { jwt }, p); // R2: ответ несёт uuid
  }
  /** Токены панели (стенд M3, R2: `response.tokens[]` с uuid и name); только JWT администратора. */
  async listTokens(jwt: string): Promise<{ uuid: string; name: string }[]> {
    return (await this.call<{ tokens: { uuid: string; name: string }[] }>('GET', '/api/tokens', { jwt })).tokens;
  }
  /** R5: 204 без тела; токен после удаления не работает. */
  async deleteToken(jwt: string, uuid: string): Promise<void> {
    await this.call<void>('DELETE', `/api/tokens/${encodeURIComponent(uuid)}`, { jwt });
  }
  /** true: токен принят; false: 401/403 (отозван, истёк, мало прав). Проверка по /api/system/metadata (нужен system:read, С-П3-10). */
  async tokenValid(token: string): Promise<boolean> {
    try {
      await this.call('GET', '/api/system/metadata', { token });
      return true;
    } catch (e) {
      if (e instanceof PanelError && (e.status === 401 || e.status === 403)) return false;
      throw e;
    }
  }
  /** false: 403, у токена нет права на запрос. 401 (токен отозван или истёк) и прочие отказы бросаются. */
  async permitted(token: string, path: string): Promise<boolean> {
    try {
      await this.call('GET', path, { token });
      return true;
    } catch (e) {
      if (e instanceof PanelError && e.status === 403) return false;
      throw e;
    }
  }
  async keygen(token: string): Promise<string> {
    return (await this.call<{ secretKey: string }>('GET', '/api/keygen', { token })).secretKey;
  }
  /** Профили конфигурации: только uuid и имя. Тело профиля (config) содержит закрытые ключи и не читается. */
  async listProfiles(token: string): Promise<{ uuid: string; name: string }[]> {
    // TODO(не проверено на стенде): форма ответа GET /api/config-profiles ({total, configProfiles}, по контракту 3.4.21)
    const r = await this.call<{ configProfiles: { uuid: string; name: string }[] }>('GET', '/api/config-profiles', { token });
    return r.configProfiles.map((p) => ({ uuid: p.uuid, name: p.name }));
  }
  /** Профили вместе с config Xray (в нём закрытые ключи Reality): только для разбора outbounds хуком checks, наружу не отдавать. */
  async profilesWithConfig(token: string): Promise<{ uuid: string; name: string; config: unknown }[]> {
    const r = await this.call<{ configProfiles: { uuid: string; name: string; config: unknown }[] }>('GET', '/api/config-profiles', { token });
    return r.configProfiles.map((p) => ({ uuid: p.uuid, name: p.name, config: p.config }));
  }
  /** Имена пользователей панели (для options), не больше 100 тысяч; complete: false, если в панели их больше. Форма ответа {users, total} подтверждена на стенде (M5, R4). */
  async listUsernames(token: string): Promise<{ names: string[]; complete: boolean }> {
    const out: string[] = [];
    const size = 500;
    let total: number | undefined;
    while (out.length < 100_000) {
      const r = await this.call<{ users: { username: string }[]; total?: number }>('GET', `/api/users?start=${out.length}&size=${size}`, { token });
      out.push(...r.users.map((u) => u.username));
      total = r.total;
      // панель может отдать меньше size: конец списка по total, а пустая страница раньше total это неполный список
      if (!r.users.length || (total === undefined ? r.users.length < size : out.length >= total)) return { names: out, complete: total === undefined || out.length >= total };
    }
    return { names: out, complete: total !== undefined && out.length >= total };
  }
  /** uuid inbound профиля (ответ /api/config-profiles/inbounds, С-П3-4); rawInbound с секретами отбрасывается сразу. */
  async profileInbounds(token: string, profileUuid: string): Promise<string[]> {
    const r = await this.call<{ inbounds: { uuid: string; profileUuid: string }[] }>('GET', '/api/config-profiles/inbounds', { token });
    return r.inbounds.filter((i) => i.profileUuid === profileUuid).map((i) => i.uuid);
  }
  /** Inbound всех профилей вместе с rawInbound (секреты!): только для разбора портов хуком firewall, дальше не передавать. */
  async inboundsRaw(token: string): Promise<{ uuid: string; profileUuid: string; tag?: string; port?: number; rawInbound?: unknown }[]> {
    return (await this.call<{ inbounds: { uuid: string; profileUuid: string; tag?: string; port?: number; rawInbound?: unknown }[] }>('GET', '/api/config-profiles/inbounds', { token })).inbounds;
  }
  /** Имена хостов (remark). */
  async listHosts(token: string): Promise<string[]> {
    return ((await this.call<{ remark: string }[]>('GET', '/api/hosts', { token })) ?? []).map((h) => h.remark);
  }
  // TODO(не проверено на стенде): форма ответа GET /api/nodes (ожидается массив), поля uuid/name/address/port/isConnected (по контракту 3.4.21)
  async listNodes(token: string): Promise<PanelNode[]> {
    return (await this.call<PanelNode[]>('GET', '/api/nodes', { token })) ?? [];
  }
  /** port передаётся всегда: без него панель подключается на :443 (С-П3-6). */
  createNode(token: string, p: { name: string; address: string; port: number; profileUuid: string; inboundUuids: string[] }) {
    return this.call<PanelNode>('POST', '/api/nodes', { token }, {
      name: p.name,
      address: p.address,
      port: p.port,
      configProfile: { activeConfigProfileUuid: p.profileUuid, activeInbounds: p.inboundUuids },
    });
  }
  /** Частичное обновление (С-П3-6: PATCH {uuid, port}); TODO(не проверено на стенде): смена name, address и configProfile тем же PATCH. */
  updateNode(token: string, uuid: string, patch: Record<string, unknown>) {
    return this.call<PanelNode>('PATCH', '/api/nodes', { token }, { uuid, ...patch });
  }
  // TODO(не проверено на стенде): DELETE /api/nodes/{uuid}
  async deleteNode(token: string, uuid: string): Promise<void> {
    await this.call('DELETE', `/api/nodes/${encodeURIComponent(uuid)}`, { token });
  }
  /** null: пользователя нет (404). */
  async userByName(token: string, username: string): Promise<PanelUser | null> {
    try {
      return await this.call<PanelUser>('GET', `/api/users/by-username/${encodeURIComponent(username)}`, { token });
    } catch (e) {
      if (e instanceof PanelError && e.status === 404) return null;
      throw e;
    }
  }
  createUser(token: string, p: { username: string; expireAt: string; squadUuids: string[] }) {
    return this.call<PanelUser>('POST', '/api/users', { token }, {
      username: p.username,
      expireAt: p.expireAt,
      hwidDeviceLimit: 0,
      ...(p.squadUuids.length ? { activeInternalSquads: p.squadUuids } : {}),
    });
  }
  setUserSquads(token: string, username: string, squadUuids: string[]) {
    return this.call<PanelUser>('PATCH', '/api/users', { token }, { username, activeInternalSquads: squadUuids });
  }
  // TODO(не проверено на стенде): GET /api/internal-squads и форма ответа ({internalSquads: [{uuid, name}]}, scope internal-squads:read)
  async listSquads(token: string): Promise<{ uuid: string; name: string }[]> {
    return (await this.call<{ internalSquads: { uuid: string; name: string }[] }>('GET', '/api/internal-squads', { token })).internalSquads;
  }
}

/** Подписка по публичному адресу: без User-Agent клиента ответ 403 (С-П3-9). Возвращает код и тело. */
export async function fetchSubscription(deps: Deps, url: string, userAgent: string): Promise<{ status: number; body: string }> {
  const res = await deps.fetch(url, {
    headers: { 'User-Agent': userAgent, 'X-Forwarded-For': '127.0.0.1', 'X-Forwarded-Proto': 'https' },
    // перенаправление возвращается как есть (3xx): проверка подписки считает его отказом
    redirect: 'manual',
    signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
  });
  return { status: res.status, body: await res.text() };
}
