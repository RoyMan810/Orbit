// Параметры .env принятой установки на уровне «Управление» (ТЗ 15, ADR 0008): только объявленные модулем (detect.roles.<роль>.env).
// Правит скрипт на сервере построчно; значения секретов не попадают ни в план, ни в журнал, ни в ответы API.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { saveVariable } from '../apply/apply.ts';
import { appliedTopology } from '../backup/run.ts';
import { runScript } from '../firewall/host.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import type { EnvParam } from '../modules/registry.ts';
import { variableName } from '../render/context.ts';
import type { ClientFactory } from '../servers.ts';
import type { Topology } from '../topology/types.ts';
import { adoptedHealth, claimModule, closeWindow, DEFAULT_WINDOW_MIN, openWindow, UpdateRefusal, type Deployed, type UpdateDeps } from '../updates/module-update.ts';
import { effectiveVersions } from '../updates/pins.ts';
import { msg, shellQuote as q } from '../util.ts';
import { isOwnEnv, noteEnv } from './drift.ts';
import { adoptedStacks, discoverySalt, readAdoptedEnv, writeAdoptedEnv } from './stacks.ts';
import { changeInstall, CHANGED, inspect, said, type AdoptedInstall, type Change, type LiveInstall } from './version.ts';

const TERMINAL = 'orbit-env';
/** Значение пишется в .env без кавычек: ничего, что dotenv или compose истолкуют по-своему. */
const SAFE = /^[A-Za-z0-9._:,@+/=-]*$/;

export interface EnvValue extends EnvParam { /** null: секрет или параметра в .env нет. */ value: string | null; set: boolean; /** Контейнер работает с другим значением: .env правили без перезапуска или деплой не дошёл. */ stale: boolean }
type Live = { refusal: string } | { refusal: null; install: LiveInstall; params: EnvValue[]; sum: string; /** Другие контейнеры проекта, которые тоже читают этот .env. */ also: string[] };

function envScript(d: UpdateDeps, install: LiveInstall, params: EnvParam[], mode: 'read' | 'write' | 'restore', sum = '', set: Record<string, string> = {}): string {
  const names = (secret: boolean) => q(params.filter((p) => !!p.secret === secret).map((p) => p.name).join(' '));
  return [
    `DIR=${q(install.entry.run_directory)} PROJECT=${q(install.project)} MAIN=${q(install.live!.main)} SALT=${q(discoverySalt(d.db))} MODE=${mode} SUM=${q(sum)} NAMES=${names(false)} SECRETS=${names(true)}`,
    'declare -A NEW',
    ...Object.entries(set).map(([k, v]) => `NEW[${k}]=${q(v)}`),
    readFileSync(join(import.meta.dirname, 'dotenv.sh'), 'utf8'),
  ].join('\n');
}

/** Контейнер получил ровно эти значения: compose мог задать параметр сам, тогда правка .env не действует. */
export const checkScript = (main: string, set: Record<string, string>): string => [
  'declare -A NEW',
  ...Object.entries(set).map(([k, v]) => `NEW[${k}]=${q(v)}`),
  `env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${q(main)}) || exit 1`,
  'for name in "${!NEW[@]}"; do [[ $\'\\n\'$env$\'\\n\' == *$\'\\n\'"$name=${NEW[$name]}"$\'\\n\'* ]] || echo "orbit-differs: $name"; done',
  'echo orbit-checked',
].join('\n');

function target(d: Pick<UpdateDeps, 'registry'>, t: Topology | null, stack: string): { install: AdoptedInstall; module: string; params: EnvParam[] } {
  const a = adoptedStacks(t).find((x) => x.stack === stack);
  if (!a) throw new UpdateRefusal('not_found', `Принятой установки ${stack} в применённой топологии нет.`);
  const found = a.roles.flatMap((role) => {
    const module = d.registry.roleOwner(role)?.module;
    const params = module?.detect?.roles[role]?.env ?? [];
    return module && params.length ? [{ install: { stack, server: a.server, project: a.project, role, entry: a.entry }, module: module.id, params }] : [];
  });
  if (!found.length) throw new UpdateRefusal('no_params', `У ролей ${a.roles.join(', ')} нет параметров, которые Orbit может менять.`);
  return found[0];
}

/** Деплой применяет и файл закрепления, и только принятые compose-файлы: при расхождении он сменил бы версию или снял чужой override. */
const blocked = (i: LiveInstall): string | null => i.refusal
  ?? (i.drifted ? 'версия на сервере расходится с закреплением Orbit: сначала закрепите её заново на экране «Обновления»' : null)
  ?? (i.foreign_changed ? 'файл docker-compose.override.yml появился или перестал действовать после принятия, деплой применил бы проект без этого изменения. Снимите проект с управления и примите заново' : null);

async function readLive(d: UpdateDeps, t: Topology, x: ReturnType<typeof target>): Promise<Live> {
  const [install] = await inspect(d, t, [x.install]);
  const refusal = blocked(install);
  if (refusal) return { refusal };
  try {
    const r = await runScript(d.client, t, install.server, envScript(d, install, x.params, 'read'), TERMINAL);
    const sum = r.lines.map((l) => /orbit-sum: (\w{64})/.exec(l)?.[1]).find(Boolean);
    if (r.exitCode !== 0 || !sum) return { refusal: said(r.lines) ?? `файл .env не прочитан (код ${r.exitCode ?? 'не получен'})` };
    const values = new Map(r.lines.flatMap((l) => { const m = /orbit-param: (\w+) ?([A-Za-z0-9+/=]*)/.exec(l); return m ? [[m[1], Buffer.from(m[2], 'base64').toString('utf8')] as const] : []; }));
    const secrets = new Set(r.lines.flatMap((l) => /orbit-secret: (\w+)/.exec(l)?.[1] ?? []));
    const stale = new Set(r.lines.flatMap((l) => /orbit-stale: (\w+)/.exec(l)?.[1] ?? []));
    const also = r.lines.flatMap((l) => /orbit-also: ([\w.-]+)/.exec(l)?.[1] ?? []).sort();
    return { refusal: null, install, sum, also, params: x.params.map((p) => ({ ...p, value: values.get(p.name) ?? null, set: p.secret ? secrets.has(p.name) : values.has(p.name), stale: stale.has(p.name) })) };
  } catch (e) {
    return { refusal: `файл .env не прочитан: ${msg(e)}` };
  }
}

export interface EnvPlan { stack: string; server: string; project: string; window_minutes: number; notes: string[]; steps: { id: string; stack: string; summary: string; diff: string; dangerous: boolean }[]; hash: string }
interface Prepared { plan: EnvPlan; module: string; params: EnvParam[]; install: LiveInstall; sum: string; also: string[]; set: Record<string, string> }

export async function planEnv(d: UpdateDeps, stack: string, wanted: Record<string, string>): Promise<Prepared> {
  const t = appliedTopology(d.db);
  const x = target(d, t, stack);
  for (const [name, value] of Object.entries(wanted)) {
    const p = x.params.find((y) => y.name === name);
    if (!p) throw new UpdateRefusal('unknown_param', `Параметр ${name} Orbit не меняет.`);
    if (!SAFE.test(value) || !new RegExp(p.pattern).test(value) || (p.values && !p.values.includes(value))) throw new UpdateRefusal('bad_value', `${p.title} (${name}): недопустимое значение.`);
  }
  const live = await readLive(d, t!, x);
  if (live.refusal !== null) throw new UpdateRefusal('adopted', `Изменить параметры нельзя: ${live.refusal}.`);
  const changed = live.params.filter((p) => wanted[p.name] !== undefined && (p.secret || p.stale || p.value !== wanted[p.name]));
  if (!changed.length) throw new UpdateRefusal('no_changes', 'Все значения уже такие: менять нечего.');
  const set = Object.fromEntries(changed.map((p) => [p.name, wanted[p.name]]));
  const { install, also } = live;
  const plan: EnvPlan = {
    stack, server: install.server, project: install.project, window_minutes: t!.maintenance?.update_window_minutes ?? DEFAULT_WINDOW_MIN,
    notes: changed.flatMap((p) => (p.note ? [`${p.name}: ${p.note}`] : [])),
    steps: [{
      id: `${stack}:adopted.env`, stack, dangerous: true,
      summary: `Изменить ${changed.map((p) => p.name).join(', ')} в ${install.entry.run_directory}/.env и передеплоить проект ${install.project}: ${also.length ? `контейнеры ${[install.live!.main, ...also].join(', ')} будут пересозданы (все они читают этот .env)` : `контейнер ${install.live!.main} будет пересоздан`}, версия образа не меняется. Остальные строки .env сохраняются, прежний файл остаётся рядом как .env.orbit-backup. Если compose-файлы или .env меняли после последнего запуска, эти изменения тоже вступят в силу`,
      diff: changed.flatMap((p) => (p.secret ? [`-${p.name}=${p.set ? '(прежний секрет)' : ''}`, `+${p.name}=(новый секрет)`] : [...(p.set ? [`-${p.name}=${p.value === set[p.name] ? '(в контейнере другое значение)' : p.value}`] : []), `+${p.name}=${set[p.name]}`])).join('\n'),
    }],
    hash: '',
  };
  plan.hash = createHash('sha256').update(JSON.stringify([discoverySalt(d.db), plan, live.sum, install.live!.image_id, set])).digest('hex');
  return { plan, module: x.module, params: x.params, install, sum: live.sum, also, set };
}

/** «Вернуть»: значения, которые задавал Orbit; секреты берутся из Variable Komodo. */
async function recorded(d: UpdateDeps, stack: string, names: string[]): Promise<Record<string, string>> {
  const { module } = target(d, appliedTopology(d.db), stack);
  const have = readAdoptedEnv(d.db)[stack] ?? {};
  return Object.fromEntries(await Promise.all(names.map(async (name) => {
    if (!Object.hasOwn(have, name)) throw new UpdateRefusal('unknown_param', `Параметр ${name} Orbit не задавал: возвращать нечего.`);
    if (have[name] !== null) return [name, have[name]];
    const value = await d.client.getVariable(variableName(module, name)).then((v) => v.value, () => null);
    // Variable могла не сохраниться или смениться: чужое значение за своё не выдаётся
    if (value === null || !isOwnEnv(d.db, stack, name, value)) throw new UpdateRefusal('secret_unknown', `Значения ${name}, которое задавал Orbit, в Komodo нет или Komodo не ответил: задайте его заново.`);
    return [name, value];
  })));
}

export function startEnv(d: UpdateDeps, p: Prepared, author: string): { id: number; done: Promise<void> } {
  const release = claimModule(d.db, p.module);
  // значения секретов в подробности не попадают
  const id = startProcedure(d.db, 'adopted.env', author, { stack: p.plan.stack, server: p.plan.server, project: p.plan.project, params: Object.keys(p.set), diff: p.plan.steps[0].diff });
  const done = execute(d, p, author).then(
    ({ state, detail }) => { finishProcedure(d.db, id, state === 'ok' ? 'succeeded' : state, detail || undefined); },
    (e: unknown) => { finishProcedure(d.db, id, 'unknown', `исход неизвестен: ${msg(e)}`); },
  ).finally(release);
  return { id, done };
}

async function execute(d: UpdateDeps, p: Prepared, author: string): Promise<Deployed> {
  const { install, set } = p;
  const c = { role: install.role, main: install.live!.main, healthy: install.live!.healthy };
  const change: Change = {
    main: c.main,
    also: p.also,
    async stop(a) {
      const [now] = await inspect(d, appliedTopology(d.db)!, [{ ...install, entry: a.entry }]);
      return blocked(now) ?? (now.live!.image_id !== install.live!.image_id ? CHANGED : null);
    },
    async write(_a, back, run) {
      await run(envScript(d, install, p.params, back ? 'restore' : 'write', p.sum, set), TERMINAL);
    },
    async check(a, back) {
      const r = await runScript(d.client, appliedTopology(d.db)!, a.server, checkScript(c.main, back ? {} : set), TERMINAL);
      if (r.exitCode !== 0 || !r.lines.some((l) => l.includes('orbit-checked'))) return undefined;
      const differs = r.lines.flatMap((l) => /orbit-differs: (\w+)/.exec(l)?.[1] ?? []);
      return differs.length ? `контейнер ${c.main} не получил ${differs.join(', ')} из .env: параметр задан в compose-файле` : null;
    },
  };
  const go = async (back: boolean): Promise<Deployed> => {
    const t = appliedTopology(d.db)!;
    const r = await changeInstall(d, t, install.stack, change, back);
    return adoptedHealth(d, t, install.stack, c, { ...r, others: r.others.filter((n) => !p.also.includes(n)) });
  };
  const window = openWindow(d, { module: p.module, stacks: [{ server: install.server, role: install.role }], window_minutes: p.plan.window_minutes });
  try {
    const r = await go(false);
    // .env записан и работает: учёт нужен, даже если не удался возврат адресов
    if ((r.state === 'unknown' && !r.applied) || (r.state === 'failed' && r.deployed === false)) return r;
    if (r.state === 'failed') {
      const back = await go(true);
      return back.state === 'ok' ? { state: 'failed', detail: `${r.detail}. Прежний .env возвращён, контейнер ${c.main} работает с ним${back.detail ? `; ${back.detail}` : ''}` } : { state: back.state, detail: `${r.detail}; прежний .env вернуть не удалось: ${back.detail}` };
    }
    const secret = (name: string) => !!p.params.find((x) => x.name === name)?.secret;
    noteEnv(d.db, install, set);
    writeAdoptedEnv(d.db, install.stack, Object.fromEntries(Object.entries(set).map(([k, v]) => [k, secret(k) ? null : v])));
    // в тексте плана значения секретов заменены на «(новый секрет)»
    addRevision(d.db, author, `Принятая установка ${install.stack}: изменены параметры ${Object.keys(set).join(', ')}`, { diff: p.plan.steps[0].diff }, { topology: appliedTopology(d.db)!, versions: effectiveVersions(d.db, d.registry) });
    for (const [k, v] of Object.entries(set)) {
      // текст ошибки Komodo не пересказывается: в нём может оказаться значение
      if (secret(k)) await saveVariable(d.client, variableName(p.module, k), v).catch(() => { r.detail = [r.detail, `${k} записан на сервере, но не сохранён в Komodo: повторите сохранение`].filter(Boolean).join('; '); });
    }
    return r;
  } finally {
    closeWindow(d.db, window);
  }
}

export function registerAdoptedEnv(app: FastifyInstance, d: Omit<UpdateDeps, 'client'> & { clientFor: ClientFactory }) {
  const fail = (e: unknown, reply: { code(n: number): { send(b: object): unknown } }) => {
    if (!(e instanceof UpdateRefusal)) throw e;
    return reply.code({ not_found: 404, busy: 409 }[e.code] ?? 422).send({ error: e.code, message: e.message });
  };
  type Stack = { Params: { stack: string } };

  app.get<Stack>('/api/adoption/env/:stack', async (request, reply) => {
    try {
      const deps: UpdateDeps = { ...d, client: d.clientFor(request.session!.jwt) };
      const t = appliedTopology(d.db);
      const live = await readLive(deps, t!, target(d, t, request.params.stack));
      return live.refusal !== null ? { refusal: live.refusal, params: [] } : { refusal: null, params: live.params };
    } catch (e) {
      return fail(e, reply);
    }
  });

  app.post<Stack & { Body: { set?: Record<string, string>; restore?: string[]; confirm?: boolean; hash?: string; confirm_dangerous?: boolean } }>('/api/adoption/env/:stack', {
    schema: { body: { type: 'object', oneOf: [{ required: ['set'] }, { required: ['restore'] }], additionalProperties: false, properties: { set: { type: 'object', minProperties: 1, additionalProperties: { type: 'string', maxLength: 1024 } }, restore: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string' } }, confirm: { type: 'boolean' }, hash: { type: 'string' }, confirm_dangerous: { type: 'boolean' } } } },
  }, async (request, reply) => {
    try {
      const deps: UpdateDeps = { ...d, client: d.clientFor(request.session!.jwt) };
      const p = await planEnv(deps, request.params.stack, request.body.set ?? await recorded(deps, request.params.stack, request.body.restore!));
      if (!request.body.confirm) return { plan: p.plan };
      if (request.body.hash !== p.plan.hash) return reply.code(409).send({ error: 'plan_stale', message: 'План устарел, обновите.' });
      if (!request.body.confirm_dangerous) return reply.code(400).send({ error: 'confirm_dangerous', message: 'Контейнер будет пересоздан, нужно отдельное подтверждение.' });
      return reply.code(202).send({ procedure_id: startEnv(deps, p, request.session!.username).id });
    } catch (e) {
      return fail(e, reply);
    }
  });
}
