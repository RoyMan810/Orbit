import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { getSetting } from '../setup/index.ts';
import { controllerOptions, ensureControllerDraft } from './controller.ts';
import { emptyTopology, type Topology } from './types.ts';
import { validateTopology } from './validate.ts';

const DRAFT_ID = 'topology';

export function registerTopology(app: FastifyInstance, config: Config, db: Db, registry: ModuleRegistry) {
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
    const topology = request.body as Topology;
    const issues = validateTopology(topology, registry);
    if (issues.some((i) => i.severity === 'error')) return reply.code(422).send({ issues });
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
