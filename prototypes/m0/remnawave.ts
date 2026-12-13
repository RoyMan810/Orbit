// Прототип клиента Remnawave 3.4.11 (М0). Форматы сверены со stand-results.md, фаза D.

export interface RemnawaveOptions {
  baseUrl: string;
  token: string;
}

const SECRET_KEYS = new Set(['privateKey', 'keyFile', 'key', 'certificate', 'certificateFile', 'password', 'secretKey']);

/**
 * Убирает закрытые ключи Reality и TLS из rawInbound перед логированием.
 * На стенде (3.4.11) подтверждены privateKey Reality и certificates[].key Hysteria 2.
 * password (obfs, Shadowsocks) и secretKey добавлены с запасом, на живом ответе не встречались.
 */
export function redactInbound<T>(value: T): T {
  if (Array.isArray(value)) return value.map(redactInbound) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_KEYS.has(k) ? '[redacted]' : redactInbound(v)]),
    ) as T;
  }
  return value;
}

export class RemnawaveClient {
  private readonly opts: RemnawaveOptions;
  constructor(opts: RemnawaveOptions) {
    this.opts = opts;
  }

  private async request(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        // без них панель рвёт соединение (С-П3-3)
        'X-Forwarded-For': '127.0.0.1',
        'X-Forwarded-Proto': 'https',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...extra,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Remnawave ${method} ${path}: HTTP ${res.status}: ${await res.text()}`);
    return res;
  }

  /** Ответы API обёрнуты в {response: ...}. */
  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const json = (await (await this.request(method, path, body)).json()) as { response: T };
    return json.response;
  }

  /** Все inbound (scope config-profiles:read). rawInbound содержит секреты: логировать через redactInbound. */
  /** Ответ панели 3.4.11: { total, inbounds } (проверено на стенде). */
  async listConfigProfiles() {
    const r = await this.api<{
      total: number;
      inbounds: Array<{ uuid: string; profileUuid: string; tag: string; type: string; rawInbound: unknown }>;
    }>('GET', '/api/config-profiles/inbounds');
    return r.inbounds;
  }

  /** port передаём всегда: без него нода получает null и панель идёт на :443 (С-П3-6). */
  createNode(p: { name: string; address: string; port: number; profileUuid: string; inboundUuids: string[] }) {
    return this.api('POST', '/api/nodes', {
      name: p.name,
      address: p.address,
      port: p.port,
      configProfile: { activeConfigProfileUuid: p.profileUuid, activeInbounds: p.inboundUuids },
    });
  }

  getKeygen() {
    return this.api<{ secretKey: string; pubKey: string }>('GET', '/api/keygen');
  }

  createUser(p: { username: string; expireAt: string; squadUuids?: string[] }) {
    return this.api<{ id: string; shortUuid: string; subscriptionUrl: string }>('POST', '/api/users', {
      username: p.username,
      expireAt: p.expireAt,
      hwidDeviceLimit: 0,
      ...(p.squadUuids ? { activeInternalSquads: p.squadUuids } : {}),
    });
  }

  /** Без User-Agent панель отвечает 403 (С-П3-9). Ответ подписки не обёрнут в response. */
  async getSubscription(shortUuid: string, format = 'json'): Promise<string> {
    // не подтверждено: путь /api/sub/<id>/<format> на стенде проверен для json и singbox через панель
    const res = await this.request('GET', `/api/sub/${shortUuid}/${format}`, undefined, {
      'User-Agent': 'orbit-m0-prototype',
    });
    return res.text();
  }
}
