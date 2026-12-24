// API мастера принятия (ADR 0008, ТЗ 15): обнаружение, секрет модуля, проверка доступа. Серверы и панель только читаются.
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ajvText, createAjv } from '../ajv.ts';
import { applyLock, loadRoleSecrets, readOrbitStacks, saveVariable } from '../apply/apply.ts';
import type { Db } from '../db/index.ts';
import { observe } from '../firewall/observe.ts';
import { hookRunOptions, runHook, type RunOptions } from '../hooks/runner.ts';
import { addRevision } from '../journal.ts';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { replaceRoleSecret } from '../monitoring/role-secrets.ts';
import { buildContext, placedRoles, variableName } from '../render/context.ts';
import type { ClientFactory } from '../servers.ts';
import topologySchema from '../topology/topology.schema.json' with { type: 'json' };
import { emptyTopology, isAdopted, storedTopology, type AdoptedProject, type Topology } from '../topology/types.ts';
import { msg } from '../util.ts';
import { collect, type Discovery, type ProjectResult, type StaticInstall } from './discover.ts';
import { domainsOf } from './match.ts';
import { recordFailure, ufwOf } from './drift.ts';
import { discoverySalt, readDiscovered, writeDiscovered, type DiscoveredServer } from './stacks.ts';

export interface Candidate extends ProjectResult {
  /** По применённой топологии: orbit = стек развернул Orbit, adopted = проект уже принят. */
  state: 'new' | 'adopted' | 'orbit';
  /** Готовая запись топологии; null: принять нельзя, причина в refusal. */
  entry: AdoptedProject | null;
  refusal: string | null;
  /** Роль -> домены сайтов ingress этого сервера, ведущих на её контейнер. */
  domains: Record<string, string[]>;
}
type ServerResult = { server: string; error: string } | {
  server: string;
  error?: undefined;
  docker: Discovery['inventory']['docker'];
  projects: Candidate[];
  static_installs: (StaticInstall & { state: 'new' | 'adopted'; refusal: string | null })[];
  ingress: Discovery['ingress'];
  published: DiscoveredServer['published'];
  firewall: Awaited<ReturnType<typeof observe>>;
};

const server = topologySchema.properties.servers.items.properties;
const ajv = createAjv();
// записи проверяются той же схемой, что и черновик: мастер сразу говорит, что принять нельзя
const validEntry = ajv.compile({ ...server.adopted.items, definitions: topologySchema.definitions });
const validStatic = ajv.compile({ ...server.adopted_static.items, definitions: topologySchema.definitions });
function refusalOf(check: typeof validEntry, value: Record<string, unknown>): string | null {
  if (check(value)) return null;
  const e = check.errors![0];
  const at = e.instancePath.split('/').slice(1);
  const bad = at.reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], value);
  return `Orbit не может записать в топологию ${at.join('.') || 'проект'}${typeof bad === 'string' ? ` («${bad}»)` : ''}: ${e.keyword === 'pattern' ? 'пробелы, кириллица и другие особые символы в путях и именах не поддерживаются, compose-файлы должны лежать в каталоге проекта' : ajvText(e)}`;
}

function entryOf(p: ProjectResult): AdoptedProject {
  return {
    project: p.project!, run_directory: p.run_directory!, files: p.files, level: 'observe',
    roles: Object.fromEntries(p.roles.map((r) => [r.role, {
      containers: r.containers,
      ...(r.data.database ? { database: r.data.database } : {}),
      ...(Object.keys(r.data.paths).length ? { paths: r.data.paths } : {}),
    }])),
  };
}

/** Роли, стеки которых развернул Orbit, включая прерванное первое применение: в applied их ещё нет. */
const orbitRoles = (db: Db, registry: ModuleRegistry) => {
  const stacks = new Set(readOrbitStacks(db));
  const t = storedTopology(db, 'applied');
  return [...(t ? placedRoles(t, registry) : []), ...placedRoles(storedTopology(db, 'topology') ?? emptyTopology(), registry).filter((p) => stacks.has(`${p.server.id}-${p.name}`))].filter((p) => !isAdopted(p.server, p.name));
};

function candidates(db: Db, registry: ModuleRegistry, id: string, d: Discovery): Candidate[] {
  const t = storedTopology(db, 'applied');
  const own = orbitRoles(db, registry).filter((p) => p.server.id === id).flatMap((p) => p.role.stack ?? []);
  return d.projects.map((p) => {
    const adopted = !!t?.servers.find((s) => s.id === id)?.adopted?.some((a) => a.project === p.project);
    const orbit = own.some((s) => s.project_name === p.project && s.run_directory === p.run_directory);
    const twice = p.roles.find((r, i) => p.roles.findIndex((x) => x.role === r.role) !== i);
    const base = { ...p, state: orbit ? 'orbit' as const : adopted ? 'adopted' as const : 'new' as const, domains: Object.fromEntries(p.roles.map((r) => [r.role, domainsOf(d.inventory, r.containers[0])])) };
    if (p.status === 'unrecognized' || orbit) return { ...base, entry: null, refusal: null };
    if (twice) return { ...base, entry: null, refusal: `в проекте несколько контейнеров роли ${twice.role}` };
    const entry = entryOf(p);
    const refusal = refusalOf(validEntry, entry as unknown as Record<string, unknown>);
    return { ...base, entry: refusal ? null : entry, refusal };
  });
}

function printOf(d: Discovery, p: ProjectResult): NonNullable<DiscoveredServer['projects'][number]['print']> {
  const at = d.inventory.dirs[p.run_directory!];
  const version = new Map(p.roles.map((r) => [r.containers[0], r.version]));
  return {
    containers: Object.fromEntries(d.inventory.containers.filter((c) => c.compose?.project === p.project).map((c) => [c.name, { service: c.compose!.service, image: c.image, id: c.image_id, version: version.get(c.name) ?? null }])),
    files: Object.fromEntries(p.files.map((f) => [f, at?.files[f.startsWith('/') ? f : `${p.run_directory}/${f}`] ?? null])),
    env: at?.dotenv ?? {},
  };
}

/** Пока читали серверы, их менял сам Orbit: прочитанное не сохраняется. */
export class InterferedError extends Error {
  constructor() { super('Идёт или только что прошла процедура Orbit: повторите чтение серверов после неё.'); }
}
const CHANGES = "'apply', 'module.update', 'adopted.env', 'update.deploy', 'backup.restore', 'restore.health'";
const changedSince = (db: Db, at: string) => applyLock.running || !!db.prepare(`SELECT 1 FROM procedures WHERE kind IN (${CHANGES}) AND (status = 'running' OR finished_at >= ?)`).get(at);

export interface DiscoverDeps { db: Db; registry: ModuleRegistry; client: Pick<StackApi, 'executeTerminal' | 'getVariable' | 'listServers'>; hook?: RunOptions }

/** Обнаружение (только чтение): итог для мастера, а запись для плана, сверки и экранов сохраняется. Неудача прежнюю запись не затирает. */
export async function discoverServers(d0: DiscoverDeps, ids: string[]): Promise<ServerResult[]> {
  const { db, registry, client, hook } = d0;
  const at = new Date().toISOString(); // начало чтения: сделанное позже в прочитанное могло не попасть
  if (changedSince(db, at)) throw new InterferedError();
  const topology = storedTopology(db, 'topology') ?? emptyTopology();
  const applied = storedTopology(db, 'applied');
  const prints = new Map<string, NonNullable<DiscoveredServer['projects'][number]['print']>>();
  const state = new Map((await client.listServers()).map((s) => [s.name, s.info?.state]));
  const result = await Promise.all(ids.map(async (id): Promise<ServerResult> => {
    if (state.get(id) !== 'Ok') return { server: id, error: 'сервер не подключён или недоступен' };
    const [found, firewall] = await Promise.all([collect(client, registry, topology, id, discoverySalt(db), hook), observe({ client, registry, topology, hookOptions: hook }, id)]);
    if (!found.discovery) return { server: id, error: found.error };
    const d = found.discovery;
    for (const p of d.projects) if (p.project) prints.set(`${id}/${p.project}`, printOf(d, p));
    const published = d.inventory.containers.filter((c) => c.status === 'running')
      .flatMap((c) => c.ports.filter((p) => !/^(127\.|::1$)/.test(p.host_ip)).map((p) => ({ container: c.name, port: p.host_port, proto: p.proto })))
      .filter((p, i, all) => all.findIndex((x) => x.container === p.container && x.port === p.port && x.proto === p.proto) === i); // IPv4 и IPv6
    const taken = applied?.servers.find((s) => s.id === id)?.adopted_static ?? [];
    return {
      server: id, docker: d.inventory.docker, projects: candidates(db, registry, id, d), ingress: d.ingress, published, firewall,
      static_installs: d.static_installs.map((x) => ({ ...x, state: taken.some((a) => a.role === x.role && a.root === x.root) ? 'adopted' as const : 'new' as const, refusal: refusalOf(validStatic, { role: x.role, root: x.root }) })),
    };
  }));
  if (changedSince(db, at)) throw new InterferedError();
  const before = readDiscovered(db);
  writeDiscovered(db, Object.fromEntries(result.flatMap((r) => (r.error !== undefined ? [] : [[r.server, {
    at, published: r.published,
    projects: r.projects.map((p) => ({
      name: p.project ?? p.containers[0], status: p.status, orbit: p.state === 'orbit', notes: [...new Set([...p.reasons, ...p.roles.flatMap((x) => x.differences)])],
      roles: p.roles.map(({ role, version, built, floating }) => ({ role, version, built, floating })), entry: p.entry, refusal: p.refusal, print: prints.get(`${r.server}/${p.project}`),
    })),
    ufw: r.firewall.state ? ufwOf(r.firewall.state, applied, r.server) : (before[r.server]?.ufw ?? null),
  } satisfies DiscoveredServer]]))));
  for (const r of result) recordFailure(db, r.server, r.error ?? (r.firewall.state ? null : `правила UFW не прочитаны: ${r.firewall.error ?? 'нет данных'}`));
  return result;
}

export function registerAdoption(app: FastifyInstance, db: Db, registry: ModuleRegistry, makeClient: ClientFactory, opts: { hook?: RunOptions; secretsDir?: string } = {}) {
  const draft = (): Topology => storedTopology(db, 'topology') ?? emptyTopology();
  const applied = (): Topology | null => storedTopology(db, 'applied');

  app.get('/api/adoption', async (request) => {
    const names = new Set((await makeClient(request.session!.jwt).listVariables()).map((v) => v.name));
    return {
      applied: applied(),
      secrets: registry.list().flatMap((m) => (m.detect?.secret ? [{ module: m.id, title: m.detect.secret.title, description: m.detect.secret.description, set: names.has(variableName(m.id, m.detect.secret.name)) }] : [])),
      servers: readDiscovered(db),
    };
  });

  app.put<{ Body: { module: string; value: string } }>('/api/adoption/secret', {
    schema: { body: { type: 'object', required: ['module', 'value'], additionalProperties: false, properties: { module: { type: 'string' }, value: { type: 'string', minLength: 1, maxLength: 8192 } } } },
  }, async (request, reply) => {
    const { module, value } = request.body;
    const spec = registry.get(module)?.detect?.secret;
    if (!spec) return reply.code(404).send({ error: 'not_found', message: 'У модуля нет секрета для принятия.' });
    // Komodo отвечает 400 на управляющие символы в значении Variable
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(value)) return reply.code(400).send({ error: 'secret_invalid', message: 'В значении есть перевод строки или другой управляющий символ.' });
    const t = applied();
    if (orbitRoles(db, registry).some((p) => p.moduleId === module && p.name === spec.role)) {
      return reply.code(409).send({ error: 'orbit_managed', message: `Роль ${spec.role} развернул Orbit: этот секрет он выпустил сам, заменять его здесь нельзя.` });
    }
    // применение читает и записывает те же секреты: замена посреди него могла бы потеряться
    if (applyLock.running) return reply.code(409).send({ error: 'apply_running', message: 'Идёт применение плана. Дождитесь его окончания и сохраните секрет ещё раз.' });
    try {
      await saveVariable(makeClient(request.session!.jwt), variableName(module, spec.name), value);
    } catch {
      // текст ошибки Komodo не пересказываем: в нём может оказаться значение
      return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не принял секрет. Повторите сохранение.' });
    }
    addRevision(db, request.session!.username, `Принятие: сохранён секрет «${spec.title}» модуля ${module}`);
    try {
      if (t && opts.secretsDir) await replaceRoleSecret({ db, registry, topology: t, secretsDir: opts.secretsDir }, module, spec.name, value);
    } catch (e) {
      return reply.code(500).send({ error: 'secret_file', message: `Секрет сохранён в Komodo, но файл для фоновых проверок не обновлён (${(e as NodeJS.ErrnoException).code ?? 'неизвестная ошибка'}). Сохраните секрет ещё раз.` });
    }
    return { ok: true };
  });

  app.post<{ Body: { servers: string[] } }>('/api/adoption/discover', {
    schema: { body: { type: 'object', required: ['servers'], additionalProperties: false, properties: { servers: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } } } } },
  }, async (request, reply) => {
    const client = makeClient(request.session!.jwt);
    try {
      return { servers: await discoverServers({ db, registry, client, hook: opts.hook }, request.body.servers) };
    } catch (e) {
      if (e instanceof InterferedError) return reply.code(409).send({ error: 'busy', message: e.message });
      throw e;
    }
  });

  /** Хуки adopt принятых ролей сохранённого черновика: права токена и данные панели до построения плана. */
  app.post('/api/adoption/check', async (request) => {
    const topology = draft();
    const client = makeClient(request.session!.jwt);
    const roles = placedRoles(topology, registry).filter((p) => p.moduleId && registry.get(p.moduleId)!.hooks?.adopt && p.server.adopted?.some((a) => Object.hasOwn(a.roles, p.name)));
    const checks = await Promise.all(roles.map(async (p) => {
      const m = registry.get(p.moduleId!)!;
      try {
        const out = await runHook(join(registry.dirOf(m.id), m.hooks!.adopt!), {
          hook: 'adopt', module: m.id, role: p.name, server: p.server.id, context: buildContext(topology, registry, p.server.id, p.name),
          secrets: await loadRoleSecrets(client, registry, m.id, p.name, undefined, opts.secretsDir ? { db, secretsDir: opts.secretsDir } : undefined),
        }, hookRunOptions(m, opts.hook));
        return { server: p.server.id, role: p.name, status: out.status, message: out.message ?? '' };
      } catch (e) {
        return { server: p.server.id, role: p.name, status: 'fail' as const, message: `проверить не удалось: ${msg(e)}` };
      }
    }));
    return { checks };
  });
}
