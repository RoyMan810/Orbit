// Кандидат отката и импорта: что получится из целевой топологии при нынешних секретах, принятых установках и доступе администратора.
// Чистая функция: ничего не читает и не пишет, черновик сохраняет только PUT /api/draft.
import { isDeepStrictEqual } from 'node:util';
import type { ModuleRegistry } from '../modules/registry.ts';
import { placedRoles, variableName } from '../render/context.ts';
import { BUILTIN_ROLES } from './builtin.ts';
import type { RevisionVersions } from '../updates/pins.ts';
import { getAt, isMarker, secretFields, secretName, setAt } from './secrets.ts';
import { EXTERNAL_INGRESS, isAdopted, type Issue, type ServerFirewall, type Topology, type TopologyServer } from './types.ts';
import { sshPort, validateTopology, sshSources } from './validate.ts';

export interface CandidateInput {
  target: Topology;
  /** Версии целевой ревизии и действующие сейчас. */
  versions: RevisionVersions;
  current: RevisionVersions;
  /** Отсюда берутся секреты, принятые установки и доступ администратора. */
  draft: Topology;
  applied: Topology | null;
  registry: ModuleRegistry;
  /** Имена Variables Komodo. */
  variables: string[];
  /** Импорт: вложенный секрет (свой сертификат) без маркера черновика вводится заново, Variable с таким именем не в счёт. */
  askNested?: boolean;
}

type Version = { tag: string; digest: string };
export interface VersionChange { module?: string; stack?: string; image: string; revision: Version | null; current: Version | null }

export interface Candidate {
  topology: Topology;
  /** Непустой список: черновик этим кандидатом не заменяют. */
  errors: Issue[];
  /** Секреты, значения которых надо ввести в топологию кандидата перед PUT /api/draft. */
  secrets: { module: string; path: string[]; name: string }[];
  /** Различия версий образов: откат их не меняет. */
  versions: VersionChange[];
  warnings: string[];
}

const adoptedRoles = (s: TopologyServer | undefined) => (s ? s.roles.filter((r) => isAdopted(s, r)) : []);
const external = (s: TopologyServer | undefined) => s?.ingress === EXTERNAL_INGRESS;

/** Принятые установки и чужой ingress берутся из черновика. */
function mergeServers(target: Topology, draft: Topology, registry: ModuleRegistry): { servers: TopologyServer[]; errors: Issue[] } {
  const errors: Issue[] = [];
  const merge = (want: TopologyServer, cur: TopologyServer | undefined, si: number): TopologyServer => {
    const out = structuredClone(want);
    const mine = adoptedRoles(cur);
    for (const r of mine) {
      if (out.roles.includes(r) && !isAdopted(want, r)) {
        errors.push({ rule: 'R1', severity: 'error', path: `servers[${si}].roles`, message: `${registry.roleOwner(r)?.role.title ?? r}: сейчас принята, а в ревизии её ставил Orbit.`, hint: 'Принятые установки откат не меняет: снимите роль с управления или выберите другую ревизию.', server: want.id });
      }
    }
    // принятая в ревизии, но уже не принятая и не поставленная Orbit: заново не принимаем
    out.roles = out.roles.filter((r) => !isAdopted(want, r) || cur?.roles.includes(r));
    out.roles.push(...mine.filter((r) => !out.roles.includes(r)));
    for (const k of ['adopted', 'adopted_static'] as const) {
      delete out[k];
      if (cur?.[k]) Object.assign(out, { [k]: structuredClone(cur[k]) });
    }
    for (const r of mine) if (cur!.role_config?.[r]) (out.role_config ??= {})[r] = structuredClone(cur!.role_config[r]);
    if (external(cur) || external(want)) {
      if (cur?.ingress) out.ingress = cur.ingress;
      else delete out.ingress;
      out.roles = out.roles.filter((r) => r !== 'ingress' || cur?.roles.includes(r));
      if (cur?.roles.includes('ingress') && !out.roles.includes('ingress')) out.roles.push('ingress');
    }
    return out;
  };
  const servers = target.servers.map((s, i) => merge(s, draft.servers.find((x) => x.id === s.id), i));
  // сервера в ревизии ещё нет, а принятое или чужой ingress на нём остаются
  for (const cur of draft.servers) {
    if (target.servers.some((s) => s.id === cur.id) || !(cur.adopted?.length || cur.adopted_static?.length || external(cur))) continue;
    const roles = cur.roles.filter((r) => isAdopted(cur, r) || (r === 'ingress' && external(cur)));
    servers.push(merge({ id: cur.id, ...(cur.address ? { address: cur.address } : {}), roles, adopted: cur.adopted, adopted_static: cur.adopted_static }, cur, servers.length));
  }
  return { servers, errors };
}

/** Доступ администратора остаётся нынешним: старый адрес или порт SSH закрыл бы путь к серверу. */
function mergeFirewall(target: Topology, draft: Topology, servers: TopologyServer[]): Topology['firewall'] {
  const out: Topology['firewall'] = { ...structuredClone(target.firewall), admin_allow_from: [...draft.firewall.admin_allow_from] };
  delete out.ssh;
  if (draft.firewall.ssh) out.ssh = structuredClone(draft.firewall.ssh);
  const per: Record<string, ServerFirewall> = {};
  for (const { id } of servers) {
    // сервера нет в ревизии (принятое, чужой ingress): его файрвол целиком нынешний
    if (!target.servers.some((s) => s.id === id)) {
      if (draft.firewall.per_server?.[id]) per[id] = structuredClone(draft.firewall.per_server[id]);
      continue;
    }
    const known = draft.servers.some((s) => s.id === id);
    const want = target.firewall.per_server?.[id];
    const cur = draft.firewall.per_server?.[id];
    const entry: ServerFirewall = structuredClone(want ?? {});
    delete entry.ssh;
    if (known && cur?.ssh) entry.ssh = structuredClone(cur.ssh);
    // новый сервер слушает тот порт SSH, что был в ревизии
    if (!known) entry.ssh = { port: sshPort(target, id) };
    for (const p of entry.close_published ?? []) {
      delete p.allow_from;
      const same = cur?.close_published?.find((x) => x.port === p.port && x.proto === p.proto);
      if (same?.allow_from) p.allow_from = [...same.allow_from];
    }
    if (want || Object.keys(entry).length) per[id] = entry;
  }
  delete out.per_server;
  if (target.firewall.per_server || Object.keys(per).length) out.per_server = per;
  return out;
}

export function buildCandidate(input: CandidateInput): Candidate {
  const { target, draft, registry } = input;
  const { servers, errors } = mergeServers(target, draft, registry);
  const out: Topology = { ...structuredClone(target), servers, firewall: mergeFirewall(target, draft, servers) };

  // модули и домены принятых ролей
  const warnings: string[] = [];
  // доступ по SSH берётся нынешний; если его нет, файрвол не включаем, чтобы выбор сделал администратор
  for (const [id, fw] of Object.entries(out.firewall.per_server ?? {})) {
    if (!fw.manage || sshSources(out, id).length) continue;
    delete fw.manage;
    warnings.push(`Управление файрволом сервера "${id}" не включено: выберите на экране «Файрвол», откуда разрешён SSH.`);
  }
  /** Модули, чей раздел остаётся нынешним, и почему. */
  const keep = new Map<string, string>();
  for (const s of draft.servers) {
    for (const role of adoptedRoles(s)) {
      const owner = registry.roleOwner(role);
      if (!owner) continue;
      keep.set(owner.module.id, 'у него есть принятые роли, раздел описывает работающую установку');
      for (const e of [owner.role.expose ?? []].flat()) {
        if (!e.domain_key) continue;
        if (draft.domains[e.domain_key] === undefined) delete out.domains[e.domain_key];
        else out.domains[e.domain_key] = draft.domains[e.domain_key];
      }
    }
  }

  // адреса интерфейсов контроллера остаются нынешними: старый домен закрыл бы вход в Orbit
  const ctl = draft.servers.find((s) => s.roles.includes('controller'));
  for (const role of ctl?.roles ?? []) {
    for (const e of [(BUILTIN_ROLES[role] ?? registry.roleOwner(role)?.role)?.expose ?? []].flat()) {
      const now = e.domain_key && (BUILTIN_ROLES[role] || e.admin_only) ? draft.domains[e.domain_key] : undefined;
      if (now === undefined || out.domains[e.domain_key!] === now) continue;
      out.domains[e.domain_key!] = now;
      // сертификат нового адреса описан в нынешнем разделе ingress: с прежним он перестал бы выпускаться
      const ingress = placedRoles(draft, registry).find((p) => p.server.id === ctl!.id && p.name === 'ingress')?.moduleId;
      if (ingress && !keep.has(ingress)) keep.set(ingress, 'адрес Orbit с тех пор сменился, сертификат выпускает нынешняя настройка');
    }
  }

  for (const [id, why] of keep) {
    if (!draft.modules[id]) continue;
    if (!isDeepStrictEqual(target.modules[id], draft.modules[id])) warnings.push(`Параметры модуля ${id} не откатываются: ${why}`);
    out.modules[id] = structuredClone(draft.modules[id]);
  }

  const url = draft.notifications?.deadman_url;
  if (url !== undefined) out.notifications = { ...out.notifications, deadman_url: url };
  else delete out.notifications?.deadman_url;

  // секреты: маркеры черновика вместе с rev
  const secrets: Candidate['secrets'] = [];
  for (const [id, m] of Object.entries(out.modules)) {
    const schema = registry.configSchema(id);
    if (!schema) continue;
    const mine = (draft.modules[id]?.config ?? {}) as Record<string, unknown>;
    const paths = new Map([...secretFields(schema, m.config), ...secretFields(schema, mine)].map((f) => [f.path.join('\0'), f.path]));
    for (const path of paths.values()) {
      const cur = getAt(mine, path);
      if (isMarker(cur)) {
        if (path.length === 1) m.config ??= {};
        const old = m.config && getAt(m.config, path);
        // вложенный секрет меняется вместе с соседями: прежняя цепочка сертификата к новому ключу не подойдёт
        if (path.length > 1 && isMarker(old) && old.rev !== cur.rev) setAt(m.config!, path.slice(0, -1), structuredClone(getAt(mine, path.slice(0, -1))));
        else if (m.config) setAt(m.config, path, { ...cur });
        continue;
      }
      const name = variableName(id, secretName(path));
      // Variable на месте: маркер ревизии годится, значение уже в Komodo
      // разные домены дают одно имя Variable (a.b-c.com и a-b.c.com), а старый ключ к новой цепочке не подойдёт
      if (!m.config || !isMarker(getAt(m.config, path)) || (input.variables.includes(name) && !(input.askNested && path.length > 1))) continue;
      setAt(m.config, path, undefined);
      secrets.push({ module: id, path, name });
    }
  }

  // проверка с заглушками на месте секретов, которые ещё введут
  const filled = structuredClone(out);
  for (const s of secrets) setAt(filled.modules[s.module].config!, s.path, { $secret: 'set', rev: 0 });
  errors.push(...validateTopology(filled, registry).filter((i) => i.severity === 'error'));

  const versions: VersionChange[] = [];
  const diff = (where: { module?: string; stack?: string }, image: string, revision?: Version, current?: Version) => {
    if (revision?.tag === current?.tag && revision?.digest === current?.digest) return;
    const pick = (v?: Version) => (v ? { tag: v.tag, digest: v.digest } : null);
    versions.push({ ...where, image, revision: pick(revision), current: pick(current) });
  };
  for (const module of new Set([...Object.keys(input.versions.modules), ...Object.keys(input.current.modules)])) {
    const a = input.versions.modules[module] ?? {};
    const b = input.current.modules[module] ?? {};
    for (const image of new Set([...Object.keys(a), ...Object.keys(b)])) diff({ module }, image, a[image], b[image]);
  }
  for (const stack of new Set([...Object.keys(input.versions.adopted), ...Object.keys(input.current.adopted)])) {
    const a = input.versions.adopted[stack];
    const b = input.current.adopted[stack];
    diff({ stack }, (b ?? a).image, a, b);
  }

  if (input.applied && !isDeepStrictEqual(draft, input.applied)) warnings.push('Черновик отличается от применённой топологии, эти правки будут потеряны');
  return { topology: out, errors, secrets, versions, warnings };
}
