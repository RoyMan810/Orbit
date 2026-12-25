// Обработчики хуков модуля remnawave. Хук один на все роли, роль берётся из входа.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Handler, HookInput, HookOutput } from './io.ts';
import { inboundRules } from './firewall.ts';
import { fetchSubscription, PanelClient, PanelError, UnknownOutcomeError, type Deps } from './panel.ts';

const READY_MS = 45_000; // хук живёт не дольше hooks_timeout_s манифеста (300 с)
const CONNECT_MS = 45_000;
const SUB_READY_MS = 60_000; // контейнер страницы может ещё стартовать после deploy
const STARTING = [502, 503, 504];
const ORBIT_TOKEN_SCOPES = ['nodes:*', 'keygen:read', 'config-profiles:read', 'users:*', 'subscriptions:read', 'system:read', 'internal-squads:read', 'hosts:read'];
/** Минимум по стенду (С-П3-10); в документации scopes страницы не названы. */
const SUB_TOKEN_SCOPES = ['subscriptions:read', 'subscription-page-configs:read', 'system:read'];
export const MONITOR_USER = 'monitor';
const MONITOR_SQUAD = 'orbit-monitor';
const MONITOR_EXPIRE_AT = '2999-12-31T23:59:59.000Z';
const CLIENT_UA = 'Xray-core/26.11.9';

type Ctx = NonNullable<HookInput['context']> & { role_config: Record<string, unknown>; module: { config: Record<string, unknown> } };

const ok = (message?: string, extra: Partial<HookOutput> = {}): HookOutput => ({ status: 'ok', ...(message ? { message } : {}), ...extra });
const fail = (message: string): HookOutput => ({ status: 'fail', message });
export const need = (input: HookInput): Ctx => {
  if (!input.context) throw new Error('В контексте хука нет данных роли');
  return input.context as Ctx;
};

/** Хуки исполняются на контроллере: loopback (127.0.0.1) годится, только если сервер роли и есть контроллер. */
export const loopbackOk = (ctx: NonNullable<HookInput['context']>): boolean => !!ctx.placed_roles.controller?.includes(ctx.server.id);

/** Кандидаты адреса панели: адрес по R2 (loopback, только если роль стоит на сервере контроллера) и публичный домен панели. */
export function panelUrls(ctx: HookInput['context']): string[] {
  if (!ctx) return [];
  const own = (ctx.endpoints as Record<string, unknown>)['remnawave.api'];
  const domain = ctx.domains.panel;
  const local = typeof own === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(own);
  return [typeof own === 'string' && (!local || loopbackOk(ctx)) ? own : '', domain ? `https://${domain}` : ''].filter(Boolean);
}
export const clientOf = (input: HookInput, deps: Deps) => new PanelClient(panelUrls(input.context), deps);

/** Пароль без символов, требующих экранирования; все классы символов гарантированы (политика панели не зафиксирована). */
function genPassword(): string {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789'];
  const all = sets.join('');
  const chars = [...sets.map((s) => s[randomInt(s.length)]), ...Array.from({ length: 29 }, () => all[randomInt(all.length)])];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

const daysUntil = (deps: Deps, days: number) => new Date(deps.now().getTime() + days * 86_400_000).toISOString().slice(0, 10);

/** JWT администратора: регистрация, пока администраторов нет, иначе вход. */
async function adminJwt(c: PanelClient, username: string, password: string): Promise<string> {
  if ((await c.authStatus()).isRegisterAllowed) return c.register(username, password);
  try {
    return await c.login(username, password);
  } catch (e) {
    if (e instanceof PanelError && [400, 401, 403].includes(e.status)) {
      throw new Error(`Вход администратора "${username}" отклонён панелью: администратор уже создан не Orbit или пароль изменён. Задайте пароль администратора в секрете REMNAWAVE_ADMIN_PASSWORD или выпустите токен вручную`, { cause: e });
    }
    throw e;
  }
}

// ---- install

export const install: Handler = async (input, deps) => {
  const have = input.secrets;
  const out: Record<string, string> = {};
  if (input.role === 'panel') {
    // как в инструкции: openssl rand -hex N; WEBHOOK_SECRET_HEADER ровно 64 знака [a-zA-Z0-9] по .env.sample 3.4.11
    const gen: Record<string, () => string> = {
      APP_SECRET: () => randomBytes(64).toString('hex'),
      METRICS_PASS: () => randomBytes(64).toString('hex'),
      WEBHOOK_SECRET_HEADER: () => randomBytes(32).toString('hex'),
      POSTGRES_PASSWORD: () => randomBytes(24).toString('hex'),
      ADMIN_PASSWORD: genPassword,
    };
    for (const [k, f] of Object.entries(gen)) if (!have[k]) out[k] = f();
    return ok(Object.keys(out).length ? `Выданы секреты: ${Object.keys(out).join(', ')}` : 'Секреты уже есть', { secrets: out });
  }
  const token = have.API_TOKEN;
  if (!token) return fail('Токен Orbit для панели не выпущен: сначала нужна панель (роль panel) с выполненным wire');
  const c = clientOf(input, deps);
  if (input.role === 'node') {
    if (have.SECRET_KEY) return ok('SECRET_KEY уже есть');
    return ok('SECRET_KEY получен от панели', { secrets: { SECRET_KEY: await c.keygen(token) } });
  }
  if (input.role === 'subscription-page') {
    if (have.SUB_API_TOKEN) return ok('Токен страницы уже есть');
    const cfg = need(input).module.config;
    if (!have.ADMIN_PASSWORD) return fail('Нет пароля администратора панели: токен страницы выпускается от его имени');
    const jwt = await adminJwt(c, String(cfg.admin_username), have.ADMIN_PASSWORD);
    const name = `orbit-subpage-${deps.now().toISOString().slice(0, 10)}-${randomBytes(2).toString('hex')}`;
    const tok = await c.createToken(jwt, { name, scopes: SUB_TOKEN_SCOPES, expiresInDays: Number(cfg.token_days) });
    return ok(`Токен страницы выпущен, действует до ${daysUntil(deps, Number(cfg.token_days))}`, { secrets: { SUB_API_TOKEN: tok.token }, tokens: { SUB_API_TOKEN: { id: tok.uuid, name } } });
  }
  return ok();
};

// ---- grant (CR-22)

const TOKEN_NAME_MAX = 30; // панель отвечает 400 на имя токена длиннее 30 знаков (стенд M2)

/** `orbit-<модуль>-<роль>`; длинное имя режется с детерминированным хвостом-хешем, чтобы имена разных потребителей не совпали. */
export function grantTokenName(module: string, role: string): string {
  const full = `orbit-${module}-${role}`;
  if (full.length <= TOKEN_NAME_MAX) return full;
  const tail = createHash('sha256').update(full).digest('hex').slice(0, 6);
  return `${full.slice(0, TOKEN_NAME_MAX - 7)}-${tail}`;
}

/** Имя и права нового токена. Имя уникально (id перевыпуска или случайный), чтобы администратор не спутал токен с прежним. */
function tokenKind(g: NonNullable<HookInput['grant']>): { name: string; scopes: string[] } {
  const { module, role } = g.consumer;
  const id = g.rotate?.id ?? `r${randomBytes(4).toString('hex')}`;
  // собственные токены модуля: Orbit и страница подписки
  if (module === 'remnawave' && g.secret === 'API_TOKEN') return { name: `orbit-${id}`, scopes: ORBIT_TOKEN_SCOPES };
  if (module === 'remnawave' && g.secret === 'SUB_API_TOKEN') return { name: `orbit-subpage-${id}`, scopes: SUB_TOKEN_SCOPES };
  const base = grantTokenName(module, role);
  // место под id выпуска; у длинного имени хвост-хеш, чтобы имена разных потребителей не совпали
  const prefix = base.length <= TOKEN_NAME_MAX - 10 ? `${base}-` : `${base.slice(0, 13)}-${createHash('sha256').update(base).digest('hex').slice(0, 6)}-`;
  return { name: `${prefix}${id}`, scopes: g.scopes };
}

export const grant: Handler = async (input, deps) => {
  const g = input.grant;
  if (!g) return fail('В входе хука нет данных grant');
  const rotate = g.rotate;
  const kind = tokenKind(g);
  if (!kind.scopes.length) return fail(`Потребитель ${g.consumer.module}/${g.consumer.role} не объявил права (requires[].scopes): токен без явных scopes получил бы полный доступ`);
  if (!input.secrets.ADMIN_PASSWORD) return fail('Нет пароля администратора панели: токен выпускается от его имени');
  const cfg = need(input).module.config;
  const c = clientOf(input, deps);
  await c.waitReady(READY_MS);
  const jwt = await adminJwt(c, String(cfg.admin_username), input.secrets.ADMIN_PASSWORD);
  const days = Number(cfg.token_days);
  const all = await c.listTokens(jwt);

  /** Удаляются только uuid, выпущенные этим контроллером: токены другого контроллера и ручные не трогаются. Отсутствующий уже отозван. */
  const revoke = async () => {
    const ids = g.revoke ?? [];
    const found = all.filter((t) => ids.includes(t.uuid));
    for (const t of found) await c.deleteToken(jwt, t.uuid);
    return { revoked: ids, note: found.length ? `, отозваны прежние: ${found.map((t) => `${t.name} (${t.uuid.slice(0, 8)})`).join(', ')}` : '' };
  };

  if (rotate?.action === 'discard') {
    for (const t of all.filter((x) => g.revoke?.includes(x.uuid))) await c.deleteToken(jwt, t.uuid);
    return ok('Новый токен удалён', { revoked: g.revoke ?? [] });
  }
  if (rotate?.action === 'revoke') {
    // без действующего токена в панели отзывать нечего: иначе потребитель остался бы без доступа
    if (g.keep && !all.some((t) => t.uuid === g.keep) && all.some((t) => g.revoke?.includes(t.uuid))) return fail('Действующего токена в панели нет, прежние не отозваны');
    const r = await revoke();
    return ok(`Отзыв выполнен${r.note}`, { revoked: r.revoked });
  }

  const issued = await c.createToken(jwt, { name: kind.name, scopes: kind.scopes, expiresInDays: days }).catch((e: unknown) => {
    // ответ потерян: uuid неизвестен, найти такой токен можно только по имени
    if (e instanceof UnknownOutcomeError) e.message += `; в панели мог остаться токен "${kind.name}"`;
    throw e;
  });
  const token = { id: issued.uuid, name: kind.name };
  const until = `${token.name} (${token.id.slice(0, 8)}), действует до ${daysUntil(deps, days)}`;
  if (rotate) {
    let valid = false;
    try {
      valid = await c.tokenValid(issued.token);
    } catch {
      // проверить нечем: новый убирается, прежний остаётся
    }
    if (!valid) {
      await c.deleteToken(jwt, issued.uuid);
      return fail('Новый токен не прошёл проверку и удалён, прежний действует');
    }
    // выпуски того же перевыпуска, ответ о которых потерян: значения нет, отзовутся вместе с прежними
    const also = all.filter((t) => t.name === kind.name).map((t) => ({ id: t.uuid, name: t.name }));
    return { status: 'ok', message: `Новый токен выпущен: ${until}; прежний пока действует`, secret: issued.token, token, also };
  }

  // обычный grant (потеря Variable, восстановление панели): прежние свои удаляются после выпуска нового
  // TODO(не проверено на стенде): панель принимает второй токен с тем же именем
  const r = await revoke();
  return { status: 'ok', message: `Токен выпущен для ${g.consumer.module}/${g.consumer.role}: ${until}${r.note}`, secret: issued.token, token, revoked: r.revoked };
};

// ---- wire

/** Нода панели по имени, затем по адресу. */
export const findNode = (nodes: Awaited<ReturnType<PanelClient['listNodes']>>, name: string, address: string | null) =>
  nodes.find((n) => n.name === name) ?? (address ? nodes.find((n) => n.address === address) : undefined);

export const wire: Handler = async (input, deps) => {
  const have = input.secrets;
  const ctx = need(input);
  const c = clientOf(input, deps);

  if (input.role === 'panel') {
    await c.waitReady(READY_MS);
    if (have.API_TOKEN && (await c.tokenValid(have.API_TOKEN))) return ok('Токен Orbit действителен');
    if (!have.ADMIN_PASSWORD) return fail('Нет пароля администратора: роль panel ещё не прошла install');
    const cfg = ctx.module.config;
    const jwt = await adminJwt(c, String(cfg.admin_username), have.ADMIN_PASSWORD);
    const days = Number(cfg.token_days);
    const name = `orbit-${deps.now().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
    const token = await c.createToken(jwt, { name, scopes: ORBIT_TOKEN_SCOPES, expiresInDays: days });
    return ok(`Токен Orbit выпущен, действует до ${daysUntil(deps, days)}`, { secrets: { API_TOKEN: token.token }, tokens: { API_TOKEN: { id: token.uuid, name } } });
  }

  const token = have.API_TOKEN;
  if (!token) return fail('Токен Orbit для панели не выпущен');

  if (input.role === 'node') {
    const rc = ctx.role_config;
    const name = String(rc.name || input.server);
    const address = ctx.server.address;
    if (!address) return fail(`У сервера "${input.server}" не указан адрес: панели нечего подключать`);
    const profile = rc.config_profile ? String(rc.config_profile) : '';
    if (!profile) return fail('Не выбран профиль конфигурации ноды (параметр config_profile)');
    const port = Number(rc.node_port);
    const found = findNode(await c.listNodes(token), name, address);
    if (!found) {
      const inbounds = await c.profileInbounds(token, profile);
      await c.createNode(token, { name, address, port, profileUuid: profile, inboundUuids: inbounds });
      return ok(`Нода "${name}" создана в панели (${address}:${port})`);
    }
    const patch: Record<string, unknown> = {};
    if (found.name !== name) patch.name = name;
    if (found.address !== address) patch.address = address;
    if (found.port !== port) patch.port = port; // порт передаём явно (С-П3-6)
    const cur = found.configProfile?.activeConfigProfileUuid;
    if (cur !== profile) patch.configProfile = { activeConfigProfileUuid: profile, activeInbounds: await c.profileInbounds(token, profile) };
    if (!Object.keys(patch).length) return ok(`Нода "${name}" уже настроена`);
    await c.updateNode(token, found.uuid, patch);
    return ok(`Нода "${name}" обновлена: ${Object.keys(patch).join(', ')}`);
  }

  if (input.role === 'subscription-page') {
    const user = await c.userByName(token, MONITOR_USER);
    const squads = (await c.listSquads(token)).filter((s) => s.name === MONITOR_SQUAD).map((s) => s.uuid);
    if (user) {
      // сквад часто создают позже пользователя; прочие сквады, выбранные администратором, остаются
      if (squads.length && !user.activeInternalSquads) return { status: 'degraded', message: `Панель не вернула сквады пользователя ${MONITOR_USER}: добавьте его в сквад "${MONITOR_SQUAD}" в панели` };
      const have = (user.activeInternalSquads ?? []).map((s) => s.uuid);
      const missing = squads.filter((s) => !have.includes(s));
      if (!missing.length) return ok(`Пользователь ${MONITOR_USER} уже есть`);
      await c.setUserSquads(token, MONITOR_USER, [...have, ...missing]);
      return ok(`Пользователь ${MONITOR_USER} добавлен в сквад "${MONITOR_SQUAD}"`);
    }
    await c.createUser(token, { username: MONITOR_USER, expireAt: MONITOR_EXPIRE_AT, squadUuids: squads });
    // пользователь без сквада получает заглушки вместо конфигураций: честный статус вместо «ок»
    if (!squads.length) return { status: 'degraded', message: `Пользователь ${MONITOR_USER} создан без сквада: создайте в панели сквад "${MONITOR_SQUAD}" со всеми inbound и добавьте в него ${MONITOR_USER}, иначе подписка содержит заглушки` };
    return ok(`Пользователь ${MONITOR_USER} создан`);
  }
  return ok();
};

// ---- health

/** Рабочие конфигурации в Xray JSON подписки: прокси-outbounds с адресом не 0.0.0.0 (заглушка стенда: vless://0000…@0.0.0.0:1, С-П3-9).
 * Смотрим только outbounds[].settings.vnext[].address и settings.servers[].address; dns.servers и др. адреса не считаются.
 * TODO(стенд): формат живого ответа /json (массив конфигураций с outbounds) не проверен. */
export function hasWorkingConfigs(body: string): boolean | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  let real = false;
  const proxy = (o: unknown) => {
    const ob = o as { protocol?: string; settings?: { vnext?: { address?: unknown; port?: unknown }[]; servers?: { address?: unknown; port?: unknown }[] } };
    if (['freedom', 'blackhole', 'dns'].includes(ob?.protocol ?? '')) return;
    for (const e of [...(ob?.settings?.vnext ?? []), ...(ob?.settings?.servers ?? [])]) {
      if (typeof e?.address === 'string' && e.address && e.address !== '0.0.0.0' && e.port !== 1) real = true;
    }
  };
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (Array.isArray(o.outbounds)) o.outbounds.forEach(proxy);
      Object.values(o).forEach(walk);
    }
  };
  walk(json);
  return real;
}

export const health: Handler = async (input, deps) => {
  const have = input.secrets;
  const ctx = need(input);
  const c = clientOf(input, deps);
  try {
    await c.resolve();
  } catch (e) {
    return fail((e as Error).message);
  }
  const token = have.API_TOKEN;
  if (!token) return fail('Токен Orbit для панели не выпущен');
  if (!(await c.tokenValid(token))) return fail('Токен Orbit отклонён панелью (отозван, истёк или недостаточно прав)');

  if (input.role === 'panel') return ok('Панель отвечает, токен Orbit действителен');

  if (input.role === 'node') {
    const rc = ctx.role_config;
    const name = String(rc.name || input.server);
    const deadline = deps.now().getTime() + CONNECT_MS;
    for (;;) {
      const n = findNode(await c.listNodes(token), name, ctx.server.address);
      if (!n) return fail(`Нода "${name}" не найдена в панели`);
      if (n.isDisabled) return { status: 'degraded', message: `Нода "${name}" отключена в панели` };
      if (n.isConnected) return ok(`Нода "${name}" подключена`);
      if (deps.now().getTime() >= deadline) return fail(`Нода "${name}" не подключилась за ${CONNECT_MS / 1000} с (панель идёт на порт ${n.port ?? 'не задан'})`);
      await deps.sleep(3000);
    }
  }

  if (input.role === 'subscription-page') {
    const user = await c.userByName(token, MONITOR_USER);
    if (!user) return fail(`Пользователя ${MONITOR_USER} нет в панели`);
    if (user.status && user.status !== 'ACTIVE') return fail(`Пользователь ${MONITOR_USER} в статусе ${user.status}: подписка отдаст заглушки`);
    const prefix = String(ctx.module.config.subscription_prefix || '');
    const path = `${prefix ? `/${prefix}` : ''}/${user.shortUuid}/json`;
    // сначала loopback сервера страницы, затем публичный адрес (ingress может быть ещё не применён)
    const bases = [loopbackOk(ctx) ? 'http://127.0.0.1:3010' : '', ctx.domains.subscription ? `https://${ctx.domains.subscription}` : ''].filter(Boolean);
    const errors: string[] = [];
    const deadline = deps.now().getTime() + SUB_READY_MS;
    for (const b of bases) {
      try {
        let r = await fetchSubscription(deps, `${b}${path}`, CLIENT_UA).catch((e: unknown) => e as Error);
        // сетевая ошибка и 502/503/504: страница ещё стартует, повторяем до дедлайна; прочие коды сразу результат
        while ((r instanceof Error || STARTING.includes(r.status)) && deps.now().getTime() < deadline) {
          await deps.sleep(3000);
          r = await fetchSubscription(deps, `${b}${path}`, CLIENT_UA).catch((e: unknown) => e as Error);
        }
        if (r instanceof Error) throw r;
        if (r.status !== 200) return fail(`Подписка ${MONITOR_USER}: HTTP ${r.status} (${b})`);
        const working = hasWorkingConfigs(r.body);
        if (working === null) return fail(`Подписка ${MONITOR_USER}: ответ не Xray JSON (${b})`);
        if (working) return ok(`Подписка ${MONITOR_USER} содержит рабочие конфигурации (${b})`);
        // CR-53: без нод подписке нечего отдать, это порядок установки, а не сбой страницы
        if (!(await c.listNodes(token)).some((n) => n.isConnected)) return { status: 'degraded', message: `Подписка ${MONITOR_USER} отвечает, но подключённых нод в панели пока нет: рабочих конфигураций не будет до их запуска (${b})` };
        return fail(`Подписка ${MONITOR_USER} отвечает 200, но содержит только заглушки: в панели нужен сквад "${MONITOR_SQUAD}" с inbound нод и хосты для них (${b})`);
      } catch (e) {
        errors.push(`${b}: ${(e as Error).message}`);
      }
    }
    // проверить не удалось: не «ок» и не «fail» (подписка может работать)
    return { status: 'degraded', message: `Подписку ${MONITOR_USER} не удалось получить: ${errors.join('; ')}` };
  }
  return ok();
};

// ---- adopt (ADR 0008): права токена и сопоставление нод; в панель ничего не пишет

/** Право и запрос, которым Orbit пользуется на уровне «Наблюдение». */
const OBSERVE_RIGHTS = [['system:read', '/api/system/metadata'], ['nodes:read', '/api/nodes'], ['config-profiles:read', '/api/config-profiles'], ['users:read', '/api/users?start=0&size=1']] as const;

export const adopt: Handler = async (input, deps) => {
  const ctx = need(input);
  const token = input.secrets.API_TOKEN;
  if (!token) return fail('Не задан API-токен панели: создайте его в панели Remnawave (раздел API-токены) и введите в Orbit');
  const c = clientOf(input, deps);
  await c.resolve();
  if (input.role === 'panel') {
    const lack: string[] = [];
    try {
      for (const [scope, path] of OBSERVE_RIGHTS) if (!(await c.permitted(token, path))) lack.push(scope);
    } catch (e) {
      if (e instanceof PanelError && e.status === 401) return fail('Панель отклонила API-токен: он отозван или истёк');
      throw e;
    }
    if (lack.length) return fail(`Токену панели не хватает прав: ${lack.join(', ')}. Создайте токен с этими правами`);
    const servers = (ctx.placed_roles.node ?? []).map((id) => ({ id, address: ctx.server_addresses[id] }));
    const nodes = (await c.listNodes(token)).map((n) => ({ name: n.name, server: servers.find((s) => s.address === n.address)?.id }));
    const linked = nodes.filter((n) => n.server).map((n) => `${n.name} на сервере ${n.server}`);
    const alien = nodes.filter((n) => !n.server).map((n) => n.name);
    const profiles = (await c.listProfiles(token)).map((p) => p.name);
    // хосты Orbit только показывает: ни отсутствие права hosts:read, ни сбой чтения принятие не останавливают
    let hosts: string;
    try {
      hosts = (await c.permitted(token, '/api/hosts')) ? (await c.listHosts(token)).join(', ') || 'нет' : 'не прочитаны, у токена нет права hosts:read';
    } catch {
      hosts = 'не прочитаны, панель ответила ошибкой';
    }
    return ok(`Токен принят. Ноды панели: ${linked.join(', ') || 'связанных с серверами Orbit нет'}${alien.length ? `; без сервера в Orbit: ${alien.join(', ')}` : ''}. Профили: ${profiles.join(', ') || 'нет'}. Хосты: ${hosts}`);
  }
  if (input.role === 'node') {
    const name = String(ctx.role_config.name || input.server);
    const n = findNode(await c.listNodes(token), name, ctx.server.address);
    if (!n) return { status: 'degraded', message: `Нода сервера ${input.server} не найдена в панели ни по имени "${name}", ни по адресу ${ctx.server.address ?? '(не задан)'}: её состояние в панели не проверяется` };
    return ok(`Нода "${n.name}" найдена в панели`);
  }
  return ok();
};

// ---- remove

export const remove: Handler = async (input, deps) => {
  if (input.role !== 'node') return ok('Данные роли сохраняются');
  const ctx = need(input);
  const token = input.secrets.API_TOKEN;
  const name = String(ctx.role_config.name || input.server);
  if (!token) return { status: 'degraded', message: `Токена Orbit нет: удалите ноду "${name}" в панели вручную` };
  const c = clientOf(input, deps);
  try {
    await c.resolve();
  } catch {
    return { status: 'degraded', message: `Панель недоступна: удалите ноду "${name}" в панели вручную` };
  }
  const n = findNode(await c.listNodes(token), name, ctx.server.address);
  if (!n) return ok(`Ноды "${name}" в панели уже нет`);
  await c.deleteNode(token, n.uuid);
  return ok(`Нода "${name}" удалена из панели; данные сервера не тронуты`);
};

// ---- options

export const options: Handler = async (input, deps) => {
  const token = input.secrets.API_TOKEN;
  if (!token) return { status: 'degraded', message: 'Токен Orbit для панели ещё не выпущен: профили недоступны', options: {} };
  const c = clientOf(input, deps);
  try {
    await c.resolve();
  } catch (e) {
    return { status: 'degraded', message: (e as Error).message, options: {} };
  }
  const profiles = await c.listProfiles(token);
  // service_user: поле связи links[].service_user (CR-28 п. 5), список имён отдаётся при запросе для роли panel
  const base = profiles.map((p) => ({ const: p.uuid, title: p.name }));
  if (input.role !== 'panel') return ok(undefined, { options: { config_profile: base } });
  // сбой списка пользователей не ломает остальные поля: degraded с сообщением, service_user пуст
  try {
    const users = await c.listUsernames(token);
    // title не отдаётся: он равен имени, консоль подставляет const сама; вдвое меньше вывода (аудит п. 2)
    const result = { options: { config_profile: base, service_user: users.names.map((u) => ({ const: u })) } };
    if (!users.complete) return { status: 'degraded', message: `Список пользователей панели неполный: показаны первые ${users.names.length}`, ...result };
    return ok(undefined, result);
  } catch (e) {
    return { status: 'degraded', message: `Список пользователей панели недоступен: ${(e as Error).message}`, options: { config_profile: base, service_user: [] } };
  }
};

// ---- firewall

/** Порт или диапазон без перечисленных портов: диапазон, внутри которого лежит порт моста, делится на части. */
function withoutPorts(port: number | [number, number], holes: number[]): (number | [number, number])[] {
  let from = typeof port === 'number' ? port : port[0];
  const to = typeof port === 'number' ? port : port[1];
  const out: [number, number][] = [];
  for (const h of holes.filter((x) => x >= from && x <= to).sort((a, b) => a - b)) {
    if (h > from) out.push([from, h - 1]);
    from = h + 1;
  }
  if (from <= to) out.push([from, to]);
  return out.map(([a, b]) => (a === b ? a : [a, b]));
}

/** ТЗ 11, 8.5: порты inbound ноды из панели (только чтение) и bridge-порты входящих каскадов. Пароль и ключи в вывод не идут. */
export const firewall: Handler = async (input, deps) => {
  if (input.role !== 'node') return ok(undefined, { firewall: { rules: [] } });
  const ctx = need(input);
  const c = clientOf(input, deps);
  try {
    await c.resolve();
  } catch (e) {
    return fail((e as Error).message);
  }
  const token = input.secrets.API_TOKEN;
  if (!token) return fail('Токен Orbit для панели не выпущен');
  const name = String(ctx.role_config.name || input.server);
  const node = findNode(await c.listNodes(token), name, ctx.server.address);
  if (!node) return fail(`Нода "${name}" не найдена в панели`);

  const profile = node.configProfile?.activeConfigProfileUuid;
  const active = new Set((node.configProfile?.activeInbounds ?? []).map((i) => (typeof i === 'string' ? i : i.uuid)));
  const inbounds = (await c.inboundsRaw(token)).filter((i) => i.profileUuid === profile && (!active.size || active.has(i.uuid)));
  // без inbound правил нет: ok с пустым списком закрыл бы порты клиентов
  if (!profile || inbounds.length === 0) return fail(`у ноды ${name} в панели не найдены активные inbound: правила не построены, чтобы не закрыть порты клиентов`);
  const rules: NonNullable<HookOutput['firewall']>['rules'] = [];
  const drift: string[] = [];
  for (const i of inbounds) {
    const r = inboundRules(i);
    rules.push(...r.rules);
    drift.push(...r.drift);
  }
  // каскад: сервер-источник подключается к bridge-порту этого сервера. Bridge-inbound тоже в профиле ноды,
  // но открыт только ноде-входу (ТЗ 11, 8.5): правило «всем» для его порта не создаётся (стенд M5)
  const bridges = ctx.links.filter((l) => l.kind === 'cascade' && l.to === input.server);
  const bridgeProto = (l: (typeof bridges)[number]) => (l.outbound === 'hysteria2' ? 'udp' : 'tcp');
  // пара (порт, протокол): 443/tcp клиентов остаётся при bridge 443/udp
  const out = rules.flatMap((r) => (r.from === 'any' ? withoutPorts(r.port, bridges.filter((l) => bridgeProto(l) === r.proto).map((l) => l.bridge_port)).map((port) => ({ ...r, port })) : [r]));
  for (const l of bridges) out.push({ port: l.bridge_port, proto: bridgeProto(l), from: `server:${l.from}` });
  return ok(undefined, { firewall: { rules: out, ...(drift.length ? { drift } : {}) } });
};
