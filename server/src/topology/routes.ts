import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { KomodoError } from '../komodo/client.ts';
import type { ClientFactory } from '../servers.ts';
import { getSetting } from '../setup/index.ts';
import { controllerOptions, ensureControllerDraft } from './controller.ts';
import { emptyTopology, type Topology } from './types.ts';
import { collectSecretWrites, sealSecrets } from './secrets.ts';
import { validateTopology } from './validate.ts';

const DRAFT_ID = 'topology';

export function registerTopology(app: FastifyInstance, config: Config, db: Db, registry: ModuleRegistry, makeClient: ClientFactory) {
  const adminAllow = (): string[] => {
    const saved = getSetting(db, 'admin.allow');
    return saved ? (JSON.parse(saved) as string[]) : config.adminAllow;
  };

  app.get('/api/draft', async () => {
    // ТЗ 4.1: ingress, поставленный установщиком, Orbit берёт под управление черновиком с теми же значениями
    ensureControllerDraft(db, controllerOptions(config, adminAllow()));
    const row = db.prepare('SELECT body FROM drafts WHERE id = ?').get(DRAFT_ID) as { body: string } | undefined;
    const topology = row ? (JSON.parse(row.body) as Topology) : emptyTopology(adminAllow());
    return { topology, issues: validateTopology(topology, registry) };
  });

  // ошибки отклоняются при сохранении (ТЗ 6); ревизия появится при применении
  // shortcut: последний пишущий побеждает (один администратор, ТЗ 17); ETag по ревизии, когда появятся роли пользователей
  app.put('/api/draft', async (request, reply) => {
    const prevRow = db.prepare('SELECT body FROM drafts WHERE id = ?').get(DRAFT_ID) as { body: string } | undefined;
    // writeOnly-поля модулей: значения не попадают в БД, уходят в секретные Variables Komodo (ADR 0004)
    const { merged, writes, errors } = collectSecretWrites(request.body as Topology, prevRow ? (JSON.parse(prevRow.body) as Topology) : null, registry);
    if (errors.length) return reply.code(400).send({ error: 'secret_invalid', message: errors.join(' ') });
    const issues = validateTopology(merged, registry);
    if (issues.some((i) => i.severity === 'error')) return reply.code(422).send({ issues });
    if (writes.length) {
      const client = makeClient(request.session!.jwt);
      try {
        for (const w of writes) {
          try {
            await client.createVariable({ name: w.variable, value: w.value, is_secret: true });
          } catch (e) {
            if (!(e instanceof KomodoError && e.status === 409)) throw e;
            await client.updateVariableValue({ name: w.variable, value: w.value });
          }
        }
      } catch (e) {
        // текст ошибки Komodo не пересказываем: в нём может оказаться значение
        app.log.warn({ status: e instanceof KomodoError ? e.status : undefined }, 'секрет не записан в Komodo');
        return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не принял секрет, черновик не сохранён. Повторите сохранение.' });
      }
    }
    const topology = sealSecrets(merged, writes);
    db.prepare(
      'INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, author = excluded.author, updated_at = excluded.updated_at',
    ).run(DRAFT_ID, JSON.stringify(topology), request.session!.username, new Date().toISOString());
    return { topology, issues };
  });

  app.post('/api/draft/validate', async (request) => ({ issues: validateTopology(request.body as Topology, registry) }));

  app.get('/api/modules', async () =>
    registry.list().map((m) => ({
      id: m.id,
      version: m.version,
      roles: Object.entries(m.roles).map(([name, r]) => ({
        name,
        description: r.description,
        optional: r.optional ?? false,
        expose: r.expose,
        ports: r.ports,
        config_schema: registry.roleConfigSchema(m.id, name) ?? null,
      })),
      config_schema: registry.configSchema(m.id) ?? null,
    })),
  );
}
