// План: желаемое состояние (рендер черновика) против применённого и фактического состояния Komodo.
// План нигде не хранится: считается по запросу, подтверждение передаёт его хеш.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { KomodoStack, StackApi, StackConfig } from '../komodo/client.ts';
import type { ModuleRegistry, RoleSpec } from '../modules/registry.ts';
import { capabilityProvider, grantNeeds, grantScopes, placedRoles, variableName } from '../render/context.ts';
import { renderTopology, type ImagePin, type RenderedStack } from '../render/render.ts';
import { adminSecretNames, markerRevs, maskDeadman } from '../topology/secrets.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { adoptedStacks, adoptionSteps, type AdoptedStack, type DiscoveredServer } from '../adoption/stacks.ts';
import { firewallStep } from '../firewall/step.ts';
import type { FirewallInfo } from '../firewall/observe.ts';
import type { BackupTokenInfo } from '../backup/token.ts';
import type { MonitoringInfo } from '../monitoring/collect.ts';
import { monitoringSteps, roleSecretsStep } from '../monitoring/step.ts';
import type { Regrant } from '../monitoring/role-secrets.ts';
import { servicePermissionsStep, type ServicePermissions } from './service-permissions.ts';
import { unifiedDiff } from './diff.ts';
import { checkPlan, type LostSecret } from './checks.ts';
import type { AdoptedPin } from '../adoption/stacks.ts';

export type StepKind = 'variable.create' | 'stack.create' | 'stack.update' | 'file.write' | 'ingress.switch' | 'stack.deploy' | 'reload' | 'hook' | 'stack.remove' | 'stack.adopt' | 'stack.release' | 'firewall.apply' | 'monitoring.secrets' | 'monitoring.alerter' | 'monitoring.role-secrets' | 'monitoring.limits' | 'service.permissions' | 'backup.token' | 'topology.save';

/** Шаги без обращения к серверу (только API Komodo и БД Orbit): недоступный сервер им не мешает. */
export const CORE_ONLY = new Set<StepKind>(['topology.save', 'service.permissions', 'monitoring.role-secrets', 'monitoring.limits']);

export interface Step {
  /** Детерминированный: `<стек>:<вид>[:<уточнение>]`. */
  id: string;
  server: string;
  stack: string;
  kind: StepKind;
  /** Описание для человека. */
  summary: string;
  diff?: string;
  /** Что перезапустится (имя стека целиком или сервисы). */
  restarts: string[];
  dangerous: boolean;
  /** Параметры для применения; секретных значений нет. */
  data?: Record<string, unknown>;
}

export interface Plan {
  steps: Step[];
  hash: string;
  /** Замечания к плану (например, пропущенный шаг файрвола); в хеш не входят. */
  warnings?: string[];
  /** Серверы, шаги которых отброшены как недоступные; apply не переносит их в applied. В хеш не входит. */
  skipped_servers?: string[];
}

/** Фактическое состояние Komodo для плана: стеки Orbit (по имени) и имена Variables. */
export interface KomodoState {
  stacks: Record<string, KomodoStack>;
  variables: string[];
}

export interface PlanInput {
  topology: Topology;
  /** Последняя применённая топология; null при первом развёртывании. */
  applied: Topology | null;
  registry: ModuleRegistry;
  /** Серверы, которые Komodo не видит (имя → состояние): их шаги не планируются, план остальных идёт. */
  unreachable?: Record<string, string>;
  komodo: KomodoState;
  /** Стеки, созданные Orbit, но ещё не попавшие в applied (частичное применение). */
  orbitStacks?: string[];
  /** Стеки, созданные Orbit при принятии установок. */
  adoptedStacks?: AdoptedStack[];
  /** Принятые стеки, версию которых закрепил Orbit (файл закрепления входит в file_paths). */
  adoptedPins?: Record<string, AdoptedPin>;
  /** Имена и id серверов Komodo; нет: наличие серверов не проверяется. */
  servers?: string[];
  /** Существующие тома ролей с data по серверам (collectVolumes); null: не прочитаны. */
  volumes?: Record<string, Set<string> | null>;
  /** Итоги последнего обнаружения по серверам. */
  discovered?: Record<string, DiscoveredServer>;
  /** Последний результат хука health по имени стека; не ok = в плане повторная проверка. */
  health?: Record<string, { status: string; message?: string | null }>;
  /** Стеки, прошлый запуск или перезагрузка которых не завершились (readUnfinished). */
  unfinished?: string[];
  /** Файрвол серверов с manage (собирается до buildPlan: чтение серверов и хуки асинхронны). */
  firewall?: Record<string, FirewallInfo>;
  /** Мониторинг: каталог Gatus точек, секреты приёмников, alerter. Нет: плану мониторинг не нужен. */
  monitoring?: MonitoringInfo | null;
  /** Шаги порогов нагрузки (limitSteps). */
  limits?: Step[];
  /** Файлы секретов ролей, которые нужно (пере)записать; независимо от точек мониторинга. */
  roleSecrets?: string[];
  /** Пометки перевыпуска ключей после восстановления панели (roles.regrant): grant как будто Variable нет, перезапуск потребителей. */
  regrant?: Regrant[];
  /** Токен бота для модуля backup (шаг записи Variable без значения). Нет: роли backup с core_secret токена нет. */
  backupToken?: BackupTokenInfo | null;
  /** Права группы orbit-service; нет: шаг не нужен. */
  servicePermissions?: ServicePermissions;
  /** Закреплённые версии образов (image_pins); подменяют строки из images.lock. */
  pins?: ImagePin[];
  /** План строит процедура обновления модуля: версия из закрепления выкатывается с бэкапом pre_update, предупреждения о закреплении не нужны. */
  viaUpdate?: string[];
}

/** Ошибка модуля, найденная при построении плана (определённая, не «исход неизвестен»). */
export class PlanError extends Error {
  /** Секреты, значения которых можно ввести через POST /api/plan/secrets. */
  secrets?: LostSecret[];
  /** hint: что сделать; уходит второй строкой сообщения. */
  constructor(message: string, secrets?: LostSecret[], hint?: string) {
    super(hint ? `${message}\n${hint}` : message);
    this.name = 'PlanError';
    this.secrets = secrets;
  }
}

const stacksOf = (t: Topology, registry: ModuleRegistry, pins: ImagePin[] = []): RenderedStack[] =>
  Object.values(renderTopology(t, registry, pins).servers).flatMap((s) => s.stacks);

/** Стеки Orbit = стеки желаемого и применённого состояния; чужие стеки Komodo не читаются и не трогаются. */
export function orbitStackNames(topology: Topology, applied: Topology | null, registry: ModuleRegistry, extra: string[] = []): string[] {
  const names = [...stacksOf(topology, registry), ...(applied ? stacksOf(applied, registry) : [])].map((s) => s.name);
  return [...new Set([...extra, ...names, ...[...adoptedStacks(topology), ...adoptedStacks(applied)].map((s) => s.stack)])];
}

/** Читает из Komodo то, что нужно плану. */
export async function fetchKomodoState(client: StackApi, names: string[]): Promise<KomodoState> {
  const existing = new Map((await client.listStacks()).map((s) => [s.name, s]));
  const stacks: Record<string, KomodoStack> = {};
  for (const n of names) {
    const item = existing.get(n);
    if (item) stacks[n] = { ...(await client.getStack(n)), state: item.info?.state, running: ['running', 'unhealthy'].includes(item.info?.state ?? '') && item.info?.project_missing === false };
  }
  return { stacks, variables: (await client.listVariables()).map((v) => v.name) };
}

const roleOf = (st: RenderedStack, registry: ModuleRegistry): RoleSpec => registry.get(st.module)!.roles[st.role];

/** Поставщики раньше потребителей (provides/requires), ingress сервера после ролей с expose на нём. */
function orderStacks(stacks: RenderedStack[], registry: ModuleRegistry): RenderedStack[] {
  const caps = (st: RenderedStack) => {
    const m = registry.get(st.module)!;
    const r = m.roles[st.role];
    return {
      provides: [...(r.provides ?? []), ...(m.provides ?? [])].map((x) => x.capability),
      requires: [...(r.requires ?? []), ...(m.requires ?? [])].map((x) => x.capability),
      exposes: r.expose !== undefined,
    };
  };
  const info = new Map(stacks.map((s) => [s, caps(s)]));
  const roleCaps = (st: RenderedStack, k: 'provides' | 'requires') => (roleOf(st, registry)[k] ?? []).map((x) => x.capability);
  const deps = (s: RenderedStack) =>
    stacks.filter((t) => {
      if (t === s) return false;
      if (s.role === 'ingress') return t.module !== s.module && t.server === s.server && t.role !== 'ingress' && info.get(t)!.exposes;
      // внутри модуля только возможности ролей (возможности модуля общие для всех его ролей): страница подписки ждёт панель и на другом сервере
      if (t.module === s.module) return roleCaps(s, 'requires').some((c) => roleCaps(t, 'provides').includes(c));
      return info.get(s)!.requires.some((c) => info.get(t)!.provides.includes(c));
    });
  const out: RenderedStack[] = [];
  const seen = new Set<RenderedStack>(); // отметка при входе: цикл зависимостей обрывается, не зависает
  const visit = (s: RenderedStack) => {
    if (seen.has(s)) return;
    seen.add(s);
    deps(s).forEach(visit);
    out.push(s);
  };
  // стеки бэкапа первыми: им не нужны другие роли, а восстановление нужно и тогда, когда health роли не проходит на пустой БД
  [...stacks.filter((s) => s.role === 'backup'), ...stacks].forEach(visit);
  return out;
}

/** extra: файлы, которые пишет ядро (каталог Gatus); в config_files они нужны, иначе Komodo не вернёт их в remote_contents и план не станет пустым. */
function desiredConfig(st: RenderedStack, spec: NonNullable<RoleSpec['stack']>, extra: { path: string }[] = []): StackConfig {
  return {
    server_id: st.server,
    files_on_host: true,
    run_directory: st.run_directory,
    file_paths: [st.compose_path],
    project_name: st.project_name,
    config_files: spec.files
      .filter((f) => f.path !== st.compose_path)
      .map<StackConfig['config_files'][number]>((f) => ({
        path: f.path,
        services: f.on_change === 'restart' ? (f.services ?? []) : [],
        // "None" Komodo принимает и хранит как значение по умолчанию
        requires: f.on_change === 'restart' ? 'Restart' : f.on_change === 'reload' ? 'None' : 'Redeploy',
      }))
      // requires "None" у файла без перезапуска: Gatus сам перечитывает каталог
      .concat(extra.map((f) => ({ path: f.path, services: [] as string[], requires: 'None' }))),
    environment: st.environment,
    pre_deploy: { path: '', command: st.pre_deploy, shell_mode: true },
    post_deploy: { path: '', command: st.post_deploy, shell_mode: true },
  };
}

/** Поля, по которым фактическая конфигурация стека отличается от желаемой (server_id не сравниваем: Komodo может хранить id; пустой значит, что сервер удалён из Komodo и стек отвязан). */
export function configDiff(want: StackConfig, have: Partial<StackConfig>): (keyof StackConfig)[] {
  const norm = (c: Partial<StackConfig>) => ({
    files_on_host: !!c.files_on_host,
    run_directory: c.run_directory ?? '',
    file_paths: c.file_paths ?? [],
    project_name: c.project_name ?? '',
    config_files: (c.config_files ?? []).map((f) => ({ path: f.path, services: f.services ?? [], requires: f.requires ?? 'None' })),
    environment: (c.environment ?? '').trim(), // Komodo добавляет перевод строки в конце
    pre_deploy: (c.pre_deploy?.command ?? '').trimEnd(), // и здесь
    post_deploy: (c.post_deploy?.command ?? '').trimEnd(),
  });
  const w = norm(want);
  const h = norm(have);
  const diff: (keyof StackConfig)[] = (Object.keys(w) as (keyof typeof w)[]).filter((k) => JSON.stringify(w[k]) !== JSON.stringify(h[k]));
  return have.server_id === '' ? [...diff, 'server_id'] : diff;
}

/** `afterSwitch`: прерванная смена ingress, конфигурация стека уже новая; нужен принудительный DeployStack и проверка сайтов без отката. */
function stackSteps(st: RenderedStack, input: PlanInput, scheduled: Set<string>, afterSwitch = false): Step[] {
  const { registry, komodo } = input;
  const manifest = registry.get(st.module)!;
  const role = roleOf(st, registry);
  const spec = role.stack!;
  const have = komodo.stacks[st.name];
  const exists = !!have;
  const extra = input.monitoring?.files[st.name] ?? [];
  const want = desiredConfig(st, spec, extra);
  const mk = (kind: StepKind, suffix: string, summary: string, extra: Partial<Step> = {}): Step => ({
    id: `${st.name}:${kind}${suffix ? `:${suffix}` : ''}`,
    server: st.server,
    stack: st.name,
    kind,
    summary,
    restarts: [],
    dangerous: false,
    ...extra,
  });
  const hook = (name: string, summary: string, data: Record<string, unknown> = {}) =>
    mk('hook', name, summary, { data: { hook: name, module: st.module, role: st.role, ...data } });

  const steps: Step[] = [];
  // Variable общая на модуль: её создаёт первая по порядку роль, объявившая секрет
  // Секреты writeOnly вносит администратор в форме модуля: Variable создана при сохранении, install и variable.create не нужны
  // секреты потребителя возможности выдаёт хук grant поставщика: тоже без install и variable.create
  const adminSecrets = adminSecretNames(input.topology, st.module, registry);
  const needs = grantNeeds(registry, st.module, role);
  const regrant = new Map((input.regrant ?? []).map((x) => [x.variable, x.phase]));
  const rotate = new Map((input.regrant ?? []).flatMap((x) => (x.rotate ? [[x.variable, x.rotate] as const] : [])));
  const granted = new Set(needs.map((n) => n.secret));
  // шаги недоступного сервера отбрасываются: общий секрет должна выпустить первая доступная роль
  const claim = (v: string) => {
    if (!Object.hasOwn(input.unreachable ?? {}, st.server)) scheduled.add(v);
  };
  const missing = spec.secrets?.filter((s, i) => !adminSecrets.has(s) && !granted.has(s) && !spec.core_secrets?.includes(s) && !komodo.variables.includes(st.secrets[i]) && !scheduled.has(st.secrets[i])) ?? [];
  // grant: Variable потребителя ещё нет; поставщик раньше по orderStacks, его wire уже в плане выше
  const all = placedRoles(input.topology, registry);
  for (const n of needs) {
    const variable = variableName(st.module, n.secret);
    if ((komodo.variables.includes(variable) && regrant.get(variable) !== 'grant') || scheduled.has(variable)) continue;
    claim(variable);
    // Variable одна на модуль: scopes объединяются по всем размещённым ролям модуля с тем же секретом
    steps.push(grantStep(st, registry, all, n.capability, grantScopes(all, registry, st.module, n), n.secret, rotate.get(variable)));
  }
  // перевыпуск секрета своего модуля (кнопкой или после восстановления панели): выпускает grant поставщика возможности того же модуля
  for (const s of spec.secrets ?? []) {
    const variable = variableName(st.module, s);
    if (granted.has(s) || regrant.get(variable) !== 'grant' || scheduled.has(variable)) continue;
    const capability = ownCapability(st, registry, all);
    if (!capability) throw new PlanError(`Секрет ${s} роли ${st.role} перевыпустить нечем: поставщика возможности в модуле ${st.module} нет`);
    claim(variable);
    steps.push(grantStep(st, registry, all, capability, [], s, rotate.get(variable)));
  }
  if (manifest.hooks?.install && (missing.length || !exists)) {
    steps.push(hook('install', `Хук install роли ${st.role}: подготовка${missing.length ? ' и выдача секретов' : ''}`, { secrets: spec.secrets ?? [] }));
  }
  for (const s of missing) {
    const name = st.secrets[spec.secrets!.indexOf(s)];
    claim(name);
    steps.push(mk('variable.create', name, `Создать секретную Variable ${name} (значение выдаёт хук install, в плане его нет)`, { data: { name, secret: s } }));
  }

  let force = false; // деплой нужен, даже если файлы не менялись
  let restartAll = false;
  const restartSvc = new Set<string>();
  let needReload = false;
  let changed = false;
  if (afterSwitch) force = changed = true;

  if (!exists) {
    steps.push(mk('stack.create', '', `Создать стек ${st.name} на сервере ${st.server} (${st.run_directory})`, { data: { config: want } }));
    force = true;
    changed = true;
  } else {
    const fields = configDiff(want, have.config);
    if (fields.length) {
      const pick = (c: Partial<StackConfig>) => JSON.stringify(Object.fromEntries(fields.map((k) => [k, c[k as keyof StackConfig]])), null, 2);
      steps.push(
        mk('stack.update', '', `Изменить конфигурацию стека ${st.name}: ${fields.join(', ')}`, {
          diff: unifiedDiff(pick(have.config), pick(want), 'сейчас', 'будет'),
          data: { config: want },
        }),
      );
      changed = true;
      if (fields.some((f) => f !== 'config_files' && f !== 'pre_deploy')) force = restartAll = true;
      // pre_deploy не меняет compose и .env: контейнер не пересоздаётся, нужен деплой для запуска команды и reload
      if (fields.includes('pre_deploy')) {
        force = true;
        if (spec.reload) needReload = true;
      }
    }
  }

  // смену значения секретной Variable по файлам не видно; сменился rev маркера = принудительный перезапуск
  const wasRevs = markerRevs(input.applied, registry);
  const nowRevs = markerRevs(input.topology, registry);
  // модуль ещё ни разу не применён успешно: это первый деплой, а не смена секрета
  const rotated = input.applied?.modules?.[st.module] ? (spec.secrets ?? []).filter((s) => nowRevs.has(`${st.module}/${s}`) && nowRevs.get(`${st.module}/${s}`) !== wasRevs.get(`${st.module}/${s}`)) : [];
  if (exists && rotated.length) force = restartAll = changed = true;
  // ключ перевыпускается после восстановления панели: контейнер читает env только при старте (шаг grant этой роли или другого потребителя Variable идёт раньше деплоя)
  const regranted = exists ? (spec.secrets ?? []).filter((s) => ['grant', 'deploy'].includes(regrant.get(variableName(st.module, s)) ?? '')) : [];
  if (regranted.length) force = restartAll = changed = true;
  // смена core-секрета (цели пробы, секрет приёмника) шагом мониторинга: Variable по файлам не видна, контейнер читает env только при старте
  const monRedeploy = exists && !!(input.monitoring?.redeploy.includes(st.name) || input.backupToken?.redeploy.includes(st.name));
  if (monRedeploy) force = restartAll = changed = true;
  // параметры роли и модуля, которые читает только хук (например, config_profile ноды), меняют роль без правки стека: шаги wire и health без перезапуска
  const wasServer = input.applied?.servers.find((x) => x.id === st.server);
  if (exists && wasServer) {
    const nowServer = input.topology.servers.find((x) => x.id === st.server);
    const same = isDeepStrictEqual(nowServer?.role_config?.[st.role] ?? {}, wasServer.role_config?.[st.role] ?? {}) && isDeepStrictEqual(input.topology.modules[st.module]?.config ?? {}, input.applied!.modules[st.module]?.config ?? {});
    if (!same) changed = true;
  }
  // секреты формы в pre_deploy (stack.admin_secrets): команда перезапишет файлы, контейнер не пересоздаётся: деплой и reload
  const rotatedForm = spec.admin_secrets ? [...adminSecrets].filter((s) => nowRevs.has(`${st.module}/${s}`) && nowRevs.get(`${st.module}/${s}`) !== wasRevs.get(`${st.module}/${s}`)) : [];
  if (exists && rotatedForm.length) {
    force = changed = true;
    if (spec.reload) needReload = true;
  }

  // Komodo обновляет кэш remote_contents раз в resource_poll_interval: у остановленного стека он устарел, а каталог на хосте может быть пуст
  // отвязанный стек (сервер удалён из Komodo и подключён снова): что осталось на сервере, неизвестно, ставим заново
  const stopped = exists && (have.state === 'down' || have.config.server_id === '');
  if (stopped) force = changed = true;
  const remote = have?.info?.remote_contents ?? [];
  for (const f of [...st.files, ...extra]) {
    const cur = remote.find((c) => c.path === f.path || c.path === posix.join(st.run_directory, f.path))?.contents;
    if (cur === f.contents && !stopped) continue;
    const file = spec.files.find((x) => x.path === f.path);
    // файл ядра (каталог Gatus): перезапуск не нужен, Gatus перечитывает каталог сам
    const mode = !file ? 'none' : f.path === st.compose_path ? 'redeploy' : (file.on_change ?? 'redeploy');
    steps.push(
      mk('file.write', f.path, `${cur === undefined ? 'Записать новый' : 'Изменить'} файл ${f.path} (стек ${st.name})`, {
        diff: unifiedDiff(cur ?? '', f.contents, `${f.path} (сейчас)`, `${f.path} (будет)`),
        data: { path: f.path, contents: f.contents, previous: cur ?? null },
      }),
    );
    changed = true;
    if (mode === 'reload') needReload = true;
    else if (mode === 'restart' && file?.services?.length) file.services.forEach((s) => restartSvc.add(s));
    else if (mode !== 'none') restartAll = true;
  }

  // файл записан, а деплой упал: remote совпадает с желаемым, но deployed_contents отстаёт (null: стек не деплоили).
  // Файлы с on_change: reload не сравниваем: reload не обновляет deployed_contents, план никогда не стал бы пустым.
  // не проверено: deployed_contents у не деплоенного стека (ожидается null)
  const deployed = have?.info?.deployed_contents;
  if (exists && deployed !== undefined && !restartAll && !restartSvc.size && !force) {
    // deployed null и проект уже запущен (принятая установка, например ingress контроллера): файлы совпадают, деплой не нужен
    const stale = deployed === null ? [] : st.files.map((f) => ({ f, file: spec.files.find((x) => x.path === f.path)! })).filter(({ f, file }) =>
      !(f.path !== st.compose_path && file.on_change === 'reload')
      && deployed.find((c) => c.path === f.path || c.path === posix.join(st.run_directory, f.path))?.contents !== f.contents);
    // не деплоенному стеку перезапускать нечего: первый запуск не опасен
    if (deployed === null && !have.running) force = changed = true;
    for (const { f, file } of stale) {
      changed = true;
      if (f.path !== st.compose_path && file.on_change === 'restart' && file.services?.length) file.services.forEach((s) => restartSvc.add(s));
      else restartAll = true;
    }
  }

  // прошлый запуск или перезагрузка сорвались, а файлы и конфигурация уже совпадают: сверка выше этого не видит
  // (environment в Komodo новая, а контейнер со старой; on_change: reload; deployed_contents null)
  const again = exists && !!input.unfinished?.includes(st.name);
  if (again) {
    force = changed = true;
    if (spec.reload) needReload = true;
    else if (deployed) restartAll = true; // контейнер может быть со старым .env: compose up его пересоздаст
  }

  // ingress на сервере контроллера: проект там уже поднят установщиком (захват). compose up его не пересоздаёт, новые сайты включает reload
  const adopting = !exists && st.role === 'ingress' && !!input.topology.servers.find((x) => x.id === st.server)?.roles.includes('controller');
  if (changed && (force || restartAll || restartSvc.size || !exists)) {
    const restarts = !exists || stopped ? [] : restartAll ? [st.name] : [...restartSvc];
    steps.push(
      mk('stack.deploy', '', exists ? `Применить изменения стека ${st.name}${stopped ? ' (стек не запущен (down): файлы записываются заново, стек перезапускается)' : again ? ' (повтор: прошлый запуск не завершился)' : ''}${rotated.length ? ` (перезапуск: сменился секрет ${rotated.join(', ')})` : regranted.length ? ` (перезапуск: ключ ${regranted.join(', ')} ${regranted.every((s) => rotate.has(variableName(st.module, s))) ? 'перевыпущен по запросу' : 'перевыпускается после восстановления панели'})` : monRedeploy ? ' (перезапуск: сменились секреты мониторинга)' : ''}` : adopting ? `Запустить стек ${st.name}: проект уже работает на контроллере (захват), Komodo выполнит compose up и pre/post_deploy на работающем ingress (контейнеры при этом обычно не пересоздаются)` : `Запустить стек ${st.name}`, {
        restarts,
        dangerous: ((restarts.length > 0 || adopting) && !!role.restart_dangerous) || afterSwitch,
        // compose up не перезапускает контейнер из-за нового содержимого смонтированного файла
        data: { force, ...(exists && !stopped && restartSvc.size ? { restart: [...restartSvc] } : {}), ...(afterSwitch ? { verify: true } : {}) },
      }),
    );
  }
  if (needReload && (exists || adopting)) {
    if (!spec.reload) throw new PlanError(`Модуль ${st.module}, роль ${st.role}: файл с on_change: reload, но у стека нет reload`);
    steps.push(
      mk('reload', '', `Перезагрузить ${spec.reload.service ?? 'службу скриптом'} в стеке ${st.name} без перезапуска контейнера`, {
        data: { run_directory: st.run_directory, project_name: st.project_name, ...spec.reload },
      }),
    );
  }
  if (changed) {
    if (manifest.hooks?.wire) steps.push(hook('wire', `Хук wire роли ${st.role}: связать с остальными ролями`));
    if (manifest.hooks?.health) steps.push(hook('health', `Хук health роли ${st.role}: проверка после применения`));
  } else {
    // роль не менялась, но прошлая проверка не ok (или оборвалась): повторяем, пока не станет ok
    const last = input.health?.[st.name];
    // прошлое применение могло оборваться на wire (стек уже развёрнут): хуки идемпотентны, повторяем и его
    if (manifest.hooks?.wire && last && last.status !== 'ok') steps.push(hook('wire', `Повторить хук wire роли ${st.role} на сервере ${st.server}: прошлый результат ${last.status}`, { retry: true }));
    if (manifest.hooks?.health && last && last.status !== 'ok') {
      steps.push(hook('health', `Повторить проверку роли ${st.role} на сервере ${st.server}: прошлый результат ${last.status}${last.message ? ` (${last.message})` : ''}`, { retry: true }));
    }
  }
  return steps;
}

/** Возможность роли, которую даёт её же модуль. */
function ownCapability(st: RenderedStack, registry: ModuleRegistry, all: ReturnType<typeof placedRoles>): string | undefined {
  return [...(roleOf(st, registry).requires ?? []), ...(registry.get(st.module)!.requires ?? [])]
    .map((x) => x.capability)
    .find((c) => capabilityProvider(all, registry, c, st.server)?.moduleId === st.module);
}

function grantStep(st: RenderedStack, registry: ModuleRegistry, all: ReturnType<typeof placedRoles>, capability: string, scopes: string[], secret: string, rotate?: string): Step {
  const variable = variableName(st.module, secret);
  const prov = capabilityProvider(all, registry, capability, st.server);
  if (!prov?.moduleId) throw new PlanError(`Роли ${st.role} нужен секрет ${secret}, но возможность "${capability}" никто не предоставляет`);
  if (!registry.get(prov.moduleId)?.hooks?.grant) throw new PlanError(`Роли ${st.role} нужен секрет ${secret}, но у поставщика возможности "${capability}" нет хука grant`);
  return {
    id: `${st.name}:hook:grant:${secret}`,
    server: st.server,
    stack: st.name,
    kind: 'hook',
    summary: `Хук grant (${prov.moduleId}): ${rotate ? 'выпустить новый' : 'выдать'} секрет ${secret} роли ${st.role} на сервере ${st.server} (Variable ${variable})`,
    restarts: [],
    dangerous: false,
    data: { hook: 'grant', module: prov.moduleId, role: prov.name, server: prov.server.id, capability, scopes, consumer: { module: st.module, role: st.role, server: st.server }, variable, secret, ...(rotate && registry.get(prov.moduleId)!.grant_rotation ? { rotate } : {}) },
  };
}

/** Отзыв прежних ключей идёт последним: после деплоя и проверки всех потребителей (это проверяет применение). */
function revokeSteps(input: PlanInput, want: RenderedStack[]): Step[] {
  const { registry } = input;
  return (input.regrant ?? []).flatMap((m) => {
    if (!m.rotate || !input.komodo.variables.includes(m.variable)) return [];
    for (const st of want) {
      const role = roleOf(st, registry);
      const secret = role.stack?.secrets?.find((s) => variableName(st.module, s) === m.variable);
      if (!secret) continue;
      const all = placedRoles(input.topology, registry);
      const need = grantNeeds(registry, st.module, role).find((n) => n.secret === secret);
      const capability = need?.capability ?? ownCapability(st, registry, all);
      if (!capability) return [];
      const step = grantStep(st, registry, all, capability, need ? grantScopes(all, registry, st.module, need) : [], secret, m.rotate);
      if (!step.data!.rotate) return []; // поставщик не объявил grant_rotation
      // мягкий шаг (retry): отказ отзыва не останавливает остальной план, повторит следующий
      return [{ ...step, id: `${st.name}:hook:revoke:${secret}`, summary: `Отозвать прежний ключ ${secret} (после проверки потребителей на новом)`, data: { ...step.data, revoke: true, retry: true } }];
    }
    return [];
  });
}

function removeSteps(st: RenderedStack, registry: ModuleRegistry): Step[] {
  const manifest = registry.get(st.module);
  const base = { server: st.server, stack: st.name, restarts: [] as string[] };
  const steps: Step[] = [];
  if (manifest?.hooks?.remove) {
    steps.push({
      ...base,
      id: `${st.name}:hook:remove`,
      kind: 'hook',
      summary: `Хук remove роли ${st.role}: подготовка к удалению`,
      dangerous: false,
      data: { hook: 'remove', module: st.module, role: st.role, applied: true },
    });
  }
  steps.push({
    ...base,
    id: `${st.name}:stack.remove`,
    kind: 'stack.remove',
    summary: `Удалить стек ${st.name} (роль ${st.role} убрана из настроек): контейнеры будут остановлены и удалены`,
    dangerous: true,
  });
  return steps;
}

/** Пути (до глубины 3) значений, различающихся в a и b; массивы и скаляры сравниваются целиком. */
function changedPaths(a: unknown, b: unknown, path = '', depth = 0): string[] {
  const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
  if (canonical(a) === canonical(b)) return [];
  if (a === undefined && obj(b)) a = {};
  if (b === undefined && obj(a)) b = {};
  if (!obj(a) || !obj(b) || depth >= 3) return [path];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().flatMap((k) => changedPaths(a[k], b[k], path ? `${path}.${k}` : k, depth + 1));
}

/** JSON с отсортированными ключами: хеш не зависит от порядка полей. */
function canonical(x: unknown): string {
  return JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/**
 * Топология для записи в applied: пропущенные (недоступные) серверы остаются как были в прежнем applied (нет там, нет и здесь),
 * а модули, стоящие на них в черновике или в прежнем applied, берутся из прежнего applied целиком, чтобы смена секрета, параметров хука или модуля стека и remove вернулись в план, когда сервер ответит.
 * shortcut: модуль общий для серверов, поэтому его остальные стеки при следующем плане получат лишний перезапуск или wire/health (идемпотентно).
 */
export function appliedAfter(topology: Topology, prev: Topology | null, skipped: string[], registry: ModuleRegistry): Topology {
  if (!skipped.length) return topology;
  const old = (id: string) => prev?.servers.filter((x) => x.id === id) ?? [];
  const gone = skipped.filter((id) => !topology.servers.some((x) => x.id === id));
  // порядок серверов сохраняется: иначе следующий план увидел бы различие
  const out: Topology = { ...topology, servers: [...topology.servers.flatMap((x) => (skipped.includes(x.id) ? old(x.id) : [x])), ...gone.flatMap(old)], modules: { ...topology.modules } };
  for (const p of [...placedRoles(topology, registry), ...(prev ? placedRoles(prev, registry) : [])]) {
    if (p.moduleId && skipped.includes(p.server.id) && prev?.modules[p.moduleId]) out.modules[p.moduleId] = prev.modules[p.moduleId];
  }
  return out;
}

export function buildPlan(input: PlanInput): Plan {
  const { topology, applied, registry, komodo } = input;
  const want = orderStacks(stacksOf(topology, registry, input.pins), registry);
  const appliedStacks = applied ? stacksOf(applied, registry) : [];
  const adoption = adoptionSteps(input, want, appliedStacks);
  const scheduled = new Set<string>();
  const steps: Step[] = [];
  // шаги ingress сервера идут перед первым хуком wire/health любой роли этого сервера: домен попадает в ingress до проверки
  // (upstream по IP, ingress терпит недоступный); остальной порядок шагов не меняется
  const isLate = (x: Step) => x.kind === 'hook' && (x.data?.hook === 'wire' || x.data?.hook === 'health');
  const done = new Set<string>();
  const stepsOf = (st: RenderedStack): Step[] => {
    // имя стека не зависит от модуля; при смене модуля старый стек удаляется, новый создаётся (оба опасны)
    const old = appliedStacks.find((a) => a.name === st.name && a.module !== st.module);
    if (old && komodo.stacks[st.name]) {
      const have = komodo.stacks[st.name];
      const cfg = desiredConfig(st, roleOf(st, registry).stack!, input.monitoring?.files[st.name]);
      // смена типа ingress: каталог и проект у модулей разные, стек Komodo один; если конфигурация уже новая, переключение выполнено
      if (st.role === 'ingress') {
        // applied обновляется только после успеха процедуры, поэтому «старый ingress в applied + новая конфигурация в Komodo» значит прерванную смену:
        // признака «деплоился ли новый проект» в клиенте Komodo нет (deployed_project_name не читается, не проверено), деплой форсируем всегда
        if (!configDiff(cfg, have.config).some((f) => f === 'run_directory' || f === 'project_name')) return stackSteps(st, input, scheduled, true);
        const ingressOf = (t: Topology | null) => t?.servers.find((x) => x.id === st.server)?.ingress ?? old.module;
        // после переключения стек в Komodo уже с новой конфигурацией, но без файлов и деплоя: дальше обычные шаги
        const next = { ...have, config: cfg, info: { remote_contents: [], deployed_contents: null }, running: false };
        const sw: Step = {
          id: `${st.name}:ingress.switch`,
          server: st.server,
          stack: st.name,
          kind: 'ingress.switch',
          summary: `Сменить ingress на сервере ${st.server}: ${ingressOf(applied)} → ${ingressOf(topology)}; сайты сервера будут недоступны на время переключения`,
          restarts: [st.name],
          dangerous: true,
          // образы нового ingress: применение скачивает их до остановки старого
          data: { config: cfg, images: st.files.filter((f) => f.path === st.compose_path).flatMap((f) => [...f.contents.matchAll(/^\s*image:\s*["']?([^\s"'#$]+)/gm)].map((x) => x[1])) },
        };
        const rest = stackSteps(st, { ...input, komodo: { ...komodo, stacks: { ...komodo.stacks, [st.name]: next } } }, scheduled);
        // новый проект ещё не деплоился: деплой нужен всегда
        return [sw, ...rest.map((x) => (x.kind === 'stack.deploy' ? { ...x, data: { force: true } } : x))];
      }
      const rest = Object.fromEntries(Object.entries(komodo.stacks).filter(([n]) => n !== st.name));
      const created = stackSteps(st, { ...input, komodo: { ...komodo, stacks: rest } }, scheduled);
      return [...removeSteps(old, registry), ...created.map((x) => (x.kind === 'stack.create' ? { ...x, dangerous: true } : x))];
    }
    return stackSteps(st, input, scheduled);
  };
  const emit = (st: RenderedStack) => {
    if (!done.has(st.name)) {
      done.add(st.name);
      steps.push(...stepsOf(st));
    }
  };
  for (const st of want) {
    const ing = want.find((w) => w.role === 'ingress' && w.server === st.server);
    if (st.role === 'ingress' || !ing) {
      emit(st);
      continue;
    }
    const list = stepsOf(st);
    done.add(st.name);
    const at = list.findIndex(isLate);
    if (at < 0) steps.push(...list);
    else {
      steps.push(...list.slice(0, at));
      emit(ing);
      steps.push(...list.slice(at));
    }
  }
  const wanted = new Set(want.map((s) => s.name));
  // роль убрана из топологии: удаляем только стеки, которые Orbit сам применял и которые ещё есть в Komodo
  const gone = appliedStacks.filter((s) => !wanted.has(s.name) && komodo.stacks[s.name]);
  steps.push(...gone.reverse().flatMap((s) => removeSteps(s, registry)));
  // стеки, созданные частичным применением, но не попавшие в applied; роли о них ядро не знает, хука remove нет
  const known = new Set([...wanted, ...appliedStacks.map((s) => s.name)]);
  // сервер Orbit по имени стека `<сервер>-<роль>`: id сервера из топологии или применённой топологии (длинные id первыми)
  // сервер уже убран из топологии и не попал в applied: отрезаем известную роль, а не показываем id Komodo
  const roleNames = registry.list().flatMap((m) => Object.keys(m.roles)).sort((x, y) => y.length - x.length);
  const serverFromName = (n: string) => roleNames.filter((r) => n.endsWith(`-${r}`) && n.length > r.length + 1).map((r) => n.slice(0, -r.length - 1))[0];
  const serverIds = [...new Set([...topology.servers, ...(applied?.servers ?? [])].map((s) => s.id))].sort((x, y) => y.length - x.length);
  for (const name of input.orbitStacks ?? []) {
    if (known.has(name) || !komodo.stacks[name]) continue;
    steps.push({
      id: `${name}:stack.remove`,
      server: serverIds.find((id) => name.startsWith(`${id}-`)) ?? serverFromName(name) ?? String(komodo.stacks[name].config.server_id ?? ''),
      stack: name,
      kind: 'stack.remove',
      summary: `Удалить стек ${name}: стек Orbit, которого нет ни в новых, ни в применённых настройках (неполное применение или сервер был недоступен)`,
      restarts: [],
      dangerous: true,
    });
  }
  steps.push(...adoption.tail);
  steps.push(...revokeSteps(input, want));
  for (const x of steps) if (x.kind === 'stack.create' && adoption.over.has(x.stack)) x.dangerous = true;
  // шаг файрвола сервера перед его первым wire/health (правила ролей к тому времени уже стоят), иначе в конец
  const warnings: string[] = [...adoption.warnings];
  for (const [server, info] of Object.entries(input.firewall ?? {})) {
    const r = firewallStep(topology, server, info, adoption.keepRules(server), applied);
    if (r.refused) throw new PlanError(r.refused);
    warnings.push(...r.warnings);
    if (!r.step) continue;
    const at = steps.findIndex((x) => x.server === server && isLate(x));
    steps.splice(at < 0 ? steps.length : at, 0, r.step);
  }
  const mon = input.monitoring ? monitoringSteps(input.monitoring) : { head: [], tail: [] };
  steps.unshift(...mon.head);
  if (input.backupToken?.step) steps.unshift(input.backupToken.step);
  steps.push(...mon.tail);
  if (input.roleSecrets?.length) steps.push(roleSecretsStep(input.roleSecrets, (topology.servers.find((x) => x.roles.includes('controller')) ?? topology.servers[0])?.id ?? ''));
  steps.push(...(input.limits ?? []));
  const sp = servicePermissionsStep(input.servicePermissions, (topology.servers.find((x) => x.roles.includes('controller')) ?? topology.servers[0])?.id ?? '');
  if (sp) steps.unshift(sp);
  // права токена и контейнеры принятых проектов проверяются до создания любых других ресурсов
  steps.unshift(...adoption.head);
  warnings.push(...(input.monitoring?.warnings ?? []), ...(input.backupToken?.warnings ?? []));
  // закрепление осталось после частичного обновления, а этот стек пропущен или откатан: обычный план доведёт его до закреплённой версии
  // без процедуры обновления (без бэкапа pre_update); для роли с миграциями при старте такой шаг опасен
  if (input.pins?.length && !input.viaUpdate) {
    for (const st of want) {
      const hit = steps.find((s) => s.stack === st.name && s.kind === 'file.write' && s.data?.path === st.compose_path && input.pins!.some((x) => x.module === st.module && typeof s.data?.contents === 'string' && s.data.contents.includes(x.digest) && typeof s.data.previous === 'string' && !s.data.previous.includes(x.digest)));
      if (!hit) continue;
      warnings.push(`Стек ${st.name} получит версию из закрепления без процедуры обновления (без бэкапа pre_update)`);
      if (roleOf(st, registry).migrates_on_start) for (const s of steps) if (s.stack === st.name && (s === hit || s.kind === 'stack.deploy')) s.dangerous = true;
    }
  }
  warnings.push(...checkPlan(input, want, steps, scheduled));
  // недоступный сервер не останавливает план остальных; план сверяется с Komodo, поэтому шаги вернутся, когда сервер ответит
  const down = input.unreachable ?? {};
  const dropped = (x: Step) => Object.hasOwn(down, x.server) && !CORE_ONLY.has(x.kind);
  const kept = steps.filter((x) => !dropped(x));
  const skipped: string[] = [];
  for (const [server, state] of Object.entries(down)) {
    const n = steps.filter((x) => x.server === server && dropped(x)).length;
    if (n) skipped.push(server);
    if (n) warnings.push(`Сервер ${server} недоступен (${state}): его шаги пропущены (${n}), они вернутся в план, когда сервер ответит`);
  }
  const before = applied ?? emptyTopology(topology.firewall?.admin_allow_from);
  // то, что действительно запишется: пропущенные серверы остаются прежними
  const next = appliedAfter(topology, applied, skipped, registry);
  const paths = changedPaths(before, next);
  if (kept.length) {
    // серверы, модули, домены и пороги нагрузки видны в шагах; остальное (хранение копий, пороги проверок, уведомления) сохранилось бы молча
    const seen = input.limits?.length ? /^(servers|modules|domains|monitoring\.resources)\b/ : /^(servers|modules|domains)\b/;
    const silent = applied ? paths.filter((p) => !seen.test(p)) : [];
    if (silent.length) warnings.push(`Вместе с планом сохранятся настройки Orbit: ${silent.join(', ')}`);
  } else {
    // правка, не меняющая ни стеков, ни файлов (auto_update, расписание бэкапов и т. п.): без шага applied не обновился бы, а фоновые задачи читают его
    if (paths.length) {
      const pretty = (t: Topology) => JSON.stringify(JSON.parse(canonical(t)), null, 2);
      kept.push({
        id: 'orbit:topology.save',
        server: (topology.servers.find((x) => x.roles.includes('controller')) ?? topology.servers[0])?.id ?? '',
        stack: 'orbit',
        kind: 'topology.save',
        summary: `Сохранить настройки Orbit: ${paths.join(', ')}`,
        diff: unifiedDiff(...(maskDeadman(before, next).map((t) => pretty(t!)) as [string, string]), 'применено', 'черновик'),
        restarts: [],
        dangerous: false,
      });
    }
  }
  // вместе с шагами в applied уходит вся топология: правка настроек после показа плана тоже делает его устаревшим
  return { steps: kept, ...(warnings.length ? { warnings } : {}), ...(skipped.length ? { skipped_servers: skipped } : {}), hash: createHash('sha256').update(canonical([kept, next])).digest('hex') };
}
