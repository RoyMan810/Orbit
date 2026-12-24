// Проверка расхождений принятых установок: раз в сутки от служебного пользователя и по кнопке (ТЗ 15). Серверы только читаются, инцидентов нет.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { applyLock } from '../apply/apply.ts';
import { appliedTopology } from '../backup/run.ts';
import type { Db } from '../db/index.ts';
import type { RunOptions } from '../hooks/runner.ts';
import { addRevision } from '../journal.ts';
import type { StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { changedSnapshot } from '../updates/pins.ts';
import type { ClientFactory } from '../servers.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { anyUpdating } from '../updates/module-update.ts';
import { msg } from '../util.ts';
import { acceptDrift, driftOf, fillBaseline, recordFailure } from './drift.ts';
import { discoverServers, InterferedError, type DiscoverDeps } from './routes.ts';
import { adoptedStacks } from './stacks.ts';

const DAY_MS = 86_400_000;
const LAST = 'adoption.last_check';
/** Посреди процедуры Orbit сервер отличается от записи по её вине. */
const busy = () => applyLock.running || anyUpdating();
const adoptedServers = (db: Db) => [...new Set(adoptedStacks(appliedTopology(db)).map((a) => a.server))];

async function check(db: Db, deps: () => DiscoverDeps | Promise<DiscoverDeps>): Promise<void> {
  try {
    await discoverServers(await deps(), adoptedServers(db));
    fillBaseline(db, appliedTopology(db));
  } catch (e) {
    if (e instanceof InterferedError) throw e; // не сбой: проверка повторится
    // «не удалось проверить» видно на экране: молчание выглядело бы как «расхождений нет»
    for (const s of adoptedServers(db)) recordFailure(db, s, msg(e));
    setSetting(db, LAST, new Date().toISOString());
    throw e;
  }
  setSetting(db, LAST, new Date().toISOString());
}

export function startDriftChecker(o: { db: Db; registry: ModuleRegistry; log: Pick<FastifyBaseLogger, 'warn'>; client: () => Promise<StackApi>; hook?: RunOptions; tickMs?: number; firstMs?: number }): { stop(): void } {
  let running = false;
  const tick = async () => {
    const last = Date.parse(getSetting(o.db, LAST) ?? '');
    if (running || busy() || (Number.isFinite(last) && Date.now() - last < DAY_MS) || !adoptedServers(o.db).length) return;
    running = true;
    try {
      await check(o.db, async () => ({ db: o.db, registry: o.registry, hook: o.hook, client: await o.client() }));
    } catch (e) {
      o.log.warn({ err: msg(e) }, 'расхождения: суточная проверка не удалась');
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), o.tickMs ?? 10 * 60_000);
  timer.unref();
  const first = setTimeout(() => void tick(), o.firstMs ?? 90_000);
  first.unref();
  return { stop: () => { clearInterval(timer); clearTimeout(first); } };
}

export function registerDrift(app: FastifyInstance, db: Db, registry: ModuleRegistry, makeClient: ClientFactory, hook?: RunOptions) {
  const state = () => ({ servers: driftOf(db, registry, appliedTopology(db)) });
  app.get('/api/adoption/drift', async () => state());

  app.post('/api/adoption/drift/check', async (request, reply) => {
    if (busy()) return reply.code(409).send({ error: 'busy', message: 'Идёт процедура Orbit: проверьте расхождения после неё.' });
    try {
      await check(db, () => ({ db, registry, hook, client: makeClient(request.session!.jwt) }));
    } catch (e) {
      if (e instanceof InterferedError) return reply.code(409).send({ error: 'busy', message: e.message });
      throw e;
    }
    return state();
  });

  app.post<{ Body: { server: string; project: string | null; id: string; at: string } }>('/api/adoption/drift/accept', {
    schema: { body: { type: 'object', required: ['server', 'project', 'id', 'at'], additionalProperties: false, properties: { server: { type: 'string' }, project: { type: ['string', 'null'] }, id: { type: 'string' }, at: { type: 'string' } } } },
  }, async (request, reply) => {
    const { server, project, id, at } = request.body;
    const text = driftOf(db, registry, appliedTopology(db)).find((s) => s.server === server)?.items.find((i) => i.id === id && i.project === project)?.text;
    const refusal = busy() ? 'Идёт процедура Orbit: повторите после неё.' : acceptDrift(db, registry, appliedTopology(db), server, project, id, at);
    if (refusal) return reply.code(409).send({ error: 'drift_stale', message: refusal });
    addRevision(db, request.session!.username, `Принято расхождение на сервере ${server}${project ? `, проект ${project}` : ''}: ${text}`, {}, id === 'pin' ? changedSnapshot(db, registry) : undefined);
    return state();
  });
}
