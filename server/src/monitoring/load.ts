import type { FastifyInstance } from 'fastify';
import type { KomodoClient, KomodoServerItem, KomodoStats } from '../komodo/client.ts';
import type { ClientFactory } from '../servers.ts';
import type { Limits } from '../topology/types.ts';
import { msg } from '../util.ts';

export type LoadApi = Pick<KomodoClient, 'listServers' | 'getSystemStats' | 'getHistoricalServerStats'>;

const STALE_MS = 45_000;

// каждый период умещается в одну страницу Komodo (200 шагов)
const PERIODS = {
  hour: { granularity: '30-sec', step: 30_000, span: 3_600_000 },
  day: { granularity: '10-min', step: 600_000, span: 86_400_000 },
  fortnight: { granularity: '2-hr', step: 7_200_000, span: 14 * 86_400_000 },
} as const;
export type Period = keyof typeof PERIODS;

const percent = (used: number, total: number) => (total > 0 ? (used / total) * 100 : null);

function usage(s: KomodoStats) {
  const disks = s.disks.flatMap((d) => {
    const p = percent(d.used_gb, d.total_gb);
    return p === null ? [] : [{ mount: d.mount, percent: p }];
  });
  return {
    cpu: s.cpu_perc,
    mem: percent(s.mem_used_gb, s.mem_total_gb),
    disk: disks.length ? Math.max(...disks.map((d) => d.percent)) : null,
    disks,
  };
}

function limitsOf(t: KomodoServerItem['info']['alerting_thresholds']): Limits | null {
  return t
    ? {
        cpu: { warning: t.cpu_warning, critical: t.cpu_critical },
        mem: { warning: t.mem_warning, critical: t.mem_critical },
        disk: { warning: t.disk_warning, critical: t.disk_critical },
      }
    : null;
}

export function readLoad(client: LoadApi, now: number) {
  return client.listServers().then((list) =>
    Promise.all(
      list.map(async (server) => {
        const base = { name: server.name, limits: limitsOf(server.info.alerting_thresholds) };
        const unknown = { ...base, state: 'unknown' as const, at: null, cpu: null, mem: null, disk: null, disks: [] };
        // у сервера не в сети в кэше Komodo может лежать прошлый замер
        if (server.info.state !== 'Ok') return unknown;
        try {
          const s = await client.getSystemStats(server.id);
          // замер из будущего (часы расходятся) считается свежим
          const state = now - s.refresh_ts > STALE_MS ? ('stale' as const) : ('fresh' as const);
          return { ...base, state, at: new Date(s.refresh_ts).toISOString(), ...usage(s) };
        } catch {
          return unknown;
        }
      }),
    ),
  );
}

export async function readHistory(client: LoadApi, serverId: string, period: Period, now: number) {
  const { granularity, step, span } = PERIODS[period];
  const { stats } = await client.getHistoricalServerStats(serverId, granularity);
  const points = stats
    .filter((s) => s.ts >= now - span)
    .sort((a, b) => a.ts - b.ts)
    .map((s) => {
      const { cpu, mem, disk } = usage(s);
      return { at: new Date(s.ts).toISOString(), cpu, mem, disk };
    });
  return { step_ms: step, points };
}

export function registerLoad(app: FastifyInstance, makeClient: ClientFactory) {
  const unavailable = { error: 'komodo_unavailable', message: 'Komodo не ответил, нагрузка серверов недоступна' };

  app.get('/api/monitoring/load', async (request, reply) => {
    try {
      return { servers: await readLoad(makeClient(request.session!.jwt), Date.now()) };
    } catch (e) {
      request.log.warn({ err: msg(e) }, 'нагрузка серверов не прочитана');
      return reply.code(502).send(unavailable);
    }
  });

  app.get<{ Params: { name: string }; Querystring: { period: Period } }>(
    '/api/monitoring/load/:name',
    { schema: { querystring: { type: 'object', required: ['period'], properties: { period: { type: 'string', enum: Object.keys(PERIODS) } } } } },
    async (request, reply) => {
      const client = makeClient(request.session!.jwt);
      try {
        const server = (await client.listServers()).find((s) => s.name === request.params.name);
        if (!server) return reply.code(404).send({ error: 'not_found', message: 'Такого сервера нет' });
        return await readHistory(client, server.id, request.query.period, Date.now());
      } catch (e) {
        request.log.warn({ err: msg(e) }, 'история нагрузки не прочитана');
        return reply.code(502).send(unavailable);
      }
    },
  );
}
