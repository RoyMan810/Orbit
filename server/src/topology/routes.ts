import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { KomodoError } from '../komodo/client.ts';
import { runScript } from '../firewall/host.ts';
import { mapState, type ClientFactory } from '../servers.ts';
import { msg } from '../util.ts';
import { ADDRESS_SCRIPT, parseRouteAddress } from './address.ts';
import { checkDomain, type Resolve } from './domain.ts';
import topologySchema from './topology.schema.json' with { type: 'json' };
import { controllerOptions, ensureControllerDraft, installedDomains } from './controller.ts';
import { draftUpdatedAt, emptyTopology, parseStoredTopology, storedTopology, writeDraft, type Topology } from './types.ts';
import { effectiveVersions, type RevisionVersions } from '../updates/pins.ts';
import { buildCandidate } from './candidate.ts';
import { applyLock, saveVariable } from '../apply/apply.ts';
import { addRevision } from '../journal.ts';
import { collectSecretWrites, sealSecrets, type SecretWrite } from './secrets.ts';
import { validateTopology } from './validate.ts';

const DRAFT_ID = 'topology' as const;

export function registerTopology(app: FastifyInstance, config: Config, db: Db, registry: ModuleRegistry, makeClient: ClientFactory, resolveDomain: Resolve) {
  const check = (t: Topology) => validateTopology(t, registry, installedDomains(config));
  // base: updated_at прочитанного черновика (пусто: его ещё не было). Без base пишущий осознанно заменяет черновик целиком (импорт, откат)
  const changedSince = (base: string | undefined) => base !== undefined && base !== (draftUpdatedAt(db) ?? '');
  const CHANGED = { error: 'draft_changed', message: 'Черновик изменили в другой вкладке. Перечитайте его и повторите.' };

  app.get('/api/draft', async () => {
    // ingress, поставленный установщиком, Orbit берёт под управление черновиком с теми же значениями
    ensureControllerDraft(db, controllerOptions(config));
    const topology = storedTopology(db, DRAFT_ID) ?? emptyTopology();
    // applied отсюда, а не из /api/adoption: Обзор показывает применённое и тогда, когда Komodo не отвечает
    return { topology, issues: check(topology), applied: storedTopology(db, 'applied') ?? null, updated_at: draftUpdatedAt(db) };
  });

  // ошибки отклоняются при сохранении; ревизия появится при применении
  app.put<{ Querystring: { base?: string } }>('/api/draft', async (request, reply) => {
    if (changedSince(request.query.base)) return reply.code(409).send(CHANGED);
    // writeOnly-поля модулей: значения не попадают в БД, уходят в секретные Variables Komodo
    const prev = storedTopology(db, DRAFT_ID);
    const { merged, writes, errors } = collectSecretWrites(request.body as Topology, prev, registry);
    if (errors.length) return reply.code(400).send({ error: 'secret_invalid', message: errors.join(' ') });
    const issues = check(merged);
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
    // пока Komodo записывал секреты, черновик могла сменить другая вкладка
    if (changedSince(request.query.base)) return reply.code(409).send(CHANGED);
    const topology = sealSecrets(merged, done, failed, prev);
    writeDraft(db, DRAFT_ID, topology, request.session!.username);
    if (failed.length) {
      const fields = failed.map((w) => `${w.path.join('.')} (модуль ${w.moduleId})`).join(', ');
      return reply.code(502).send({ error: 'komodo_partial', message: `Черновик сохранён, но Komodo не принял секреты: ${fields}. Введите их снова и сохраните.`, failed: failed.map((w) => ({ module: w.moduleId, path: w.path })), topology, issues: check(topology), updated_at: draftUpdatedAt(db) });
    }
    return { topology, issues, updated_at: draftUpdatedAt(db) };
  });

  // черновик снова как применённый; значения секретов, уже записанные в Komodo, назад не возвращаются
  app.post<{ Querystring: { base?: string } }>('/api/draft/discard', async (request, reply) => {
    if (applyLock.running) return reply.code(409).send({ error: 'apply_running', message: 'Идёт применение: отменить изменения можно после него.' });
    const applied = storedTopology(db, 'applied');
    if (!applied) return reply.code(409).send({ error: 'nothing_applied', message: 'Ещё ничего не применялось: возвращаться не к чему.' });
    if (changedSince(request.query.base)) return reply.code(409).send(CHANGED);
    writeDraft(db, DRAFT_ID, applied, request.session!.username);
    addRevision(db, request.session!.username, 'Неприменённые изменения отменены');
    return { topology: applied, issues: check(applied), updated_at: draftUpdatedAt(db) };
  });

  app.post('/api/draft/validate', async (request) => ({ issues: check(request.body as Topology) }));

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
      draft: storedTopology(db, DRAFT_ID) ?? emptyTopology(),
      applied: storedTopology(db, 'applied'),
      registry,
      variables,
    });
  });

  app.get<{ Params: { name: string } }>('/api/servers/:name/address', async (request, reply) => {
    const { name } = request.params;
    const client = makeClient(request.session!.jwt);
    let server;
    try {
      server = (await client.listServers()).find((s) => s.name === name);
    } catch (e) {
      request.log.warn({ err: msg(e) }, 'ListServers не удался');
      return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не ответил, адрес не прочитан' });
    }
    if (!server) return reply.code(404).send({ error: 'not_found', message: 'Такого сервера нет' });
    const none = (reason: string) => ({ address: null, public: false, reason });
    if (mapState(server.info?.state) !== 'online') return none('Сервер не в сети. Введите адрес вручную или повторите, когда он подключится.');
    // на контроллере скрипт должен идти в пространствах имён хоста: runScript узнаёт его по роли в топологии
    ensureControllerDraft(db, controllerOptions(config));
    const topologies = [storedTopology(db, 'applied'), storedTopology(db, DRAFT_ID)];
    const topology = topologies.find((t) => t?.servers.some((s) => s.id === name && s.roles.includes('controller'))) ?? emptyTopology();
    try {
      const r = await runScript(client, topology, name, ADDRESS_SCRIPT, 'orbit-address', 20_000);
      const found = r.exitCode === 0 ? parseRouteAddress(r.lines.join('\n')) : null;
      if (found) return found;
    } catch (e) {
      request.log.warn({ err: msg(e) }, 'адрес сервера не прочитан');
    }
    return none('Не удалось прочитать адрес на сервере. Введите его вручную.');
  });

  // предупреждение, не запрет: домен может стоять за CDN
  const { hostname, ip } = topologySchema.definitions;
  app.post<{ Body: { domain: string; address?: string } }>(
    '/api/domain/check',
    { schema: { body: { type: 'object', required: ['domain'], additionalProperties: false, properties: { domain: hostname, address: ip } } } },
    async (request) => checkDomain(request.body.domain, request.body.address, resolveDomain),
  );

  app.get('/api/modules', async () =>
    registry.list().map((m) => ({
      id: m.id,
      title: m.title ?? m.id,
      version: m.version,
      roles: Object.entries(m.roles).map(([name, r]) => ({
        name,
        title: r.title ?? name,
        description: r.description,
        optional: r.optional ?? false,
        placement: r.placement,
        expose: r.expose,
        ports: r.ports,
        requires: (r.requires ?? []).map((q) => q.capability),
        requires_role: r.requires_role,
        requires_address: r.requires_address ?? false,
        provides: (r.provides ?? []).map((p) => p.capability),
        has_backup: !!r.backup,
        has_login: !!r.login,
        config_schema: registry.roleConfigSchema(m.id, name) ?? null,
      })),
      config_schema: registry.configSchema(m.id) ?? null,
      presets: m.presets ?? [],
      updatable: !!m.updates?.sources.length,
    })),
  );
}
