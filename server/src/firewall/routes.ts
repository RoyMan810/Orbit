// API файрвола на странице сервера (контракт: console/src/lib.ts, FirewallServer).
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/index.ts';
import { adoptedStacks, keptRuleTags, readAdoptedStacks } from '../adoption/stacks.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { PlanError } from '../plan/plan.ts';
import type { ClientFactory } from '../servers.ts';
import { emptyTopology, storedTopology, type Topology } from '../topology/types.ts';
import type { RunOptions } from '../hooks/runner.ts';
import { readChecks, runCheck } from './check.ts';
import { diffRules, ORBIT_PREFIX, v6Off, v6OffWarning } from './desired.ts';
import { collectFirewall, observe } from './observe.ts';

export function registerFirewall(app: FastifyInstance, db: Db, registry: ModuleRegistry, makeClient: ClientFactory, opts: { hook?: RunOptions; secretsDir?: string } = {}) {
  /** Топология сохранённого черновика: экран отражает manage, который администратор уже сохранил. */
  const draft = (): Topology => {
    return storedTopology(db, 'topology') ?? emptyTopology();
  };

  /** only: один сервер, в том числе подключённый, но ещё не добавленный в черновик. */
  async function respond(jwt: string, check: boolean, only?: string) {
    const topology = draft();
    const client = makeClient(jwt);
    const deps = { client, registry, topology, hookOptions: opts.hook, fresh: opts.secretsDir ? { db, secretsDir: opts.secretsDir } : undefined };
    const managed = (id: string) => !!topology.firewall.per_server?.[id]?.manage;
    const wanted: Pick<Topology['servers'][number], 'id' | 'address'>[] = only === undefined ? topology.servers : [topology.servers.find((s) => s.id === only) ?? { id: only }];
    // все серверы читаются одновременно: вторая очередь удваивала бы время экрана
    const [infos, rest] = await Promise.all([collectFirewall(deps, only === undefined ? undefined : [only]), Promise.all(wanted.filter((s) => !managed(s.id)).map(async (s) => [s.id, await observe(deps, s.id)] as const)).then((x) => new Map(x))]);
    if (check) await runCheck({ db, client, registry, topology }, infos);
    const checks = readChecks(db);
    const servers = await Promise.all(
      wanted.map(async (s) => {
        const f = infos[s.id];
        const { state, error } = f ? { state: f.state, error: f.error } : rest.get(s.id)!;
        const base = { id: s.id, address: s.address ?? null, manage: !!f, observed: state, observed_error: error, foreign: (state?.rules ?? []).filter((r) => !r.comment?.startsWith(ORBIT_PREFIX)), check: checks[s.id] ?? null };
        if (!f) return { ...base, desired: [], warnings: [], diff: null, drift: [] };
        const desired = f.desired.filter((r) => !state || !v6Off(state, r.from)); // как в плане: пропущенное правило не показывается как «будет добавлено»
        // хук роли не ok: желаемое неполно, различия показали бы удаление нужных правил
        return { ...base, desired, warnings: [...f.warnings, ...(state?.ipv6 === false ? [v6OffWarning(s.id)] : []), ...(f.skip ? [`шаг файрвола пропущен: ${f.skip}`] : [])], diff: state && !f.skip ? diffRules(desired, state.rules, keptRuleTags(topology, registry, s.id, [...readAdoptedStacks(db), ...adoptedStacks(storedTopology(db, 'applied'))])) : null, drift: f.drift };
      }),
    );
    return { servers };
  }

  const answer = async (jwt: string, check: boolean, only: string | undefined, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    try {
      return await respond(jwt, check, only);
    } catch (e) {
      if (e instanceof PlanError) return reply.code(422).send({ error: 'firewall_failed', message: e.message });
      throw e;
    }
  };
  const schema = { type: 'object', properties: { server: { type: 'string', minLength: 1, maxLength: 63 } } };
  app.get<{ Querystring: { server?: string } }>('/api/firewall', { schema: { querystring: schema } }, (request, reply) => answer(request.session!.jwt, false, request.query.server, reply));
  app.post<{ Body: { server?: string } }>('/api/firewall/check', { schema: { body: schema } }, (request, reply) => answer(request.session!.jwt, true, request.body.server, reply));
}
