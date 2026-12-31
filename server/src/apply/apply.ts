// Применение плана: шаги по порядку, процедура журнала, ход выполнения в события.
import { request } from 'node:https';
import { join, posix } from 'node:path';
import type { Db } from '../db/index.ts';
import { dropBaseline, fillBaseline, noteFirewall } from '../adoption/drift.ts';
import { applyAdopt, applyRelease, readAdoptedStacks, sameInstall, snapshotProject, type Snapshot } from '../adoption/stacks.ts';
import { applyFirewall, type FirewallApplyDeps } from '../firewall/apply.ts';
import { runCheck } from '../firewall/check.ts';
import { collectFirewall } from '../firewall/observe.ts';
import { HookError, HookUnknownError, hookRunOptions, runHook, type HookOutput, type RunOptions } from '../hooks/runner.ts';
import { addRevision, finishProcedure } from '../journal.ts';
import { applyBackupToken } from '../backup/token.ts';
import type { MonitoringInfo } from '../monitoring/collect.ts';
import { applyServicePermissions } from '../plan/service-permissions.ts';
import { clearRotated, isMasked, readRoleSecrets, readRegrant, readRotated, recordRotation, syncRoleSecrets, writeRegrant, type Rotated } from '../monitoring/role-secrets.ts';
import { applyAlerter, applyLimits, applyMonitoringSecrets, syncChecks } from '../monitoring/step.ts';
import { dropPreviousHookSecrets } from '../incidents/routes.ts';
import { gatusHook, noteRotated, readHookRotation, FOREIGN_TOKEN, readTokens, tokenCleanup, tokenCurrent, tokenForeignPending, tokenIssued, tokenReplaced, tokenRevoked, writeHookRotation } from '../secrets/state.ts';
import { enqueue } from '../notifier/queue.ts';
import { isUnknownOutcome, needsRelogin, RELOGIN, UpdateFailedError, whenConnected, missingVariable, type StackApi } from '../komodo/client.ts';
import type { HookName, ModuleRegistry } from '../modules/registry.ts';
import { unifiedDiff } from '../plan/diff.ts';
import { appliedAfter, CORE_ONLY, orbitStackNames, PlanError, type Plan, type Step } from '../plan/plan.ts';
import { buildContext, placedRoles, variableName } from '../render/context.ts';
import { effectiveVersions } from '../updates/pins.ts';
import { maskDeadman } from '../topology/secrets.ts';
import { writeDraft, type Topology } from '../topology/types.ts';
import { msg, pullLines, shellQuote as q } from '../util.ts';

export type ApplyEvent =
  | { type: 'step'; id: string; summary: string; state: 'start' | 'done' | 'error'; message?: string }
  | { type: 'done'; status: 'succeeded' | 'failed' | 'unknown'; error?: string; /** Итог для человека, если он нужен сверх статуса. */ message?: string };

export interface ApplyDeps {
  db: Db;
  client: StackApi;
  registry: ModuleRegistry;
  /** Топология черновика на момент подтверждения. */
  topology: Topology;
  applied: Topology | null;
  plan: Plan;
  /** Пересчёт плана по свежему состоянию Komodo (сверка после неопределённого ответа). */
  replan: () => Promise<Plan>;
  author: string;
  procedure: number;
  emit: (e: ApplyEvent) => void;
  hookOptions?: RunOptions;
  poll?: { intervalMs?: number; timeoutMs?: number };
  /** Проверка сайта после смены ingress; подменяется в тестах. */
  probeSite?: (address: string, domain: string) => Promise<boolean>;
  /** Ожидание подтверждения связи после применения UFW; подменяется в тестах. */
  firewallConfirm?: FirewallApplyDeps['confirm'];
  /** Мониторинг: значения секретов целей пробы (только в памяти) и каталог проверок для записи после успеха. */
  monitoring?: MonitoringInfo | null;
  /** Каталог секретов контроллера: сюда пишутся секреты ролей для хука checks в фоне. */
  secretsDir?: string;
  /** Фон (автообновление): секреты хуков берутся из файла роли в этом каталоге, а не из Variables Komodo (служебному пользователю они приходят маской). */
  roleSecretsDir?: string;
  /** false: applied не пишется и config.applied не отправляется (служебный прогон хуков, например после восстановления). По умолчанию true. */
  recordApplied?: boolean;
  /** «Убрать сервер»: отключение от Komodo после полного успеха плана. Раньше нельзя: без записи Komodo сервисы уже не остановить. */
  removeServer?: { name: string; done: string; run: () => Promise<void> };
}

/**
 * Сайт отвечает: любой HTTP-ответ по TLS с SNI домена (сертификат не проверяется, как curl -k).
 * Проверяет процесс Orbit, а не терминал Komodo: periphery по официальному compose в мостовой сети,
 * 127.0.0.1:443 хоста из неё недоступен.
 */
export function probeSite(address: string, domain: string, timeoutMs = 10_000, port = 443): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request({ host: address, port, path: '/', servername: domain, headers: { host: domain }, rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** Повторов операции со стеком, если агент не ответил Core вовремя. */
const LATE_RETRIES = 3;
/** Скачивание образа нового ingress перед сменой: медленный канал и 5 попыток. */
const PULL_TIMEOUT_MS = 30 * 60_000;

/** Шаги, исход которых проверяется повторным планом (UpdateStack и DeleteStack применяются и при ответе 504). */
const RECONCILABLE = new Set(['stack.create', 'stack.update', 'ingress.switch', 'stack.remove', 'file.write', 'variable.create', 'monitoring.secrets', 'monitoring.alerter', 'monitoring.role-secrets', 'monitoring.limits', 'service.permissions', 'backup.token']);

// до ~2 мин при интервале 3 с: ACME Caddy выпускает сертификат после старта, до выпуска рукопожатие не проходит
const CHECK_ATTEMPTS = 40;

export function reloadCommand(d: { run_directory: string; project_name: string; service?: string; command?: string; host_command?: string }): string {
  // host_command: скрипт стека на хосте (строка из манифеста), контейнер не нужен
  if (d.host_command) return `cd ${q(d.run_directory)} && ${d.host_command}`;
  return `cd ${q(d.run_directory)} && docker compose -p ${q(d.project_name)} exec -T ${q(d.service!)} sh -c ${q(d.command!)}`;
}

/**
 * Секреты роли для хука: только объявленные в stack.secrets и hook_secrets; значения по getVariable от имени администратора.
 * background: значения из файла роли, только update_secrets. Значение-маска Komodo хуку не отдаётся никогда.
 * fresh (сеанс администратора): ключи с пометкой rotated берутся из файла роли, Variable в Komodo ещё старая (токен после восстановления).
 */
export async function loadRoleSecrets(client: StackApi, registry: ModuleRegistry, moduleId: string, role: string, background?: { secretsDir: string; server: string }, fresh?: { db: Db; secretsDir: string }): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const r = registry.get(moduleId)?.roles[role];
  if (background) {
    Object.assign(out, await readRoleSecrets(background.secretsDir, background.server, moduleId, role, r?.update_secrets ?? []));
  } else {
    for (const s of [...(r?.stack?.secrets ?? []), ...(r?.stack?.hook_secrets ?? [])]) {
      try {
        out[s] = (await client.getVariable(variableName(moduleId, s))).value;
      } catch (e) {
        // Variable ещё нет (до install): хук получает только существующие секреты
        if (!missingVariable(e)) throw e;
      }
    }
    const keys = [...(r?.stack?.secrets ?? []), ...(r?.stack?.hook_secrets ?? [])];
    if (fresh) {
      for (const x of readRotated(fresh.db).filter((y) => y.module === moduleId && y.role === role && keys.includes(y.key))) {
        const v = (await readRoleSecrets(fresh.secretsDir, x.server, moduleId, role, [x.key]))?.[x.key];
        if (v) out[x.key] = v;
      }
    }
  }
  for (const [k, v] of Object.entries(out)) if (isMasked(v)) delete out[k];
  return out;
}

const consumerStacks = (all: ReturnType<typeof placedRoles>, variable: string) =>
  all.filter((p) => p.moduleId && p.role.stack?.secrets?.some((k) => variableName(p.moduleId!, k) === variable)).map((p) => `${p.server.id}-${p.name}`);

/** Почему прежний ключ отзывать рано; null: все потребители передеплоены и их проверка прошла. */
function revokeWaits(db: Db, registry: ModuleRegistry, topology: Topology, variable: string, deployedOk: Set<string>): string | null {
  const stacks = consumerStacks(placedRoles(topology, registry), variable);
  const mark = readRegrant(db).find((x) => x.variable === variable);
  if (mark?.phase === 'grant') return 'новый ещё не выпущен';
  if (mark?.phase !== 'revoke' && !stacks.every((n) => deployedOk.has(n))) return 'не все потребители перезапущены с новым';
  const health = readHealth(db);
  const bad = stacks.filter((n) => health[n] && health[n].status !== 'ok');
  return bad.length ? `проверка не пройдена: ${bad.join(', ')}` : null;
}

/** Имена стеков, созданных Orbit (drafts.orbit_stacks, JSON-массив): учёт сирот при частичном применении. */
export function readOrbitStacks(db: Db): string[] {
  const row = db.prepare('SELECT body FROM drafts WHERE id = ?').get('orbit_stacks') as { body: string } | undefined;
  return row ? (JSON.parse(row.body) as string[]) : [];
}

function writeOrbitStacks(db: Db, author: string, names: string[]): void {
  writeDraft(db, 'orbit_stacks', [...new Set(names)].sort(), author);
}

/** Последние результаты health по стеку для плана. */
export function readHealth(db: Db): Record<string, { status: string; message: string | null }> {
  const rows = db.prepare('SELECT stack, status, message FROM health_state').all() as { stack: string; status: string; message: string | null }[];
  return Object.fromEntries(rows.map((r) => [r.stack, { status: r.status, message: r.message }]));
}

/** Стеки, у которых изменение конфигурации, запись файлов, запуск или перезагрузка начались, но успешно не закончились. */
export function readUnfinished(db: Db): string[] {
  return (db.prepare('SELECT stack FROM unfinished_stacks').all() as { stack: string }[]).map((r) => r.stack);
}

const PUTS_IN_WORK = new Set(['stack.update', 'file.write', 'stack.deploy', 'reload']);

function writeHealth(db: Db, stack: string, status: 'ok' | 'degraded' | 'fail' | 'unknown', message?: string): void {
  db.prepare(
    'INSERT INTO health_state (stack, status, message, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(stack) DO UPDATE SET status = excluded.status, message = excluded.message, updated_at = excluded.updated_at',
  ).run(stack, status, message ?? null, new Date().toISOString());
}

const isHealth = (s: Step) => s.kind === 'hook' && s.data?.hook === 'health';

/** Создаёт секретную Variable или обновляет значение, если она уже есть (повтор хука безопасен). */
export async function saveVariable(client: StackApi, name: string, value: string): Promise<void> {
  const have = await client.getVariable(name).then(() => true, (e: unknown) => (missingVariable(e) ? false : Promise.reject(e)));
  if (have) await client.updateVariableValue({ name, value });
  else await client.createVariable({ name, value, is_secret: true });
}

/** Идёт применение черновика (/api/apply): обновление модуля в это время не начинается, и наоборот. */
export const applyLock = { running: false };

export async function runApply(d: ApplyDeps): Promise<'succeeded' | 'failed' | 'unknown'> {
  const { db, client, registry, plan } = d;
  const produced = new Map<string, string>(); // значения секретов от install, только в памяти
  // все значения секретов, известные процедуре; в тексты ошибок, события, журнал они не попадают
  const known = new Set<string>();
  const scrub = (t: string) => [...known].reduce((acc, v) => (v ? acc.split(v).join('***') : acc), t);
  const emit = (e: ApplyEvent) =>
    d.emit(e.type === 'step' && e.message ? { ...e, message: scrub(e.message) } : e.type === 'done' && e.error ? { ...e, error: scrub(e.error) } : e);
  // записанные в этой процедуре файлы с прежним содержимым (null: файла не было)
  const written: { stack: string; path: string; previous: string | null; contents: string }[] = [];
  let status: 'succeeded' | 'failed' | 'unknown' = 'succeeded';
  let error: string | undefined;
  let softFail = false;
  // смена ingress: прежняя конфигурация стека из GetStack до DestroyStack (для отката)
  const switched = new Map<string, object>();
  // стеки, для которых прежний ingress уже возвращён
  const restored = new Set<string>();
  // стеки, у которых новый ingress уже деплоился (до этого DestroyStack нового проекта может не пройти: compose-файла ещё нет)
  const deployedNew = new Set<string>();
  // шаги, чей перезапуск уже выполнен: повтор отклонённого деплоя не перезапускает службу снова
  const restarted = new Set<string>();

  /**
   * Core ждёт сообщения агента около 10 с, а занятый сервер молчит дольше; операция при этом идёт и заканчивается.
   * compose up, down и restart повторять безопасно: ждём и просим снова. После тайм-аута отказ повтора ничего не говорит о первом
   * запуске (Komodo мог ответить «занято»), поэтому исход неизвестен: иначе откат вернул бы старые файлы под работающим новым стеком.
   * definite: смена ingress. Сайты лежат, поэтому определённый отказ последнего повтора остаётся отказом и ведёт к возврату прежнего.
   */
  const retryLate = async (op: () => ReturnType<StackApi['deployStack']>, onRetry?: () => void, definite = false): Promise<void> => {
    let late = false;
    for (let n = 0; ; n++) {
      try {
        await client.waitUpdate(await op(), d.poll);
        return;
      } catch (e) {
        late ||= e instanceof UpdateFailedError && e.timedOut;
        if (!late || (definite && n === LATE_RETRIES && !isUnknownOutcome(e))) throw e;
        if (n === LATE_RETRIES) throw new Error(`сервер не отвечал Komodo вовремя, повторов: ${n}, исход неизвестен. ${msg(e)}`, { cause: e });
        onRetry?.();
        await new Promise((r) => setTimeout(r, 20 * (d.poll?.intervalMs ?? 1000)));
      }
    }
  };

  /** Откат смены ingress: destroy нового, прежняя конфигурация, deploy прежнего. Сбой посреди отката: обычный Error = unknown. */
  const restoreIngress = async (stack: string, reason: string): Promise<void> => {
    let unstopped: unknown;
    try {
      try {
        await whenConnected(() => retryLate(() => client.destroyStack(stack)), d.poll?.intervalMs);
      } catch (e) {
        // новый ingress мог остаться на 80/443: прежний всё равно запускаем (сайты лежат), но «возвращён» было бы неправдой
        if (deployedNew.has(stack) || isUnknownOutcome(e)) unstopped = e;
      }
      await client.updateStack(stack, switched.get(stack) as never);
      await whenConnected(() => retryLate(() => client.deployStack(stack)), d.poll?.intervalMs);
    } catch (e) {
      throw new Error(`${reason}, откат на прежний ingress не завершён: ${msg(e)}`, { cause: e });
    }
    if (unstopped) throw new Error(`${reason}. Прежний ingress запущен, но остановка нового не подтверждена: ${msg(unstopped)}`, { cause: unstopped });
    restored.add(stack);
  };

  /**
   * Агенты Komodo держат соединение с ядром через ingress контроллера: после его смены они переподключаются,
   * и команда на другой сервер в это время падает «Server is unreachable». Ждём все серверы топологии
   * в состоянии Ok два опроса подряд; не дождались: сбой смены, обычный откат.
   */
  /** Серверы, чьи агенты были в сети перед сменой ingress контроллера: ждём только их (выключенная нода смену не откатывает). */
  let agentsBefore = new Set<string>();
  const waitAgents = async (): Promise<void> => {
    const want = agentsBefore;
    if (!want.size) return;
    let down: string[] = [...want];
    for (let i = 0, okInRow = 0; i < CHECK_ATTEMPTS && okInRow < 2; i++) {
      await new Promise((r) => setTimeout(r, d.poll?.intervalMs ?? 3000));
      down = (await client.listServers()).filter((x) => want.has(x.name) && x.info?.state !== 'Ok').map((x) => x.name);
      okInRow = down.length ? 0 : okInRow + 1;
      if (okInRow === 2) return;
    }
    throw new PlanError(`После смены ingress контроллера агенты Komodo не переподключились: ${down.join(', ') || 'состояние не подтверждено'}`);
  };

  /** После деплоя нового ingress: каждый домен сайтов сервера отвечает по HTTPS (контроллер: 127.0.0.1, Orbit в сети хоста; иначе адрес сервера); иначе откат. */
  const verifySwitch = async (s: Step, rollbackOnFail = true): Promise<string | undefined> => {
    const domains = buildContext(d.topology, registry, s.server, 'ingress').ingress?.sites.map((x) => x.domain) ?? [];
    const server = d.topology.servers.find((x) => x.id === s.server);
    const address = server?.roles.includes('controller') ? '127.0.0.1' : server?.address;
    const probe = d.probeSite ?? probeSite;
    let silent: string[] = domains;
    for (let i = 0; address && i < CHECK_ATTEMPTS && silent.length; i++) {
      if (i) await new Promise((r) => setTimeout(r, d.poll?.intervalMs ?? 3000));
      const next: string[] = [];
      for (const dom of silent) if (!(await probe(address, dom))) next.push(dom);
      silent = next;
    }
    if (silent.length && !address) silent = [`адрес сервера ${s.server} не задан, проверить сайты нельзя`];
    if (!silent.length) {
      if (!server?.roles.includes('controller')) return;
      try {
        await waitAgents();
      } catch (e) {
        // повтор: какие серверы были выключены до смены, уже не узнать; отказ зациклил бы опасный деплой ingress
        if (rollbackOnFail || !(e instanceof PlanError)) throw e;
        return msg(e);
      }
      return;
    }
    // повтор после прерванной смены: прежней конфигурации уже нет, откатывать некуда
    if (!rollbackOnFail) throw new PlanError(`Сайты не отвечают после смены ingress (${silent.join(', ')}); прежней конфигурации нет, проверьте новый ingress на сервере и повторите применение`);
    await restoreIngress(s.stack, `Сайты не отвечают после смены ingress (${silent.join(', ')})`);
    throw new PlanError(`Сайты не отвечают после смены ingress (${silent.join(', ')}); прежний ingress возвращён`);
  };

  const writtenOf = (s: Step) => ({ stack: s.stack, path: s.data!.path as string, previous: (s.data!.previous as string | null) ?? null, contents: s.data!.contents as string });
  let roleSecretsDone = false;
  let flushedRotated = false;
  const deployedOk = new Set<string>();
  // сеанс администратора: секреты, выпущенные хуками в фоне, переносятся из файла роли в Variables; пометки снимаются после успеха
  const syncRoles = async (secretsDir: string) => {
    const synced: Rotated[] = [];
    const hidden = await syncRoleSecrets({ client, registry, topology: d.topology, secretsDir, rotated: readRotated(db), save: (n, v) => saveVariable(client, n, v), onSynced: (r) => synced.push(r) });
    clearRotated(db, synced);
    return hidden;
  };
  // принятие и снятие: контейнеры проектов до первого шага процедуры, сверяются после каждого своего шага
  let snapshots: Map<string, Snapshot | null> | undefined;
  const takeSnapshots = async (): Promise<void> => {
    const out = new Map<string, Snapshot | null>();
    try {
      const mine = plan.steps.filter((y) => y.kind === 'stack.adopt' || y.kind === 'stack.release');
      const servers = mine.length ? new Set((await client.listServers()).map((x) => x.name)) : new Set<string>();
      // сервер удалён из Komodo: снять с управления всё равно нужно, иначе не прошло бы ни одно применение
      for (const x of mine) if (x.kind === 'stack.release' && !servers.has(x.server)) out.set(x.stack, null); else out.set(x.stack, await snapshotProject(d, x.server, x.data!.project as string));
    } catch (e) {
      throw new PlanError(`Ничего не изменено: ${msg(e)}`);
    }
    snapshots = out;
  };
  const exec = async (s: Step): Promise<string | undefined> => {
    if (!snapshots) await takeSnapshots();
    const data = s.data ?? {};
    const wait = (u: Parameters<StackApi['waitUpdate']>[0]) => client.waitUpdate(u, d.poll);
    const onRetry = () => emit({ type: 'step', id: s.id, summary: s.summary, state: 'start', message: 'Сервер занят и не ответил Komodo вовремя, повторяю' });
    // второй рубеж после плана: стек чужой установки этими шагами не меняется никогда
    if (['stack.create', 'stack.update', 'stack.deploy', 'stack.remove', 'file.write', 'ingress.switch', 'reload'].includes(s.kind) && readAdoptedStacks(db).some((x) => !x.released && (x.stack === s.stack || (data.config && sameInstall(x, s.server, data.config))))) throw new PlanError(`Стек ${s.stack} принадлежит принятой установке: шаг ${s.kind} для него запрещён`);
    switch (s.kind) {
      case 'stack.adopt':
        await applyAdopt(d, s, snapshots!.get(s.stack)!);
        fillBaseline(db, d.topology, s.stack);
        return;
      case 'stack.release':
        return await applyRelease(d, s, snapshots!.get(s.stack) ?? null).then((note) => (dropBaseline(db, d.topology, s.stack, s.server), note));
      case 'variable.create': {
        const value = produced.get(data.name as string);
        if (value === undefined) throw new PlanError(`Хук install не вернул значение секрета ${String(data.secret)} (нужна роль с хуком install)`);
        known.add(value);
        await client.createVariable({ name: data.name as string, value, is_secret: true });
        return;
      }
      case 'stack.create':
        await client.createStack(s.stack, data.config as never);
        return;
      case 'stack.update':
        await client.updateStack(s.stack, data.config as never);
        return;
      case 'file.write':
        await wait(await client.writeStackFileContents({ stack: s.stack, file_path: data.path as string, contents: data.contents as string }));
        written.push(writtenOf(s));
        return;
      case 'ingress.switch': {
        // проверить сайты после смены можно только по адресу сервера: без него отказ до остановки старого ingress
        const srv = d.topology.servers.find((x) => x.id === s.server);
        const onController = !!srv?.roles.includes('controller');
        if (!onController && !srv?.address) throw new PlanError(`У сервера ${s.server} не задан адрес: после смены ingress сайты не проверить. Укажите адрес на странице сервера`);
        if (onController) {
          const inTopology = new Set(d.topology.servers.map((x) => x.id));
          let list: Awaited<ReturnType<StackApi['listServers']>>;
          try {
            list = await client.listServers();
          } catch (e) {
            throw new PlanError(`Не удалось получить состояние серверов перед сменой ingress контроллера (ничего не изменено): ${msg(e)}`);
          }
          if (!switched.has(s.stack)) agentsBefore = new Set(list.filter((x) => x.info?.state === 'Ok' && inTopology.has(x.name)).map((x) => x.name));
        }
        // без образа нового ingress сайты лежали бы всё время скачивания, а при недоступном реестре до отката
        for (const image of (data.images ?? []) as string[]) {
          const got = await client.executeTerminal(s.server, `bash -c ${q(pullLines(image).join('\n'))}`, undefined, PULL_TIMEOUT_MS);
          if (got.exitCode !== 0) throw new PlanError(`Образ нового ingress не скачан (ничего не изменено): ${got.lines.slice(-3).join(' ')}`);
        }
        // файлы и тома старого проекта остаются на сервере: DestroyStack освобождает 80/443
        if (!switched.has(s.stack)) switched.set(s.stack, (await client.getStack(s.stack)).config); // повтор шага не должен запомнить новую
        await retryLate(() => client.destroyStack(s.stack), onRetry, true);
        await client.updateStack(s.stack, data.config as never);
        return;
      }
      case 'stack.deploy':
        // перезапуск до деплоя: деплой обновляет deployed_contents, и после обрыва между ними план перезапуск бы потерял
        if (data.restart && !restarted.has(s.id)) await retryLate(() => client.restartStack(s.stack, data.restart as string[]), onRetry);
        restarted.add(s.id);
        if (switched.has(s.stack)) deployedNew.add(s.stack); // до деплоя: сорванный по тайм-ауту мог поднять контейнер
        await retryLate(() => client.deployStack(s.stack), onRetry, switched.has(s.stack));
        db.prepare('DELETE FROM pending_redeploy WHERE stack = ?').run(s.stack); // передеплой после смены Variables выполнен
        if (switched.has(s.stack)) {
          await verifySwitch(s);
        }
        else if (data.verify) {
          // повтор прерванной смены: старый ingress снесён, агенты переподключаются; ждём все серверы топологии, без отката
          agentsBefore = new Set(d.topology.servers.map((x) => x.id));
          return await verifySwitch(s, false);
        }
        return;
      case 'reload': {
        const r = await client.executeTerminal(s.server, reloadCommand(data as never));
        if (r.exitCode === null) throw new Error(`Перезагрузка ${String(data.service ?? 'скрипт')}: код выхода не получен`); // исход неизвестен
        if (r.exitCode !== 0) throw new PlanError(`Перезагрузка ${String(data.service ?? 'скрипт')} не удалась (код ${r.exitCode}): ${r.lines.slice(-3).join(' ')}`);
        return;
      }
      case 'firewall.apply':
        await applyFirewall({ client, registry, topology: d.topology, confirm: d.firewallConfirm, note: (message) => emit({ type: 'step', id: s.id, summary: s.summary, state: 'start', message }) }, s);
        noteFirewall(db, d.topology, s.server, null);
        // Момент после фактического применения правил: результаты Gatus старше него (при прежних правилах) для проверки снаружи не годятся.
        // +30 с запаса: часы точки (время результата Gatus) и контроллера могут расходиться, а результат прежних правил не должен пройти как новый.
        db.prepare('INSERT INTO firewall_apply (server, started_at) VALUES (?, ?) ON CONFLICT (server) DO UPDATE SET started_at = excluded.started_at').run(s.server, new Date(Date.now() + 30_000).toISOString());
        // проверка снаружи исход шага не меняет
        try {
          const seen = await collectFirewall({ client, registry, topology: d.topology, hookOptions: d.hookOptions, fresh: d.secretsDir ? { db, secretsDir: d.secretsDir } : undefined }, [s.server]);
          noteFirewall(db, d.topology, s.server, seen[s.server]?.state ?? null);
          await runCheck({ db, client, registry, topology: d.topology }, seen);
        } catch {
          // результат прошлой проверки остаётся, экран покажет его время
        }
        return;
      case 'monitoring.secrets':
        if (!d.monitoring) throw new PlanError('Данные мониторинга не переданы в применение');
        (await applyMonitoringSecrets(s, { db, client, info: d.monitoring, save: (n, v) => saveVariable(client, n, v) })).forEach((v) => known.add(v));
        return;
      case 'monitoring.role-secrets':
        if (!d.secretsDir) throw new PlanError('Каталог секретов контроллера не задан');
        (await syncRoles(d.secretsDir)).forEach((v) => known.add(v));
        roleSecretsDone = true;
        return;
      case 'backup.token':
        if (!d.secretsDir) throw new PlanError('Каталог секретов контроллера не задан');
        (await applyBackupToken(s, { db, client, secretsDir: d.secretsDir, save: (n, v) => saveVariable(client, n, v) })).forEach((v) => known.add(v));
        return;
      case 'service.permissions':
        await applyServicePermissions(s, client);
        return;
      case 'monitoring.alerter':
        await applyAlerter(s, client);
        return;
      case 'monitoring.limits':
        await applyLimits(s, client);
        return;
      case 'stack.remove':
        // сервер удалён из Komodo: стек отвязан, останавливать нечего, а destroy Core отклоняет
        if ((await client.getStack(s.stack)).config.server_id !== '') await wait(await client.destroyStack(s.stack));
        await client.deleteStack(s.stack);
        return;
      case 'hook': {
        if (data.revoke) {
          const waiting = revokeWaits(db, registry, d.topology, data.variable as string, deployedOk);
          if (waiting) return `Прежний ключ пока не отозван: ${waiting}. Отзыв вернётся в следующем плане`;
        }
        const moduleId = data.module as string;
        const role = data.role as string;
        const file = join(registry.dirOf(moduleId), registry.get(moduleId)!.hooks![data.hook as HookName]!);
        // хук remove работает с ролью, которой уже нет в черновике: контекст из применённой топологии
        const topo = data.applied ? d.applied! : d.topology;
        const server = (data.server as string | undefined) ?? s.server;
        // токен, выпущенный фоном, действует только в файле роли: до хуков переносим его в Variable, иначе wire увидит отозванный токен и выпустит лишний
        if (d.secretsDir && !d.roleSecretsDir && !flushedRotated) {
          flushedRotated = true;
          if (readRotated(db).length) (await syncRoles(d.secretsDir)).forEach((v) => known.add(v));
        }
        const roleSecrets = await loadRoleSecrets(client, registry, moduleId, role, d.roleSecretsDir ? { secretsDir: d.roleSecretsDir, server } : undefined).catch((e: unknown) => {
          throw new PlanError(`Секреты роли ${role} (${moduleId}) не прочитаны, хук ${String(data.hook)} не запускался: ${msg(e)}`);
        });
        Object.values(roleSecrets).forEach((v) => known.add(v));
        const out: HookOutput = await runHook(
          file,
          {
            hook: data.hook as string,
            module: moduleId,
            role,
            server,
            context: buildContext(topo, registry, server, role),
            secrets: roleSecrets,
            // хук grant работает на роли-поставщике, потребитель передаётся отдельно
            ...(data.hook === 'grant' ? { grant: {
              capability: data.capability as string, scopes: data.scopes as string[], consumer: data.consumer as never, secret: data.secret as string,
              // только модулям с grant_rotation: перевыпуск и uuid, которые можно отозвать
              ...(data.rotate ? { rotate: { action: data.revoke ? 'revoke' as const : 'issue' as const, id: data.rotate as string } } : {}),
              ...(registry.get(moduleId)!.grant_rotation && (data.revoke || !data.rotate) ? tokenCleanup(db, data.variable as string, data.revoke ? 'rest' : 'all') : {}),
            } } : {}),
          },
          hookRunOptions(registry.get(moduleId)!, d.hookOptions),
        );
        Object.values(out.secrets ?? {}).forEach((v) => known.add(v));
        if (out.secret) known.add(out.secret);
        if (out.status === 'fail') throw new HookError(`Хук ${String(data.hook)} (${moduleId}): ${out.message ?? 'отказ'}`);
        let foreign = false;
        if (data.revoke) {
          const variable = data.variable as string;
          tokenRevoked(db, variable, out.revoked);
          writeRegrant(db, readRegrant(db).filter((x) => x.variable !== variable));
          foreign = tokenReplaced(db, variable);
          noteRotated(db, variable, d.author, foreign ? FOREIGN_TOKEN : undefined);
        } else if (data.hook === 'grant') {
          if (!out.secret) throw new HookError(`Хук grant (${moduleId}) не вернул secret`);
          const variable = data.variable as string;
          const tracked = registry.get(moduleId)!.grant_rotation;
          // прежнее значение есть, а его uuid неизвестен: ввёл администратор или выпустил другой контроллер
          const unknown = tracked && !readTokens(db)[variable]?.current && (!!data.rotate || (await client.getVariable(variable).then(() => true, () => false)));
          if (unknown && data.rotate) tokenForeignPending(db, variable);
          tokenIssued(db, variable, out.token, out.also);
          await saveVariable(client, variable, out.secret); // сразу: повтор хука выпустил бы второй токен
          tokenCurrent(db, variable, out.token);
          if (tracked && !data.rotate) {
            tokenRevoked(db, variable, out.revoked);
            // напоминание о чужом токене снимает только перевыпуск кнопкой: обычный grant его лишь ставит
            if (unknown || readTokens(db)[variable]?.foreignPending) foreign = tokenReplaced(db, variable, true);
          }
          // перевыпуск после восстановления: ключ записан, осталось перезапустить потребителей (повторный grant выпустил бы лишний токен)
          const marks = readRegrant(db);
          if (marks.some((x) => x.variable === data.variable)) writeRegrant(db, marks.map((x) => (x.variable === data.variable ? { ...x, phase: 'deploy' as const } : x)));
        }
        const stack = registry.get(moduleId)!.roles[role].stack;
        for (const [k, v] of Object.entries(out.secrets ?? {})) {
          const token = out.tokens?.[k];
          if (token) tokenIssued(db, variableName(moduleId, k), token);
          if (stack?.secrets?.includes(k)) {
            if (!produced.has(variableName(moduleId, k))) {
              produced.set(variableName(moduleId, k), v); // запишет variable.create
              if (token) tokenCurrent(db, variableName(moduleId, k), token);
            }
          }
          // hook_secrets (например, токен, выпущенный в wire) нельзя отложить до variable.create: сохраняем сразу
          else if (stack?.hook_secrets?.includes(k)) {
            const r = registry.get(moduleId)!.roles[role];
            // фон (автообновление): Variable не пишем (права служебного ключа на запись не проверены), значение идёт в файл роли и помечается для плана администратора
            if (d.roleSecretsDir && [...(r.update_secrets ?? []), ...(r.checks_secrets ?? [])].includes(k)) await recordRotation(db, d.roleSecretsDir, { server, module: moduleId, role, key: k }, v);
            else await saveVariable(client, variableName(moduleId, k), v);
            if (token) tokenCurrent(db, variableName(moduleId, k), token);
          }
        }
        if (foreign) return FOREIGN_TOKEN;
        return out.status === 'degraded' || data.hook === 'adopt' ? out.message : undefined;
      }
    }
  };

  // учёт стеков Orbit: после каждого подтверждённого create/remove, а не в конце процедуры
  const track = (s: Step) => {
    if (s.kind === 'stack.create') writeOrbitStacks(db, d.author, [...readOrbitStacks(db), s.stack]);
    if (s.kind === 'stack.remove') writeOrbitStacks(db, d.author, readOrbitStacks(db).filter((n) => n !== s.stack));
  };

  /** После отказа проверки конфигурации (или deploy) возвращает файлы стека к содержимому из плана; новые файлы остаются. */
  const rollback = async (stack: string): Promise<string> => {
    const mine = written.filter((w) => w.stack === stack);
    const restored: string[] = [];
    const failedBack: string[] = [];
    // сверка: если файл на сервере уже другой (правка мимо Orbit), откат его не затрёт
    let remote: { path: string; contents: string }[] | undefined;
    let dir = '';
    try {
      const have = await client.getStack(stack);
      remote = have.info?.remote_contents ?? undefined;
      dir = have.config.run_directory ?? '';
    } catch {
      // текущее содержимое не прочитано: ниже файлы не перезаписываются
    }
    const foreign: string[] = [];
    for (const w of mine.filter((x) => x.previous !== null).reverse()) {
      const cur = remote?.find((c) => c.path === w.path || c.path === posix.join(dir, w.path))?.contents;
      if (cur !== w.contents) {
        foreign.push(w.path);
        continue;
      }
      try {
        await whenConnected(async () => client.waitUpdate(await client.writeStackFileContents({ stack, file_path: w.path, contents: w.previous! }), d.poll), failedBack.length ? 0 : d.poll?.intervalMs);
        restored.push(w.path);
      } catch {
        failedBack.push(w.path);
      }
    }
    const fresh = mine.filter((x) => x.previous === null).map((x) => x.path);
    return [
      restored.length ? `Возвращено прежнее содержимое: ${restored.join(', ')}.` : '',
      foreign.length ? `НЕ возвращено (на сервере другое содержимое или оно не прочитано, файл не перезаписан): ${foreign.join(', ')}.` : '',
      failedBack.length ? `НЕ удалось вернуть: ${failedBack.join(', ')}, проверьте файлы на сервере.` : '',
      fresh.length ? `Новые файлы оставлены на диске (удаление файла через Komodo не проверено): ${fresh.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join(' ');
  };

  // до цикла: если Orbit упадёт между deploy и проверкой, прошлое «ok» не должно остаться
  for (const s of plan.steps) if (isHealth(s)) writeHealth(db, s.stack, 'unknown', 'проверка не завершена');

  // стеки, у которых повтор wire отказал: успешный health выдал бы несвязанную роль за «ok»
  const wireFailed = new Set<string>();
  /** Последний шаг, менявший стек, выполнен: пометка о незавершённом больше не нужна. */
  const settle = (i: number, s: Step) => {
    if (PUTS_IN_WORK.has(s.kind) && !plan.steps.slice(i + 1).some((x) => x.stack === s.stack && PUTS_IN_WORK.has(x.kind))) db.prepare('DELETE FROM unfinished_stacks WHERE stack = ?').run(s.stack);
  };
  for (const [i, s] of plan.steps.entries()) {
    emit({ type: 'step', id: s.id, summary: s.summary, state: 'start' });
    if (isHealth(s) && wireFailed.has(s.stack)) {
      writeHealth(db, s.stack, 'fail', 'хук wire не выполнен, проверка пропущена');
      emit({ type: 'step', id: s.id, summary: s.summary, state: 'error', message: 'пропущено: хук wire не выполнен' });
      continue;
    }
    // до выполнения: если Orbit упадёт посреди шага, пометка останется
    if (PUTS_IN_WORK.has(s.kind)) db.prepare('INSERT OR IGNORE INTO unfinished_stacks (stack) VALUES (?)').run(s.stack);
    try {
      const note = await whenConnected(() => exec(s), d.poll?.intervalMs, () => emit({ type: 'step', id: s.id, summary: s.summary, state: 'start', message: 'Агент сервера переподключается к Komodo, повторяю' }));
      // только принудительный деплой перезапускает контейнер с новым значением Variable; обычный деплой пометку regrant не снимает
      if (s.kind === 'stack.deploy' && s.data?.force) deployedOk.add(s.stack);
      track(s);
      settle(i, s);
      if (isHealth(s)) writeHealth(db, s.stack, note ? 'degraded' : 'ok', note ? scrub(String(note)) : undefined);
      emit({ type: 'step', id: s.id, summary: s.summary, state: 'done', ...(note ? { message: String(note) } : {}) });
    } catch (e) {
      let unknown = isUnknownOutcome(e) || e instanceof HookUnknownError;
      if (e instanceof HookError || e instanceof PlanError) unknown = false;
      // сверка: запрос мог примениться, хотя ответа нет; если шага в свежем плане уже нет, он выполнен
      if (unknown && (RECONCILABLE.has(s.kind) || (s.kind === 'hook' && s.data?.hook === 'grant'))) {
        try {
          const fresh = await d.replan();
          // шаг сервера, который сейчас недоступен, в свежем плане отфильтрован: это не «применено»
          if (!fresh.steps.some((x) => x.id === s.id) && (CORE_ONLY.has(s.kind) || !fresh.skipped_servers?.includes(s.server))) {
            track(s);
            settle(i, s);
            if (s.kind === 'file.write') written.push(writtenOf(s)); // подтверждено сверкой: откат должен знать и об этой записи
            emit({ type: 'step', id: s.id, summary: s.summary, state: 'done', message: 'ответа не было, сверкой подтверждено, что применено' });
            continue;
          }
        } catch {
          // сверка не удалась: остаётся «неизвестно»
        }
      }
      if (isHealth(s)) writeHealth(db, s.stack, e instanceof HookError ? 'fail' : 'unknown', scrub(msg(e)));
      // повтор health уже применённой роли не блокирует остальные шаги: итог failed, но процедура доходит до конца
      const soft = Boolean(s.data?.retry) && !unknown;
      if (!soft) status = unknown ? 'unknown' : 'failed';
      let text = msg(e);
      // смена ingress: старый уже уничтожен, при определённом сбое записи файлов или deploy нового возвращаем прежний
      if (!unknown && switched.has(s.stack) && !restored.has(s.stack) && (s.kind === 'ingress.switch' || s.kind === 'file.write' || s.kind === 'stack.deploy')) {
        try {
          await restoreIngress(s.stack, text);
          text += ' Прежний ingress возвращён.';
        } catch (re) {
          status = 'unknown';
          text = msg(re);
        }
      }
      if (!unknown && !switched.has(s.stack) && !s.data?.verify && (s.kind === 'reload' || s.kind === 'stack.deploy' || s.kind === 'file.write')) {
        const back = await rollback(s.stack);
        if (back) text += ` ${back}`;
      }
      const line = scrub(`${s.id}: ${text}`);
      emit({ type: 'step', id: s.id, summary: s.summary, state: 'error', message: text });
      if (soft) {
        softFail = true;
        if (s.data?.hook === 'wire') wireFailed.add(s.stack);
        error = error ? `${error}; ${line}` : line;
        continue;
      }
      error = error ? `${error}; ${line}` : line; // после мягкого отказа его текст не теряется
      break;
    }
  }

  // перевыпуск после восстановления панели: пометка снимается, когда стеки всех потребителей Variable передеплоены (сбой, неизвестный исход, недоступный сервер оставляют её)
  const marks = readRegrant(db);
  if (marks.length) {
    const all = placedRoles(d.topology, registry);
    const left = marks.flatMap((m) => {
      const stacks = consumerStacks(all, m.variable);
      if (!stacks.length) return []; // потребителей больше нет: пометка не нужна
      if (m.phase !== 'deploy' || !stacks.every((n) => deployedOk.has(n))) return [m];
      return m.rotate ? [{ ...m, phase: 'revoke' as const }] : []; // перевыпуск кнопкой ждёт отзыва прежнего ключа
    });
    writeRegrant(db, left);
  }

  // новый секрет приёмника Gatus: все стеки точек передеплоены, прежний перестаёт приниматься. Решает только применение администратора
  if (!d.roleSecretsDir && d.recordApplied !== false && readHookRotation(db) === 'deploy') {
    const pending = new Set((db.prepare('SELECT stack FROM pending_redeploy').all() as { stack: string }[]).map((r) => r.stack));
    const hook = gatusHook(registry, d.topology);
    if (!hook || !hook.stacks.some((n) => pending.has(n))) {
      dropPreviousHookSecrets(db, 'gatus');
      writeHookRotation(db, null);
      if (hook) noteRotated(db, hook.variable, d.author);
    }
  }

  const record = d.recordApplied !== false;
  if (status === 'succeeded' && record) {
    // роли нет в топологии: запись о проверке не нужна
    const names = orbitStackNames(d.topology, null, registry);
    for (const r of db.prepare('SELECT stack FROM health_state').all() as { stack: string }[]) {
      if (!names.includes(r.stack)) db.prepare('DELETE FROM health_state WHERE stack = ?').run(r.stack);
    }
    // прежде всего фиксируем применённое состояние: оно нужно следующему плану
    const next = appliedAfter(d.topology, d.applied, plan.skipped_servers ?? [], registry);
    const [was, now] = maskDeadman(d.applied, next);
    const before = was ? JSON.stringify(was, null, 2) : '';
    const after = JSON.stringify(now, null, 2);
    writeDraft(db, 'applied', next, d.author);
    addRevision(db, d.author, `Применено: шагов ${plan.steps.length}${softFail ? `; проверка не пройдена: ${error}` : ''}`, { topology: scrub(unifiedDiff(before, after, 'применено', 'черновик')), steps: plan.steps.map((s) => s.id) }, { topology: next, versions: effectiveVersions(db, registry) });
  }
  // каталог проверок меняется только вместе с файлами Gatus: после полного успеха процедуры
  // monitoring === null: мониторинга в топологии нет (точек нет), строки gatus убираются; undefined: применение без мониторинга (тесты)
  if (status === 'succeeded' && d.monitoring !== undefined) syncChecks(db, d.monitoring?.catalog.checks ?? []);
  if (status === 'succeeded' && d.secretsDir && !roleSecretsDone) {
    try {
      (await syncRoles(d.secretsDir)).forEach((v) => known.add(v));
    } catch (e) {
      // применение выполнено, но фоновые проверки без секретов будут пропускаться: статус failed с понятной причиной
      softFail = true;
      const line = scrub(`Секреты ролей для фоновых проверок не записаны: ${msg(e)}`);
      error = error ? `${error}; ${line}` : line;
    }
  }
  if (softFail && status === 'succeeded') status = 'failed';
  let message: string | undefined;
  if (d.removeServer && status === 'succeeded') {
    const step = { type: 'step' as const, id: `${d.removeServer.name}:server.remove`, summary: `Отключить сервер ${d.removeServer.name} от Orbit` };
    emit({ ...step, state: 'start' });
    try {
      await d.removeServer.run();
      message = d.removeServer.done;
      emit({ ...step, state: 'done', message });
    } catch (e) {
      status = isUnknownOutcome(e) ? 'unknown' : 'failed';
      const why = needsRelogin(e) ? RELOGIN : scrub(msg(e));
      error = `План выполнен, но сервер ${d.removeServer.name} не отключён. ${needsRelogin(e) ? why : `Повторите «Убрать сервер». Причина: ${why}`}`;
      emit({ ...step, state: 'error', message: why });
    }
  }
  // unknown: повторное применение пересчитает план, это и есть сверка
  finishProcedure(db, d.procedure, status, error);
  if (status === 'succeeded' && record && plan.steps.length) {
    enqueue(db, 'config.applied', { steps: plan.steps.map((s) => ({ server: s.server, stack: s.stack, summary: s.summary.replace(` (стек ${s.stack})`, ''), ...(s.kind === 'file.write' ? { file: s.id.slice(`${s.stack}:file.write:`.length) } : {}) })) });
  }
  emit({ type: 'done', status, ...(error ? { error } : {}), ...(message ? { message } : {}) });
  return status;
}
