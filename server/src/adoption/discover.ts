// Обнаружение существующей установки: скрипт read.sh на сервере, разбор, хуки discover модулей, итог по проектам.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { firewallProvider, runScript } from '../firewall/host.ts';
import { hookRunOptions, runHook, type RunOptions } from '../hooks/runner.ts';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { readLock } from '../updates/pins.ts';
import { msg, shellQuote } from '../util.ts';
import { parseInventory, type Container, type Inventory, type Site } from './inventory.ts';
import type { FoundRole } from './match.ts';

export type ModuleRole = FoundRole & { module: string };
export interface ProjectResult {
  /** null: контейнер без compose. */
  project: string | null;
  run_directory: string | null;
  /** Compose-файлы из меток: относительно run_directory, вне его полным путём. */
  files: string[];
  status: 'recognized' | 'partial' | 'unrecognized';
  reasons: string[];
  containers: string[];
  roles: ModuleRole[];
}
export interface Ingress {
  /** Кто принимает 80 и 443: контейнер (name) или служба хоста (container: null). */
  listeners: { port: number; process: string; container: string | null }[];
  /** source: 'host' или имя контейнера. */
  sites: Site[];
  upstreams: Inventory['upstreams'];
  sni_map: Inventory['sni_map'];
}
/** Статика роли, раздаваемая своим веб-сервером: не compose-проект. */
export interface StaticInstall {
  module: string;
  role: string;
  source: string;
  root: string;
  domains: string[];
}
export interface Discovery {
  inventory: Inventory;
  projects: ProjectResult[];
  ingress: Ingress;
  static_installs: StaticInstall[];
}

export const DISCOVER_TERMINAL = 'orbit-discover';

/** Скрипт с параметрами. Подставляются только значения, прошедшие шаблон: скрипт выполняется от root. */
export function readScript(registry: ModuleRegistry, salt: string): string {
  const specs = registry.list().flatMap((m) => (m.detect ? [m.detect] : []));
  const list = (values: string[], pattern: RegExp) => {
    const bad = values.find((v) => !pattern.test(v));
    if (bad !== undefined) throw new Error(`недопустимое значение параметра чтения: ${bad}`);
    return shellQuote([...new Set(values)].sort().join(' '));
  };
  if (!/^[A-Za-z0-9]{16,128}$/.test(salt)) throw new Error('соль должна быть строкой из 16–128 букв и цифр');
  const env = list(specs.flatMap((d) => d.public_env ?? []), /^[A-Z_][A-Z0-9_]*$/);
  const urls = list(specs.flatMap((d) => Object.values(d.roles).flatMap((r) => r.database_env ?? [])), /^[A-Z_][A-Z0-9_]*$/);
  const files = list(specs.flatMap((d) => Object.values(d.roles).flatMap((r) => r.static_files ?? [])), /^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9._/-]*$/);
  return `SALT='${salt}'\nPUBLIC_ENV=${env}\nDATABASE_ENV=${urls}\nSTATIC_FILES=${files}\n${readFileSync(join(import.meta.dirname, 'read.sh'), 'utf8')}`;
}

function relative(dir: string, file: string): string {
  return file.startsWith(`${dir}/`) ? file.slice(dir.length + 1) : file;
}

/** Сводит найденные роли по проектам: recognized ровно с одной ролью без причин, иначе partial или unrecognized. */
export function summarize(registry: ModuleRegistry, inventory: Inventory, roles: ModuleRole[]): Discovery {
  const groups = new Map<string, Container[]>();
  for (const c of inventory.containers) {
    const key = c.compose ? `p:${c.compose.project}` : `c:${c.name}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const projects = [...groups.values()].map((containers): ProjectResult => {
    const compose = containers[0].compose;
    const names = containers.map((c) => c.name);
    const own = roles.filter((r) => (compose ? r.project === compose.project : r.project === null && r.containers[0] === names[0])).map((r) => {
      // топология принимает только пути, которые роль бэкапит
      const b = registry.get(r.module)?.roles[r.role]?.backup;
      const known = [...(b?.files ?? []), ...(b?.compare_files ?? [])];
      return { ...r, data: { ...r.data, paths: Object.fromEntries(Object.entries(r.data.paths).filter(([k]) => known.includes(k))) } };
    });
    const reasons = [...new Set(own.flatMap((r) => r.partial))];
    if (own.length > 1) reasons.unshift(`в проекте несколько ролей: ${own.map((r) => r.role).join(', ')}`);
    let status: ProjectResult['status'] = !own.length ? 'unrecognized' : reasons.length ? 'partial' : 'recognized';
    if (!compose) {
      status = 'unrecognized';
      reasons.unshift(own.length ? `образ знаком (${own.map((r) => r.role).join(', ')}), но контейнер запущен без compose` : 'контейнер запущен без compose');
    }
    const files = [...new Set(containers.flatMap((c) => c.compose?.files ?? []))];
    return {
      project: compose?.project ?? null,
      run_directory: compose?.working_dir ?? null,
      files: compose ? files.map((f) => relative(compose.working_dir, f)) : [],
      status,
      reasons,
      containers: names,
      roles: own,
    };
  });

  const nameOf = (source: string) => inventory.containers.find((c) => c.id === source)?.name ?? source;
  const listeners: Ingress['listeners'] = inventory.listeners.map((l) => {
    const published = l.process === 'docker-proxy' ? inventory.containers.find((c) => c.status === 'running' && c.ports.some((p) => p.host_port === l.port)) : undefined;
    return { port: l.port, process: l.process, container: l.container_id ? nameOf(l.container_id) : (published?.name ?? null) };
  });
  // без userland-proxy опубликованный порт в ss не виден
  for (const c of inventory.containers.filter((x) => x.status === 'running')) {
    for (const p of c.ports) {
      if ((p.host_port === 80 || p.host_port === 443) && p.proto === 'tcp' && !listeners.some((l) => l.port === p.host_port && l.container === c.name)) {
        listeners.push({ port: p.host_port, process: 'docker', container: c.name });
      }
    }
  }
  const unique = [...new Map(listeners.map((l) => [`${l.port}/${l.process}/${l.container}`, l])).values()];

  const static_installs = registry.list().flatMap((m) =>
    Object.entries(m.detect?.roles ?? {}).flatMap(([role, spec]) => {
      if (!spec.static_files?.length) return [];
      const roots = new Map(inventory.static_files.map((f) => [`${f.source}\t${f.root}`, f]));
      return [...roots.values()]
        .filter(({ source, root }) => spec.static_files!.every((file) => inventory.static_files.some((f) => f.source === source && f.root === root && f.file === file)))
        .map(({ source, root }): StaticInstall => {
          const domains = inventory.sites.filter((s) => s.source === source && s.root === root).flatMap((s) => s.server_names);
          return { module: m.id, role, source: nameOf(source), root, domains: [...new Set(domains)].filter((d) => d !== '_') };
        });
    }),
  );

  const named = <T extends { source: string }>(xs: T[]) => xs.map((x) => ({ ...x, source: nameOf(x.source) }));
  return {
    inventory,
    projects,
    ingress: { listeners: unique, sites: named(inventory.sites), upstreams: named(inventory.upstreams), sni_map: named(inventory.sni_map) },
    static_installs,
  };
}

/** Разбор вывода скрипта и хуки модулей; исключение = проверить не удалось. */
export async function analyze(registry: ModuleRegistry, server: string, output: string, hookOptions?: RunOptions): Promise<Discovery> {
  const inventory = parseInventory(output);
  const firewall = firewallProvider(registry)?.id;
  const found = await Promise.all(
    registry.list().filter((m) => m.id !== firewall && m.hooks?.discover && m.detect).map(async (m) => {
      const out = await runHook(
        join(registry.dirOf(m.id), m.hooks!.discover!),
        { hook: 'discover', module: m.id, role: '', server, context: null, secrets: {}, discover: { inventory, detect: m.detect!, images: readLock(registry, m.id) } },
        hookRunOptions(m, hookOptions),
      );
      if (out.status === 'fail' || !out.discovered) throw new Error(`хук discover (${m.id}): ${out.message ?? 'не вернул роли'}`);
      return out.discovered.map((r) => ({ ...r, module: m.id }));
    }),
  );
  return summarize(registry, inventory, found.flat());
}

export async function collect(
  client: Pick<StackApi, 'executeTerminal'>,
  registry: ModuleRegistry,
  topology: Topology,
  server: string,
  salt: string,
  hookOptions?: RunOptions,
): Promise<{ discovery: Discovery; error?: never } | { discovery?: never; error: string }> {
  try {
    // Временный контейнер (docker run --rm, проверка копии) может исчезнуть между docker ps и docker inspect: читаем заново.
    let r: Awaited<ReturnType<typeof runScript>>;
    let attempts = 3;
    do r = await runScript(client, topology, server, readScript(registry, salt), DISCOVER_TERMINAL);
    while (r.exitCode !== 0 && r.lines.some((l) => l.includes('orbit: docker inspect')) && --attempts > 0);
    if (r.exitCode !== 0) return { error: `чтение сервера не удалось (код ${r.exitCode ?? 'не получен'}): ${r.lines.slice(-3).join(' ').slice(-300)}` };
    return { discovery: await analyze(registry, server, r.lines.join('\n'), hookOptions) };
  } catch (e) {
    return { error: `не удалось проверить: ${msg(e)}` };
  }
}
