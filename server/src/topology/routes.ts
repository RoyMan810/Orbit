import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { KomodoError } from '../komodo/client.ts';
import type { ClientFactory } from '../servers.ts';
import { getSetting } from '../setup/index.ts';
import { controllerOptions, ensureControllerDraft } from './controller.ts';
import { emptyTopology, parseStoredTopology, storedTopology, type Topology } from './types.ts';
import { effectiveVersions, type RevisionVersions } from '../updates/pins.ts';
import { buildCandidate } from './candidate.ts';
import { saveVariable } from '../apply/apply.ts';
import { collectSecretWrites, sealSecrets, type SecretWrite } from './secrets.ts';
import { validateTopology } from './validate.ts';

const DRAFT_ID = 'topology' as const;

export function registerTopology(app: FastifyInstance, config: Config, db: Db, registry: ModuleRegistry, makeClient: ClientFactory) {
  const adminAllow = (): string[] => {
    const saved = getSetting(db, 'admin.allow');
    return saved ? (JSON.parse(saved) as string[]) : config.adminAllow;
  };

  app.get('/api/draft', async () => {
    // ТЗ 4.1: ingress, поставленный установщиком, Orbit берёт под управление черновиком с теми же значениями
    ensureControllerDraft(db, controllerOptions(config, adminAllow()));
    const topology = storedTopology(db, DRAFT_ID) ?? emptyTopology(adminAllow());
    return { topology, issues: validateTopology(topology, registry) };
  });

  // ошибки отклоняются при сохранении (ТЗ 6); ревизия появится при применении
  // shortcut: последний пишущий побеждает (один администратор, ТЗ 17); ETag по ревизии, когда появятся роли пользователей
  app.put('/api/draft', async (request, reply) => {
    // writeOnly-поля модулей: значения не попадают в БД, уходят в секретные Variables Komodo (ADR 0004)
    const prev = storedTopology(db, DRAFT_ID);
    const { merged, writes, errors } = collectSecretWrites(request.body as Topology, prev, registry);
    if (errors.length) return reply.code(400).send({ error: 'secret_invalid', message: errors.join(' ') });
    const issues = validateTopology(merged, registry);
    if (issues.some((i) => i.severity === 'error')) return reply.code(422).send({ issues });
    const done: SecretWrite[] = [];
    const failed: SecretWrite[] = [];
    if (writes.length) {
      const client = makeClient(request.session!.jwt);
      for (const w of writes) {
        try {
          await saveVariable(client, w.variable, w.value);
          done.push(w);
        } catch (e) {
          // текст ошибки Komodo не пересказываем: в нём может оказаться значение
          app.log.warn({ status: e instanceof KomodoError ? e.status : undefined }, 'секрет не записан в Komodo');
          failed.push(w);
        }
      }
    }
    // ничего не записалось: сохранять нечего; записалась часть: черновик с новым rev у записанных, чтобы план перезапустил роли
    if (writes.length && !done.length) return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не принял секрет, черновик не сохранён. Повторите сохранение.' });
    const topology = sealSecrets(merged, done, failed, prev);
    db.prepare(
      'INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, author = excluded.author, updated_at = excluded.updated_at',
    ).run(DRAFT_ID, JSON.stringify(topology), request.session!.username, new Date().toISOString());
    if (failed.length) {
      const fields = failed.map((w) => `${w.path.join('.')} (модуль ${w.moduleId})`).join(', ');
      return reply.code(502).send({ error: 'komodo_partial', message: `Черновик сохранён, но Komodo не принял секреты: ${fields}. Введите их снова и сохраните.`, failed: failed.map((w) => ({ module: w.moduleId, path: w.path })), topology });
    }
    return { topology, issues };
  });

  app.post('/api/draft/validate', async (request) => ({ issues: validateTopology(request.body as Topology, registry) }));

  // откат: только расчёт, черновик меняет PUT /api/draft
  app.post<{ Params: { id: string } }>('/api/revisions/:id/candidate', async (request, reply) => {
    const row = db.prepare('SELECT topology, versions FROM revisions WHERE id = ?').get(Number(request.params.id)) as { topology: string | null; versions: string | null } | undefined;
    if (!row) return reply.code(404).send({ error: 'not_found', message: 'Такой ревизии нет' });
    if (!row.topology || !row.versions) return reply.code(409).send({ error: 'no_snapshot', message: 'У ревизии нет снимка топологии: откатиться к ней нельзя' });
    let variables: string[];
    try {
      variables = (await makeClient(request.session!.jwt).listVariables()).map((v) => v.name);
    } catch (e) {
      app.log.warn({ status: e instanceof KomodoError ? e.status : undefined }, 'список Variables не получен');
      return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не ответил, кандидат не построен' });
    }
    return buildCandidate({
      target: parseStoredTopology(row.topology),
      versions: JSON.parse(row.versions) as RevisionVersions,
      current: effectiveVersions(db, registry),
      draft: storedTopology(db, DRAFT_ID) ?? emptyTopology(adminAllow()),
      applied: storedTopology(db, 'applied'),
      registry,
      variables,
    });
  });

  app.get('/api/modules', async () =>
    registry.list().map((m) => ({
      id: m.id,
      version: m.version,
      roles: Object.entries(m.roles).map(([name, r]) => ({
        name,
        description: r.description,
        optional: r.optional ?? false,
        placement: r.placement,
        expose: r.expose,
        ports: r.ports,
        config_schema: registry.roleConfigSchema(m.id, name) ?? null,
      })),
      config_schema: registry.configSchema(m.id) ?? null,
    })),
  );
}
