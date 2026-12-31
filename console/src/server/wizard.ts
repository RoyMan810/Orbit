// Чистая логика мастера нового сервера: выбранное живёт отдельно и ложится поверх общего черновика, поэтому чужие правки не теряются.
import { domainKeysOf, fwPerServer, omit, ownerOf, roleTitles, setDomain, setFwPerServer, sshChoice, type ModuleInfo, type Topology } from '../lib.ts';
import { addService, addServices, ownsModuleConfig, patchServer, primaryFields, setAddress } from '../services.ts';
import { text } from '../text.ts';
import type { ServerRow } from './state.ts';

/** Занято ли имя: искать надо и в Komodo, и в настройках. online: сервер работает; known: есть, но не в сети или только в настройках. */
export function nameUse(name: string, rows: ServerRow[], ...settings: (Topology | null)[]): 'free' | 'online' | 'known' {
  const row = rows.find((r) => r.name === name);
  if (row?.status === 'online') return 'online';
  return row || settings.some((t) => t?.servers.some((s) => s.id === name)) ? 'known' : 'free';
}

type Schema = Record<string, unknown>;
type Values = Record<string, Record<string, unknown>>;
/** Выбор на втором шаге. domains по ключу домена, roles по роли, common по модулю; firewall нет: как в черновике. */
export interface Choice { picked: string[]; address: string; domains: Record<string, string>; roles: Values; common: Values; firewall?: ReturnType<typeof fwPerServer> }
export const noChoice: Choice = { picked: [], address: '', domains: {}, roles: {}, common: {} };

/** Почему набор поставить нельзя; null: можно. Сервисы встают по очереди: следующему может хватить предыдущего. */
export function presetRefusal(t: Topology, modules: ModuleInfo[], server: string, roles: string[], why: (at: Topology, role: string) => string | null): string | null {
  let at = t;
  for (const role of roles) {
    const reason = why(at, role);
    if (reason) return reason;
    at = addService(at, modules, server, role);
  }
  return null;
}

/** Черновик с выбранным. Значения снятых сервисов в него не попадают. */
export function withChoice(t: Topology, modules: ModuleInfo[], server: string, c: Choice): Topology {
  let next = setAddress(addServices(t, modules, server, c.picked), server, c.address);
  for (const role of c.picked) {
    const m = ownerOf(modules, role);
    for (const k of domainKeysOf(m, role)) if (k in c.domains) next = setDomain(next, k, c.domains[k]);
    if (c.roles[role]) next = patchServer(next, server, (s) => ({ ...s, role_config: { ...s.role_config, [role]: c.roles[role] } }));
    if (m && c.common[m.id]) next = { ...next, modules: { ...next.modules, [m.id]: { ...next.modules[m.id], config: c.common[m.id] } } };
  }
  return c.firewall ? setFwPerServer(next, server, c.firewall) : next;
}

/** Включённый файрвол. «С любого адреса» из общих настроек само не выбирается: источник SSH указывает человек. */
export const firewallOn = (t: Topology, server: string): NonNullable<Choice['firewall']> => {
  const ssh = sshChoice(t, server);
  return { ...fwPerServer(t, server), manage: true, ...(ssh.mode === 'any' && ssh.inherited ? { ssh: { allow_from: [] } } : {}) };
};

/** Схема только с обязательными полями без значения по умолчанию: остальные есть на странице сервера. null: таких нет. */
export function primarySchema(schema: Schema | null | undefined): Schema | null {
  const fields = primaryFields(schema ?? null);
  const props = (schema?.properties ?? {}) as Schema;
  return fields.length ? { ...omit(schema!, '$id'), required: fields, properties: Object.fromEntries(fields.map((k) => [k, props[k]])) } : null;
}

/** Что ещё не заполнено у выбранных сервисов. */
export function missingFields(t: Topology, modules: ModuleInfo[], server: string, picked: string[]): string[] {
  const x = text.wizard;
  const title = roleTitles(modules);
  const empty = (schema: Schema | null | undefined, value: Schema | undefined) => {
    const props = (primarySchema(schema)?.properties ?? {}) as Record<string, { title?: string }>;
    return Object.keys(props).filter((k) => value?.[k] === undefined || value[k] === '').map((k) => x.field(props[k].title ?? k));
  };
  return picked.flatMap((role) => {
    const m = ownerOf(modules, role)!;
    const info = m.roles.find((r) => r.name === role)!;
    const sites = [info.expose ?? []].flat() as { domain_key?: string; domain_optional?: boolean }[];
    return [
      ...(sites.some((e) => e.domain_key && !e.domain_optional && !t.domains[e.domain_key]) ? [x.domain(title(role))] : []),
      ...empty(info.config_schema, t.servers.find((s) => s.id === server)?.role_config?.[role]),
      ...(ownsModuleConfig(t, m, server, role) ? empty(m.config_schema, t.modules[m.id]?.config) : []),
    ];
  });
}
