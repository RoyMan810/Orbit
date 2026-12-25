// Панель Remnawave в памяти для тестов хуков. Повторяет формы, подтверждённые на стенде M0/M2 (docs/m0/stand-results.md, фаза D):
// без X-Forwarded-* соединение рвётся, JWT администратора принимается только с x-remnawave-client-type: browser.
import type { Deps } from '../hooks/lib/panel.ts';

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

export function fakePanel(opts: { base?: string } = {}) {
  const base = opts.base ?? 'http://127.0.0.1:3000';
  const state = {
    admins: [] as { username: string; password: string }[],
    tokens: new Map<string, string[]>(), // токен -> scopes
    tokenInfo: new Map<string, { uuid: string; name: string }>(), // токен -> uuid и имя
    nodes: [] as Record<string, unknown>[],
    users: [] as Record<string, unknown>[],
    profiles: [{ uuid: '11111111-1111-4111-8111-111111111111', name: 'main-profile' }] as { uuid: string; name: string; config?: unknown }[],
    squads: [] as { uuid: string; name: string }[],
    /** Inbound профиля; по умолчанию один с секретом в rawInbound. */
    inbounds: undefined as Record<string, unknown>[] | undefined,
    connectNodes: true,
    /** Первый запрос с такими method и path оборвётся после применения (исход неизвестен). */
    dropAfterWrite: undefined as string | undefined,
    down: false,
    /** POST /api/tokens отвечает 502. */
    tokenCreateFails: false,
    /** GET /api/users отвечает 500 (проверка degraded в options). */
    usersListFails: false,
    /** GET /api/hosts отвечает 500. */
    hostsFail: false,
    sub: { status: 200, body: JSON.stringify([{ outbounds: [{ protocol: 'vless', settings: { vnext: [{ address: 'node.example.com', port: 443 }] } }] }]) },
  };
  const calls: Call[] = [];
  let n = 0;

  const json = (status: number, response?: unknown) => new Response(response === undefined ? null : JSON.stringify({ response }), { status });

  const handle = (method: string, path: string, h: Record<string, string>, body: unknown, search = ''): Response => {
    const bearer = h.authorization?.replace('Bearer ', '');
    const isJwt = !!bearer && bearer.startsWith('jwt-');
    const apiOk = !!bearer && state.tokens.has(bearer);
    const scopes = bearer ? (state.tokens.get(bearer) ?? []) : [];
    const needScope = (s: string) => (apiOk && (scopes.includes(s) || scopes.includes(`${s.split(':')[0]}:*`)) ? null : json(apiOk ? 403 : 401));

    if (method === 'GET' && path === '/api/auth/status') return json(200, { isRegisterAllowed: state.admins.length === 0 });
    if (method === 'POST' && path === '/api/auth/register') {
      if (state.admins.length) return json(403);
      const b = body as { username: string; password: string };
      state.admins.push(b);
      return json(201, { accessToken: `jwt-${b.username}` });
    }
    if (method === 'POST' && path === '/api/auth/login') {
      const b = body as { username: string; password: string };
      return state.admins.some((a) => a.username === b.username && a.password === b.password) ? json(200, { accessToken: `jwt-${b.username}` }) : json(401);
    }
    if (method === 'POST' && path === '/api/tokens') {
      if (state.tokenCreateFails) return json(502);
      if (!isJwt || h['x-remnawave-client-type'] !== 'browser') return json(403);
      const b = body as { name?: string; scopes?: string[]; expiresInDays?: number };
      // как у панели 3.4.11 (проверено на стенде M2): name не длиннее 30 символов
      if (!b.name || b.name.length > 30 || !b.scopes || !b.expiresInDays) return json(400);
      const token = `api-${++n}`;
      state.tokens.set(token, b.scopes);
      state.tokenInfo.set(token, { uuid: `tok-${n}`, name: b.name });
      return json(201, { token, uuid: `tok-${n}`, name: b.name });
    }
    if (method === 'GET' && path === '/api/tokens') {
      if (!isJwt || h['x-remnawave-client-type'] !== 'browser') return json(403);
      return json(200, { tokens: [...state.tokenInfo.values()] });
    }
    if (method === 'DELETE' && path.startsWith('/api/tokens/')) {
      if (!isJwt || h['x-remnawave-client-type'] !== 'browser') return json(403);
      const found = [...state.tokenInfo].find(([, v]) => v.uuid === path.slice('/api/tokens/'.length));
      if (!found) return json(404);
      state.tokens.delete(found[0]);
      state.tokenInfo.delete(found[0]);
      return json(204);
    }
    if (method === 'GET' && path === '/api/system/metadata') return needScope('system:read') ?? json(200, { version: '3.4.11' });
    if (method === 'GET' && path === '/api/keygen') return needScope('keygen:read') ?? json(200, { secretKey: `key-${++n}`, pubKey: 'pub' });
    if (method === 'GET' && path === '/api/config-profiles') {
      return needScope('config-profiles:read') ?? json(200, { total: 1, configProfiles: state.profiles.map((p) => ({ ...p, config: p.config ?? { privateKey: 'SECRET-REALITY-KEY' } })) });
    }
    if (method === 'GET' && path === '/api/config-profiles/inbounds') {
      return needScope('config-profiles:read') ?? json(200, { total: 1, inbounds: state.inbounds ?? [{ uuid: 'in-1', profileUuid: state.profiles[0].uuid, rawInbound: { privateKey: 'SECRET-REALITY-KEY' } }] });
    }
    if (method === 'GET' && path === '/api/hosts') return needScope('hosts:read') ?? (state.hostsFail ? json(500) : null) ?? json(200, [{ remark: 'DE 1' }, { remark: 'FI' }]);
    if (method === 'GET' && path === '/api/nodes') return needScope('nodes:read') ?? json(200, state.nodes);
    if (method === 'POST' && path === '/api/nodes') {
      const denied = needScope('nodes:write');
      if (denied) return denied;
      const b = body as Record<string, unknown>;
      // как на стенде: без port панель ответит port: null и пойдёт на :443
      const node = { uuid: `node-${++n}`, port: null, isConnected: state.connectNodes, ...b, configProfile: { activeConfigProfileUuid: (b.configProfile as { activeConfigProfileUuid: string }).activeConfigProfileUuid } };
      state.nodes.push(node);
      return json(201, node);
    }
    if (method === 'PATCH' && path === '/api/nodes') {
      const b = body as { uuid: string };
      const node = state.nodes.find((x) => x.uuid === b.uuid);
      if (!node) return json(404);
      Object.assign(node, b);
      return json(200, node);
    }
    if (method === 'DELETE' && path.startsWith('/api/nodes/')) {
      const i = state.nodes.findIndex((x) => x.uuid === decodeURIComponent(path.slice('/api/nodes/'.length)));
      if (i < 0) return json(404);
      state.nodes.splice(i, 1);
      return json(200, { isDeleted: true });
    }
    if (method === 'GET' && path === '/api/users') {
      if (state.usersListFails) return json(500);
      const denied = needScope('users:read');
      if (denied) return denied;
      const q = new URLSearchParams(search);
      const start = Number(q.get('start') ?? 0);
      return json(200, { total: state.users.length, users: state.users.slice(start, start + Number(q.get('size') ?? 100)) });
    }
    if (method === 'GET' && path.startsWith('/api/users/by-username/')) {
      const u = state.users.find((x) => x.username === decodeURIComponent(path.slice('/api/users/by-username/'.length)));
      return u ? json(200, u) : json(404);
    }
    if (method === 'POST' && path === '/api/users') {
      const b = body as Record<string, unknown>;
      const u = { id: `user-${++n}`, status: 'ACTIVE', shortUuid: `short${n}`, ...b, activeInternalSquads: ((b.activeInternalSquads ?? []) as string[]).map((uuid) => ({ uuid })) };
      state.users.push(u);
      return json(201, u);
    }
    if (method === 'PATCH' && path === '/api/users') {
      const b = body as { username: string; activeInternalSquads: string[] };
      const u = state.users.find((x) => x.username === b.username);
      if (!u) return json(404);
      u.activeInternalSquads = b.activeInternalSquads.map((uuid) => ({ uuid }));
      return json(200, u);
    }
    if (method === 'GET' && path === '/api/internal-squads') return needScope('internal-squads:read') ?? json(200, { total: state.squads.length, internalSquads: state.squads });
    return json(404);
  };

  const fetchImpl: Deps['fetch'] = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    if (`${url.protocol}//${url.host}` !== new URL(base).origin) {
      calls.push({ method, path: String(input), headers, body });
      // подписка: отвечает тест; остальные адреса недоступны
      if (!url.pathname.endsWith('/json')) throw new TypeError('fetch failed: ECONNREFUSED');
      return new Response(state.sub.body, { status: state.sub.status });
    }
    calls.push({ method, path: url.pathname, headers, body });
    if (state.down) throw new TypeError('fetch failed');
    // панель рвёт соединение без заголовков обратного прокси (ТЗ 8.2)
    if (!headers['x-forwarded-for'] || !headers['x-forwarded-proto']) throw new TypeError('fetch failed: socket hang up');
    const res = handle(method, url.pathname, headers, body, url.search);
    if (state.dropAfterWrite === `${method} ${url.pathname}`) {
      state.dropAfterWrite = undefined;
      throw new TypeError('fetch failed: ECONNRESET');
    }
    return res;
  };

  let clock = Date.parse('2026-12-14T10:00:00Z');
  const deps: Deps = {
    fetch: fetchImpl,
    sleep: async (ms) => void (clock += ms),
    now: () => new Date(clock),
    timeoutMs: 1000,
  };
  return { state, calls, deps, base };
}
