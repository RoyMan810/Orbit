// Хук checks: только чтение API панели. Отдаёт цели пробы по связям и сигналы Orbit:
// C3 (monitor и служебный пользователь каскада), сверка учётных данных с outbound ноды-входа, статус нод в панели.
// Вызывается один раз на панель (роль panel); для прочих ролей возвращает пустой результат.
import { isIP } from 'node:net';
import type { HookChecks, HookInput, HookOutput } from '../../../../server/src/hooks/runner.ts';
import type { TopologyLink } from '../../../../server/src/topology/types.ts';
import { clientOf, findNode, MONITOR_USER, need } from './handlers.ts';
import type { Handler } from './io.ts';
import { PanelError, type PanelClient, type PanelNode, type PanelUser } from './panel.ts';

type Signal = NonNullable<HookChecks['signals']>[number];
type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => (x && typeof x === 'object' ? (x as Obj) : {});

/** Идентификатор сигнала: только [a-z0-9.-]. */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9.-]+/g, '-');

/** C3: пользователь есть, ACTIVE, не истёк, лимит трафика не исчерпан. Возвращает причину отказа или null. */
export function userProblem(u: PanelUser | null, name: string, now: Date): string | null {
  if (!u) return `Пользователя ${name} нет в панели`;
  if (u.status && u.status !== 'ACTIVE') return `Пользователь ${name} в статусе ${u.status}`;
  if (u.expireAt && Date.parse(u.expireAt) <= now.getTime()) return `У пользователя ${name} истёк срок (${u.expireAt})`;
  const used = u.userTraffic?.usedTrafficBytes;
  if (u.trafficLimitBytes && typeof used === 'number' && used >= u.trafficLimitBytes) return `У пользователя ${name} исчерпан лимит трафика`;
  return null;
}

/** Лимит трафика задан, но userTraffic в ответе панели не пришёл: проверка пропущена, об этом пишем в message (не fail). */
export const limitNote = (u: PanelUser | null): string => (u?.trafficLimitBytes && typeof u.userTraffic?.usedTrafficBytes !== 'number' ? '; лимит трафика не проверен: панель не вернула userTraffic' : '');

const normIp = (a: string): string | null => {
  const v = isIP(a);
  if (v !== 6) return v ? a : null;
  const [ip, zone] = a.split('%'); // URL не принимает зону (fe80::1%eth0)
  return new URL(`http://[${ip}]`).hostname.slice(1, -1) + (zone ? `%${zone}` : '');
};
/** same/differ: оба IP (сравнение нормализованное) или строки равны; unknown: хотя бы одна сторона домен и строки разные. */
export function compareAddr(a: string, b: string): 'same' | 'differ' | 'unknown' {
  const x = normIp(a);
  const y = normIp(b);
  if (x && y) return x === y ? 'same' : 'differ';
  return a.toLowerCase() === b.toLowerCase() ? 'same' : 'unknown';
}

/** Исходящее подключение VLESS или Hysteria 2: плоская форма (settings.address/id) и vnext[0]; null: другой протокол. id это секрет, наружу не отдавать. */
// Hysteria 2: панель кладёт в auth inbound vlessUuid пользователя (Remnawave 3.4.11, подписка /json служебного пользователя)
export function readOutbound(o: unknown): { kind: TopologyLink['outbound']; address: unknown; port: unknown; id: string | null } | null {
  const ob = obj(o);
  const hy = ob.protocol === 'hysteria';
  if (!hy && ob.protocol !== 'vless') return null;
  const st = obj(ob.settings);
  const vnext = obj(Array.isArray(st.vnext) ? st.vnext[0] : undefined);
  const flat = hy || typeof st.address === 'string';
  const { address, port } = flat ? st : vnext;
  const id = hy ? obj(obj(ob.streamSettings).hysteriaSettings).auth : flat ? st.id : obj(Array.isArray(vnext.users) ? vnext.users[0] : undefined).id;
  return { kind: hy ? 'hysteria2' : 'vless', address, port, id: typeof id === 'string' ? id.toLowerCase() : null };
}
/** null: профиль не прочитан (config не объект, outbounds не массив). Без outbounds config допустим: Xray-core его принимает (infra/conf/xray.go). */
export const outboundsOf = (config: unknown) => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const { outbounds: list = [] } = config as Obj;
  return Array.isArray(list) ? (list as unknown[]).map(readOutbound).filter((o) => o !== null) : null;
};

/** Учётные данные outbound ноды-входа к выходу связи. undecided: нашёлся outbound с тем же портом, но адреса домен и IP несопоставимы. */
export function findOutboundId(config: unknown, exit: { address: string | null; port: number }, kind: 'vless' | 'hysteria2' = 'vless'): { id: string | null; seen: string[]; undecided: boolean } {
  const seen: string[] = [];
  let undecided = false;
  for (const { kind: k, address, port, id } of outboundsOf(config) ?? []) {
    if (k !== kind) continue;
    seen.push(`${String(address)}:${String(port)}`);
    if (port !== exit.port) continue;
    const cmp = exit.address && typeof address === 'string' ? compareAddr(address, exit.address) : 'same';
    if (cmp === 'differ') continue;
    if (cmp === 'unknown') {
      undecided = true;
      continue;
    }
    return { id, seen, undecided: false };
  }
  return { id: null, seen, undecided };
}

export const checks: Handler = async (input, deps) => {
  if (input.role !== 'panel') return { status: 'ok', checks: { signals: [] } };
  const panelObject = `service:${input.server}:remnawave.panel`;
  const panelSignal = (ok: boolean, message: string): Signal => ({ id: 'panel.api', object: panelObject, depends: [`server:${input.server}`], title: 'API панели Remnawave', ok, message });
  const token = input.secrets.API_TOKEN;
  // панель не опрошена: полный список проверок неизвестен, поэтому status fail (планировщик не чистит каталог), а сигнал panel.api остаётся
  const down = (message: string): HookOutput => ({ status: 'fail', message, checks: { signals: [panelSignal(false, message)] } });
  if (!token) return down('Токен Orbit для панели не выпущен');
  const c = clientOf(input, deps);
  try {
    await c.resolve();
  } catch (e) {
    return down((e as Error).message);
  }
  try {
    return { status: 'ok', checks: await collect(input, c, token, deps.now(), panelSignal(true, 'Панель отвечает')) };
  } catch (e) {
    const denied = e instanceof PanelError && (e.status === 401 || e.status === 403);
    return down(denied ? 'Токен Orbit отклонён панелью (отозван, истёк или мало прав)' : (e as Error).message);
  }
};

/** Имя ноды в панели (role_config.name) хуку не видно: сначала адрес сервера, id как имя только запасной путь. */
export const nodeOf = (nodes: Parameters<typeof findNode>[0], server: string, address: string | null | undefined) =>
  (address ? nodes.find((n) => n.address === address) : undefined) ?? findNode(nodes, server, null);

async function collect(input: HookInput, c: PanelClient, token: string, now: Date, panelOk: Signal): Promise<HookChecks> {
  const ctx = need(input);
  const links: TopologyLink[] = ctx.links;
  const panelDep = [`service:${input.server}:remnawave.panel`];
  const signals: Signal[] = [panelOk];
  const probe_targets: NonNullable<HookChecks['probe_targets']> = [];

  const nodes = await c.listNodes(token);
  for (const sid of ctx.placed_roles.node ?? []) {
    const n = nodeOf(nodes, sid, ctx.server_addresses[sid]);
    const [ok, message] = !n ? [false, `Ноды сервера ${sid} нет в панели`]
      : n.isDisabled ? [true, 'Нода отключена администратором в панели (не авария)']
      : n.isConnected ? [true, 'Нода подключена к панели']
      : [false, 'Нода не подключена к панели'];
    signals.push({ id: `node.${slug(sid)}`, object: `service:${sid}:remnawave.node`, depends: [`server:${sid}`], title: `Нода ${sid} в панели`, ok, message });
  }
  if (!links.length) return { signals };

  const monitor = await c.userByName(token, MONITOR_USER);
  const profiles = links.some((l) => l.service_user) ? await c.profilesWithConfig(token) : [];
  // подписка monitor у Subscription Page; без её домена цели пробы не строятся (подписка панели без страницы: не проверено)
  const prefix = String(ctx.module.config.subscription_prefix || '');
  const subBase = ctx.domains.subscription ? `https://${ctx.domains.subscription}${prefix ? `/${prefix}` : ''}` : null;

  // на принятой панели Orbit сам пользователя не создаёт: его отсутствие не отказ, проверить просто нечем
  const unchecked = !monitor && ctx.adopted ? `Не проверяется: в панели нет пользователя ${MONITOR_USER}, а в принятой установке Orbit его не создаёт` : null;
  const probe_skipped: NonNullable<HookChecks['probe_skipped']> = unchecked ? links.map((l) => ({ link: l.id, reason: unchecked })) : [];

  for (const l of links) {
    const object = `link:${l.id}`;
    const sig = (id: string, title: string, problem: string | null, okMessage: string): Signal => ({ id, object, depends: panelDep, title, ok: !problem, message: problem ?? okMessage });
    const mp = userProblem(monitor, MONITOR_USER, now);
    const ms = sig(`c3.${slug(l.id)}.monitor`, `C3 связь ${l.id}: пользователь ${MONITOR_USER}`, mp, `Пользователь ${MONITOR_USER} активен${limitNote(monitor)}`);
    signals.push(unchecked ? { ...ms, unchecked: true, message: unchecked } : ms);
    const entry = ctx.server_addresses[l.from];
    if (monitor && !mp && subBase && entry) {
      probe_targets.push({ link: l.id, subscription_url: `${subBase}/${monitor.shortUuid}/json`, entry_address: entry, expected_exit_ip: l.expected_exit_ip, depends: [`service:${input.server}:remnawave.panel`, `service:${l.from}:remnawave.node`, `service:${l.to}:remnawave.node`] });
    }
    if (!l.service_user) continue;

    const user = await c.userByName(token, l.service_user);
    const up = userProblem(user, l.service_user, now);
    signals.push(sig(`c3.${slug(l.id)}.service-user`, `C3 связь ${l.id}: служебный пользователь ${l.service_user}`, up, `Служебный пользователь ${l.service_user} активен${limitNote(user)}`));

    const entryNode = nodeOf(nodes, l.from, entry) as PanelNode | undefined;
    const profileUuid = entryNode?.configProfile?.activeConfigProfileUuid;
    const profile = profiles.find((p) => p.uuid === profileUuid);
    let problem: string | null;
    let okMessage = 'Учётные данные outbound совпадают с пользователем';
    let undecided = false;
    // пользователя нет: сигнал credentials остаётся (в отказе), иначе чистка сочла бы проверку снятой и закрыла инцидент
    if (!user) problem = `Пользователя ${l.service_user} нет в панели: сверка учётных данных невозможна`;
    else if (!entryNode || !profile) problem = `Не удалось найти профиль ноды-входа ${l.from} в панели: сверка учётных данных невозможна`;
    else {
      const found = findOutboundId(profile.config, { address: ctx.server_addresses[l.to] ?? null, port: l.bridge_port }, l.outbound);
      if (found.id === null && found.undecided) {
        problem = null;
        undecided = true;
        okMessage = 'Адрес задан доменом, сверка не выполнена';
      } else if (found.id === null) problem = `В профиле ноды-входа ${l.from} нет ${l.outbound === 'hysteria2' ? 'hysteria' : 'vless'} outbound к ${ctx.server_addresses[l.to] ?? l.to}:${l.bridge_port}${found.seen.length ? ` (есть: ${found.seen.join(', ')})` : ''}`;
      else if (found.id !== (user.vlessUuid ?? '').toLowerCase()) problem = `Учётные данные outbound профиля ${profile.name} не совпадают с vlessUuid пользователя ${l.service_user}: пароль или пользователь выхода сменились, каскад не работает`;
      else problem = null;
    }
    signals.push({ ...sig(`c3.${slug(l.id)}.credentials`, `Связь ${l.id}: учётные данные outbound и пользователь ${l.service_user}`, problem, okMessage), ...(undecided ? { unchecked: true } : {}) });
  }
  return { probe_targets, probe_skipped, signals };
}
