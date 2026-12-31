import type { FastifyInstance } from 'fastify';
import { applyLock, loadRoleSecrets, readHealth, readOrbitStacks, readUnfinished, runApply, type ApplyEvent } from '../apply/apply.ts';
import { changing } from '../busy.ts';
import { deleteServer, finishRemoval, identityRefusal, interruptedRemoval, removalRefusal, removedText } from '../removal.ts';
import { mapState, type ClientFactory } from '../servers.ts';
import type { Db } from '../db/index.ts';
import { HookError, HookUnknownError, hookRunOptions, readFoundLinks, runHook, type HookInput, type RunOptions } from '../hooks/runner.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { collectVolumes, type LostSecret } from './checks.ts';
import { KomodoError, type KomodoServerItem } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { buildContext, placedRoles } from '../render/context.ts';
import { RenderError } from '../render/render.ts';
import { emptyTopology, storedTopology, type Topology } from '../topology/types.ts';
import { validateTopology, type InstalledDomains } from '../topology/validate.ts';
import { join } from 'node:path';
import { collectBackupToken } from '../backup/token.ts';
import { collectFirewall } from '../firewall/observe.ts';
import { readPins } from '../updates/pins.ts';
import { collectServicePermissions } from './service-permissions.ts';
import { collectRoleSecrets, readRegrant } from '../monitoring/role-secrets.ts';
import { collectMonitoring, type MonitoringInfo } from '../monitoring/collect.ts';
import { limitSteps } from '../monitoring/step.ts';
import { readAdoptedPins, readAdoptedStacks, readDiscovered } from '../adoption/stacks.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, PlanError, type Plan } from './plan.ts';
import { msg } from '../util.ts';

interface Run {
  events: ApplyEvent[];
  done: boolean;
  listeners: Set<(e: ApplyEvent) => void>;
}

export interface PlanOptions {
  /** Каталог секретов контроллера (файлы секретов ролей для фоновых проверок). */
  secretsDir?: string;
  /** Домены, заданные при установке (см. validateTopology). */
  installed?: InstalledDomains;
  /** Имя сервера Orbit в Komodo, заданное при установке: его нельзя убрать. */
  controllerServer?: string;
  hook?: RunOptions;
  poll?: { intervalMs?: number; timeoutMs?: number };
}


/** Хук options отдаёт списки во всю панель (имена пользователей): предел выше общего 1 МБ. */
const OPTIONS_MAX_OUTPUT = 16_000_000;

type ModuleManifest = NonNullable<ReturnType<ModuleRegistry['get']>>;

/** Хук options со списком допустимых значений; контекст роли берётся из переданной топологии. Его же зовёт импорт. */
export async function runOptionsHook(d: { db: Db; registry: ModuleRegistry; makeClient: ClientFactory; opts: PlanOptions }, topology: Topology | null, manifest: ModuleManifest, rel: string, role: string, server: string, jwt: string, query?: HookInput['query']) {
  const { db, registry, makeClient, opts } = d;
  // роли ещё может не быть в топологии (форма открыта до размещения): тогда контекст любой уже размещённой роли модуля
  // (адреса и домены в нём те же; панель для options ноды ищется по ним)
  let context = null;
  const attempts = topology ? [[server, role], ...placedRoles(topology, registry).filter((p) => p.moduleId === manifest.id).map((p) => [p.server.id, p.name])] : [];
  for (const [s, r] of attempts) {
    try {
      context = buildContext(topology!, registry, s, r);
      break;
    } catch {
      // эта роль не размещена или без стека: пробуем следующую
    }
  }
  const secrets = role ? await loadRoleSecrets(makeClient(jwt), registry, manifest.id, role, undefined, opts.secretsDir ? { db, secretsDir: opts.secretsDir } : undefined) : {};
  return runHook(join(registry.dirOf(manifest.id), rel), { hook: 'options', module: manifest.id, role, server, context, secrets, ...(query ? { query } : {}) }, { maxOutputBytes: OPTIONS_MAX_OUTPUT, ...hookRunOptions(manifest, opts.hook) });
}

export function registerPlan(app: FastifyInstance, db: Db, registry: ModuleRegistry, makeClient: ClientFactory, opts: PlanOptions = {}) {
  const runs = new Map<number, Run>();
  const removal = { db, registry, controllerServer: opts.controllerServer };

  const readTopology = (id: 'applied' | 'topology') => storedTopology(db, id);

  /** Ошибка плана для ответа, либо план. */
  async function computePlan(jwt: string) {
    const topology = readTopology('topology') ?? emptyTopology();
    const issues = validateTopology(topology, registry, opts.installed);
    if (issues.some((i) => i.severity === 'error')) return { fail: { code: 409, body: { error: 'draft_invalid', issues } } };
    const applied = readTopology('applied');
    const client = makeClient(jwt);
    try {
      let monitoring: MonitoringInfo | null | undefined = null;
      let servers: KomodoServerItem[] = [];
      const plan = async (): Promise<Plan> => {
        const orbitStacks = readOrbitStacks(db); // читается заново: к сверке состав мог измениться
        const adoptedStacks = readAdoptedStacks(db);
        const firewall = await collectFirewall({ client, registry, topology, hookOptions: opts.hook, fresh: opts.secretsDir ? { db, secretsDir: opts.secretsDir } : undefined });
        monitoring = await collectMonitoring({ db, client, registry, topology, firewall, hookOptions: opts.hook, secretsDir: opts.secretsDir });
        const roleSecrets = await collectRoleSecrets({ db, client, registry, topology, secretsDir: opts.secretsDir });
        servers = await client.listServers();
        const unreachable = Object.fromEntries(servers.filter((x) => x.info?.state !== 'Ok').flatMap((x) => [[x.name, x.info?.state ?? 'неизвестно'], [x.id, x.info?.state ?? 'неизвестно']]));
        const komodo = await fetchKomodoState(client, orbitStackNames(topology, applied, registry, [...orbitStacks, ...adoptedStacks.map((s) => s.stack)]));
        const volumes = await collectVolumes({ topology, registry, komodo, unreachable, client });
        return buildPlan({ topology, applied, registry, unreachable, volumes, komodo, servers: servers.flatMap((x) => [x.name, x.id]), orbitStacks, adoptedStacks, adoptedPins: readAdoptedPins(db), discovered: readDiscovered(db), health: readHealth(db), unfinished: readUnfinished(db), firewall, monitoring, limits: limitSteps(topology, servers), roleSecrets, regrant: readRegrant(db), backupToken: await collectBackupToken({ db, client, registry, topology, secretsDir: opts.secretsDir }), servicePermissions: await collectServicePermissions(client), pins: readPins(db) });
      };
      const current = await plan();
      return { fail: undefined, topology, applied, client, plan, current, servers, monitoring: monitoring as MonitoringInfo | null | undefined };
    } catch (e) {
      if (e instanceof RenderError || e instanceof PlanError) {
        const secrets: LostSecret[] | undefined = e instanceof PlanError ? e.secrets : undefined;
        return { fail: { code: 422, body: { error: 'plan_failed', message: e.message, ...(secrets ? { secrets } : {}) } } };
      }
      app.log.warn({ err: msg(e) }, 'построение плана не удалось');
      return { fail: { code: 502, body: { error: 'komodo_unavailable', message: 'Komodo не ответил, план не построен' } } };
    }
  }

  app.get('/api/plan', async (request, reply) => {
    const r = await computePlan(request.session!.jwt);
    if (r.fail) return reply.code(r.fail.code).send(r.fail.body);
    return r.current;
  });

  // прежнее значение секрета для данных, оставшихся на сервере: только для того, на что сейчас указывает отказ плана
  app.post<{ Body: { name: string; value: string } }>(
    '/api/plan/secrets',
    { schema: { body: { type: 'object', required: ['name', 'value'], additionalProperties: false, properties: { name: { type: 'string' }, value: { type: 'string', minLength: 1, maxLength: 4096 } } } } },
    async (request, reply) => {
      const { name, value } = request.body;
      // Komodo не принимает управляющие символы
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(value)) return reply.code(400).send({ error: 'secret_invalid', message: 'Значение содержит управляющие символы (например, перевод строки)' });
      const r = await computePlan(request.session!.jwt);
      const wanted = r.fail && (r.fail.body as { secrets?: LostSecret[] }).secrets?.some((s) => s.name === name);
      if (!wanted) return reply.code(409).send({ error: 'secret_not_required', message: 'План сейчас не ждёт этот секрет' });
      try {
        await makeClient(request.session!.jwt).createVariable({ name, value, is_secret: true });
      } catch (e) {
        // текст ошибки Komodo не пересказывается: в нём может оказаться значение
        app.log.warn({ status: e instanceof KomodoError ? e.status : undefined }, 'секрет не записан в Komodo');
        return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не принял секрет, повторите' });
      }
      addRevision(db, request.session!.username, `Введён секрет ${name}`);
      return { ok: true };
    },
  );

  app.post<{ Body: { hash: string; confirm_dangerous?: boolean; remove_server?: string } }>(
    '/api/apply',
    {
      schema: {
        body: {
          type: 'object',
          required: ['hash'],
          additionalProperties: false,
          // remove_server: черновик уже без этого сервера; после полного успеха плана он отключается от Komodo
          properties: { hash: { type: 'string' }, confirm_dangerous: { type: 'boolean' }, remove_server: { type: 'string', minLength: 1 } },
        },
      },
    },
    async (request, reply) => {
      if (applyLock.running) return reply.code(409).send({ error: 'apply_running', message: 'Уже идёт применение' });
      const why = changing(db);
      if (why) return reply.code(409).send({ error: 'busy', message: `Идёт ${why}: применение возможно после.` });
      applyLock.running = true; // выставляем до первого await: два запроса подряд не пройдут оба
      try {
        const name = request.body.remove_server;
        // computePlan читает черновик и applied сразу, до первого await: проверено то же, что попадёт в план
        const refusal = name === undefined ? null : removalRefusal(removal, name);
        if (refusal) {
          applyLock.running = false;
          return reply.code(409).send(refusal);
        }
        const r = await computePlan(request.session!.jwt);
        if (r.fail) {
          applyLock.running = false;
          return reply.code(r.fail.code).send(r.fail.body);
        }
        if (r.current.hash !== request.body.hash) {
          applyLock.running = false;
          return reply.code(409).send({ error: 'plan_stale', message: 'План устарел, обновите' });
        }
        let remove: { id: string | null; name: string } | undefined;
        if (name !== undefined) {
          const found = r.servers.find((s) => s.name === name);
          const placed = !!r.applied?.servers.some((s) => s.id === name);
          const stacks = await r.client.listStacks().catch(() => null);
          if (!stacks) {
            applyLock.running = false;
            return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не ответил, сервер не тронут' });
          }
          const identity = identityRefusal(removal, { id: found?.id ?? null, name }, stacks);
          if (identity) {
            applyLock.running = false;
            return reply.code(409).send(identity);
          }
          if (!found && !placed && !interruptedRemoval(db, name)) {
            applyLock.running = false;
            return reply.code(404).send({ error: 'not_found', message: 'Такого сервера нет' });
          }
          // шаги недоступного сервера в план не входят: «успех» значил бы, что его сервисы никто не остановил
          if (found && mapState(found.info?.state) !== 'online' && (placed || r.current.skipped_servers?.some((s) => s === name || s === found.id))) {
            applyLock.running = false;
            return reply.code(409).send({ error: 'server_unreachable', message: `Сервер ${name} не в сети: остановить на нём сервисы нельзя. Повторите, когда он ответит, или забудьте сервер.` });
          }
          remove = { id: found?.id ?? null, name };
        }
        if (r.current.steps.length === 0 && !remove) {
          applyLock.running = false;
          return { procedure_id: null, nothing_to_apply: true, message: 'Нечего применять: план пуст' };
        }
        if (r.current.steps.some((s) => s.dangerous) && !request.body.confirm_dangerous) {
          applyLock.running = false;
          return reply.code(400).send({ error: 'confirm_dangerous', message: 'В плане есть опасные шаги, нужно отдельное подтверждение' });
        }
        const checked = await checkOptions(r.topology, readTopology('applied'), request.session!.jwt);
        if (checked.errors.length) {
          applyLock.running = false;
          return reply.code(400).send({ error: 'option_invalid', message: checked.errors.join('; ') });
        }
        checked.warnings.forEach((w) => request.log.warn({}, w));
        const author = request.session!.username;
        const procedure = startProcedure(db, 'apply', author, { plan: r.current, ...(remove ? { remove_server: remove } : {}) });
        const run: Run = { events: [], done: false, listeners: new Set() };
        runs.set(procedure, run);
        const emit = (e: ApplyEvent) => {
          run.events.push(e);
          if (e.type === 'done') run.done = true;
          run.listeners.forEach((l) => l(e));
        };
        void runApply({
          db,
          client: r.client,
          registry,
          topology: r.topology,
          applied: r.applied,
          plan: r.current,
          replan: r.plan,
          author,
          procedure,
          emit,
          hookOptions: opts.hook,
          poll: opts.poll,
          monitoring: r.monitoring,
          secretsDir: opts.secretsDir,
          ...(remove ? {
            recordApplied: r.current.steps.length > 0, // повтор с пустым планом: применять нечего, осталось отключить сервер
            removeServer: { name: remove.name, done: removedText(remove.name), run: async () => {
              if (remove.id) await deleteServer(r.client, remove.id);
              finishRemoval(db, registry, remove, author);
            } },
          } : {}),
        })
          .catch((e) => {
            finishProcedure(db, procedure, 'unknown', msg(e));
            emit({ type: 'done', status: 'unknown', error: msg(e) });
          })
          .finally(() => {
            applyLock.running = false;
            if (runs.size > 20) runs.delete(runs.keys().next().value!);
          });
        return { procedure_id: procedure, ...(checked.warnings.length ? { warnings: checked.warnings } : {}) };
      } catch (e) {
        applyLock.running = false;
        throw e;
      }
    },
  );

  // SSE без плагинов: события шагов и итог; завершённые процедуры отдают итог из журнала
  app.get<{ Params: { id: string } }>('/api/procedures/:id/events', async (request, reply) => {
    const id = Number(request.params.id);
    const run = runs.get(id);
    const row = db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(id) as { status: string; error: string | null } | undefined;
    if (!row) return reply.code(404).send({ error: 'not_found' });
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', connection: 'keep-alive' });
    const send = (e: ApplyEvent) => raw.write(`data: ${JSON.stringify(e)}\n\n`);
    if (!run) {
      send({ type: 'done', status: row.status as never, ...(row.error ? { error: row.error } : {}) });
      return raw.end();
    }
    run.events.forEach(send);
    if (run.done) return raw.end();
    const listener = (e: ApplyEvent) => {
      send(e);
      if (e.type === 'done') raw.end();
    };
    run.listeners.add(listener);
    raw.on('close', () => run.listeners.delete(listener));
  });

  const callOptions = (manifest: ModuleManifest, rel: string, role: string, server: string, jwt: string, query?: HookInput['query']) =>
    runOptionsHook({ db, registry, makeClient, opts }, readTopology('topology'), manifest, rel, role, server, jwt, query);
  /** Вызов хука options роли с link_options (по манифесту); undefined: такой роли в черновике нет. */
  const linkOptions = () => {
    const topology = readTopology('topology');
    const p = topology ? placedRoles(topology, registry).find((x) => x.role.link_options && x.moduleId && registry.get(x.moduleId)?.hooks?.options) : undefined;
    const manifest = p && registry.get(p.moduleId!)!;
    return p && manifest && ((jwt: string, query?: HookInput['query']) => callOptions(manifest, manifest.hooks!.options!, p.name, p.server.id, jwt, query));
  };

  /**
   * «перед применением значение проверяется снова». Отказ только для значения, выбранного после прошлого применения;
   * уже применённое значение, которого нет в списке (панель перенесена и ещё пуста), и недоступный хук дают предупреждение.
   */
  async function checkOptions(topology: Topology, applied: Topology | null, jwt: string): Promise<{ errors: string[]; warnings: string[] }> {
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const p of placedRoles(topology, registry)) {
      const manifest = p.moduleId ? registry.get(p.moduleId) : undefined;
      const rel = manifest?.hooks?.options;
      if (!manifest || !rel) continue;
      try {
        const out = await callOptions(manifest, rel, p.name, p.server.id, jwt);
        if (out.status === 'fail') throw new Error(out.message ?? 'хук options отказал');
        for (const [field, list] of Object.entries(out.options ?? {})) {
          if (!Array.isArray(list) || !list.length) continue;
          const allowed = list.map((x) => (x && typeof x === 'object' ? (x as { const?: unknown }).const : x));
          const valueIn = (t: Topology | null) => {
            const srv = t?.servers.find((x) => x.id === p.server.id);
            return srv?.roles.includes(p.name) ? (srv.role_config?.[p.name]?.[field] ?? t!.modules[manifest.id]?.config?.[field]) : undefined;
          };
          const value = valueIn(topology);
          if (value === undefined || allowed.some((a) => JSON.stringify(a) === JSON.stringify(value))) continue;
          if (JSON.stringify(value) === JSON.stringify(valueIn(applied))) warnings.push(`Сервер ${p.server.id}, роль ${p.name}: применённого значения ${field}=${JSON.stringify(value)} нет в списке допустимых (${allowed.map(String).join(', ')})`);
          else errors.push(`Сервер ${p.server.id}, роль ${p.name}: значение ${field}=${JSON.stringify(value)} нет в списке допустимых (${allowed.map(String).join(', ')})`);
        }
      } catch (e) {
        warnings.push(`Сервер ${p.server.id}, роль ${p.name}: допустимые значения не проверены (хук options недоступен: ${msg(e)})`);
      }
    }
    return { errors, warnings };
  }

  // Экран Каскады: имена пользователей панели для links[].service_user
  app.get('/api/links/service-user-options', async (request, reply) => {
    const call = linkOptions();
    if (!call) return { service_user: [] };
    try {
      const out = await call(request.session!.jwt);
      if (out.status === 'fail') return reply.code(502).send({ error: 'hook_failed', message: out.message ?? 'хук options отказал' });
      return { service_user: Array.isArray(out.options?.service_user) ? out.options.service_user : [], ...(out.message ? { message: out.message } : {}) };
    } catch (e) {
      if (e instanceof HookError || e instanceof HookUnknownError) return reply.code(502).send({ error: 'hook_failed', message: e.message });
      throw e;
    }
  });

  // Экран Каскады: каскады, найденные в профилях панели. Читается по нажатию: хук разбирает все профили
  app.get('/api/links/found', async (request, reply) => {
    const call = linkOptions();
    if (!call) return { links: [], message: 'В черновике нет панели: искать каскады негде. Сначала добавьте её на сервер.' };
    const failed = (message = 'Каскады не прочитаны. Проверьте, что панель работает, и повторите.') => reply.code(502).send({ error: 'hook_failed', message });
    try {
      const out = await call(request.session!.jwt, 'links');
      if (out.status === 'fail') return failed(out.message);
      const links = readFoundLinks(out.options?.links);
      return links ? { links, ...(out.message ? { message: out.message } : {}) } : failed();
    } catch (e) {
      if (!(e instanceof HookError || e instanceof HookUnknownError)) throw e;
      app.log.warn({ err: e.message }, 'поиск каскадов не удался');
      return failed();
    }
  });

  app.get<{ Params: { id: string }; Querystring: { role?: string; server?: string } }>('/api/modules/:id/options', async (request, reply) => {
    const manifest = registry.get(request.params.id);
    if (!manifest) return reply.code(404).send({ error: 'not_found' });
    const rel = manifest.hooks?.options;
    if (!rel) return { options: {} };
    const { role = '', server = '' } = request.query;
    try {
      const out = await callOptions(manifest, rel, role, server, request.session!.jwt);
      if (out.status === 'fail') return reply.code(502).send({ error: 'hook_failed', message: out.message ?? 'хук options отказал' });
      return { options: out.options ?? {}, ...(out.message ? { message: out.message } : {}) };
    } catch (e) {
      if (e instanceof HookError || e instanceof HookUnknownError) return reply.code(502).send({ error: 'hook_failed', message: e.message });
      throw e;
    }
  });
}
