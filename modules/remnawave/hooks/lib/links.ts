// Поиск каскадов в профилях нод (хук options с query: 'links'), только чтение.
// В профилях закрытые ключи и vlessUuid: наружу идут только поля FoundLink, а тексты ошибок панели (они цитируют ответ) заменяются своими.
import { isIP } from 'node:net';
import type { FoundLink } from '../../../../server/src/hooks/runner.ts';
import { compareAddr, nodeOf, outboundsOf } from './checks.ts';
import { clientOf, need, options } from './handlers.ts';
import type { Handler } from './io.ts';
import { PanelError, type PanelNode } from './panel.ts';

export const optionsOrLinks: Handler = (input, deps) => (input.query === 'links' ? findLinks(input, deps) : options(input, deps));

const findLinks: Handler = async (input, deps) => {
  const ctx = need(input);
  const token = input.secrets.API_TOKEN;
  if (!token) return { status: 'fail', message: 'Каскады не прочитаны: у Orbit ещё нет доступа к панели. Сначала примените изменения с панелью.' };
  const c = clientOf(input, deps);
  let nodes: PanelNode[];
  let profiles: Awaited<ReturnType<typeof c.profilesWithConfig>>;
  try {
    [nodes, profiles] = [await c.listNodes(token), await c.profilesWithConfig(token)];
  } catch (e) {
    const denied = e instanceof PanelError && (e.status === 401 || e.status === 403);
    return { status: 'fail', message: denied ? 'Каскады не прочитаны: панель отклонила токен Orbit. Проверьте его срок и права.' : 'Каскады не прочитаны: панель не ответила или ответила ошибкой. Проверьте, что она работает, и повторите.' };
  }

  const found: { link: FoundLink; id: string | null }[] = [];
  const unread: string[] = [];
  const byName: string[] = [];
  const noIp = new Set<string>();
  for (const from of ctx.placed_roles.node ?? []) {
    const own = ctx.server_addresses[from];
    const node = nodeOf(nodes, from, own) as PanelNode | undefined;
    if (node && own && compareAddr(node.address, own) !== 'same') byName.push(from);
    if (node?.isDisabled) continue;
    const profile = profiles.find((p) => p.uuid === node?.configProfile?.activeConfigProfileUuid);
    const outbounds = profile && outboundsOf(profile.config);
    if (!outbounds) {
      unread.push(from);
      continue;
    }
    for (const { kind, address, port, id } of outbounds) {
      if (typeof address !== 'string' || !address || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) continue;
      const to = Object.entries(ctx.server_addresses).find(([, a]) => a && compareAddr(address, a) === 'same')?.[0] ?? null;
      // свой же сервер или IP не из Orbit: не каскад; домен без совпадения решает человек
      if (to === from) continue;
      if (!to && isIP(address)) {
        // IP мог принадлежать серверу, у которого в Orbit имя хоста или адреса нет
        for (const [id, a] of Object.entries(ctx.server_addresses)) if (id !== from && !isIP(a ?? '')) noIp.add(id);
        continue;
      }
      found.push({ link: { from, to, address, outbound: kind, bridge_port: port as number, exact: to !== null }, id });
    }
  }

  const notes: string[] = [];
  if (unread.length) notes.push(`Ноды или их профили не прочитаны, каскады с этих серверов не проверены: ${unread.join(', ')}.`);
  if (byName.length) notes.push(`Нода найдена только по имени, адрес в панели другой: ${byName.join(', ')}. Проверьте адрес сервера.`);
  if (noIp.size) notes.push(`В Orbit не указан IP серверов: ${[...noIp].join(', ')}. Каскады к ним могли не найтись: укажите IP и повторите поиск.`);
  if (found.length) {
    const manual = 'Выберите пользователя каскада вручную.';
    try {
      const { users, complete } = await c.listUsers(token);
      const names = new Map(users.flatMap((u) => (u.vlessUuid ? [[u.vlessUuid.toLowerCase(), u.username] as const] : [])));
      for (const f of found) {
        const name = f.id ? names.get(f.id) : undefined;
        if (name) f.link.service_user = name;
      }
      if (!complete && found.some((f) => !f.link.service_user)) notes.push(`Список пользователей панели прочитан не весь. ${manual}`);
    } catch {
      notes.push(`Список пользователей панели недоступен. ${manual}`);
    }
  }
  const links = [...new Map(found.map((f) => [JSON.stringify(f.link), f.link])).values()];
  return { status: notes.length ? 'degraded' : 'ok', ...(notes.length ? { message: notes.join(' ') } : {}), options: { links } };
};
