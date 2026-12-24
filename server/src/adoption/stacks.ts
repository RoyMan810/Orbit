// Стеки Komodo принятых установок (ADR 0008): шаги плана, принятие и снятие с управления.
// Главное требование: контейнеры администратора не перезапускаются. Поэтому здесь нет ни деплоя, ни записи файлов,
// а стек перед удалением отвязывается от сервера: DeleteStack работающего стека сначала выполняет `compose down` (docs/m7/stand-results.md).
import { randomBytes } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { runScript } from '../firewall/host.ts';
import { KomodoError, type KomodoStack, type StackApi, type StackConfig } from '../komodo/client.ts';
import { configDiff, PlanError, type PlanInput, type Step } from '../plan/plan.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { adoptedWithoutBackup, capabilityProvider, missingDataWarnings, noBackupMessage, placedRoles, variableName } from '../render/context.ts';
import type { RenderedStack } from '../render/render.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { adoptedStackName, isAdopted, type AdoptedProject, type Topology } from '../topology/types.ts';
import { msg, shellQuote } from '../util.ts';

export interface AdoptedStack {
  stack: string;
  server: string;
  project: string;
  run_directory: string;
  roles: string[];
  /** Снят с управления: контейнеры администратора работают дальше. Запись остаётся, чтобы Orbit не удалил правила UFW этих ролей и предупредил о развёртывании поверх. */
  released?: boolean;
}

/** Итог последнего обнаружения на сервере: для предупреждений плана и экрана Серверы. */
export interface DiscoveredServer {
  at: string;
  /** Порты, опубликованные Docker не только на loopback. */
  published: { container: string; port: number; proto: string }[];
  /** orbit: стек развёрнут Orbit. notes: причины «частично» и отличия от инструкции. */
  projects: {
    name: string; status: 'recognized' | 'partial' | 'unrecognized'; orbit: boolean; notes: string[];
    roles?: { role: string; version: string | null; built: boolean; floating?: boolean }[];
    /** Запись для топологии; null: принять нельзя, причина в refusal. */
    entry?: AdoptedProject | null;
    refusal?: string | null;
    /** Для сверки (drift.ts): образы контейнеров, хеши compose-файлов (null: файла нет) и значений .env. */
    print?: { containers: Record<string, { service: string; image: string; id: string; version: string | null }>; files: Record<string, string | null>; env: Record<string, string> };
  }[];
  /** Правила UFW как их печатает ufw; null: ни разу не прочитаны. */
  ufw?: {
    enabled: boolean; foreign: string[]; orbit: string[];
    /** Порты Docker, закрытые через DOCKER-USER, и чем закрытие отличается от применённой топологии. */
    closed: { port: number; proto: string }[]; docker: string[];
    /** Почему Orbit не может закрыть отмеченные порты. */
    docker_refused: string | null;
  } | null;
}
const DISCOVERED = 'adoption.discovered';
export const readDiscovered = (db: Db): Record<string, DiscoveredServer> => JSON.parse(getSetting(db, DISCOVERED) ?? '{}') as Record<string, DiscoveredServer>;
export const writeDiscovered = (db: Db, found: Record<string, DiscoveredServer>) => setSetting(db, DISCOVERED, JSON.stringify({ ...readDiscovered(db), ...found }));

/** Соль хешей обнаружения. Постоянная: по ним видны изменения между проверками. */
export function discoverySalt(db: Db): string {
  const have = getSetting(db, 'adoption.salt');
  if (have) return have;
  const made = randomBytes(32).toString('hex');
  setSetting(db, 'adoption.salt', made);
  return made;
}

/** Файл закрепления версии рядом с compose-файлами администратора. */
export const OVERRIDE = 'docker-compose.override.yml';
/** Версия, которую Orbit закрепил у принятого проекта (один проект = одна роль на «Управлении»). */
export interface AdoptedPin { image: string; tag: string; digest: string; at: string }
const PINS = 'adoption.pins';
/** Имя стека -> закрепление. */
export const readAdoptedPins = (db: Db): Record<string, AdoptedPin> => JSON.parse(getSetting(db, PINS) ?? '{}') as Record<string, AdoptedPin>;
export function writeAdoptedPin(db: Db, stack: string, pin: Omit<AdoptedPin, 'at'> | null): void {
  const pins = readAdoptedPins(db);
  if (pin) pins[stack] = { ...pin, at: new Date().toISOString() };
  else delete pins[stack];
  setSetting(db, PINS, JSON.stringify(pins));
}

/** Параметры .env, которые задал Orbit: стек -> имя -> значение; null: секрет, значение в Variable Komodo. */
const ENV = 'adoption.env';
export const readAdoptedEnv = (db: Db): Record<string, Record<string, string | null>> => JSON.parse(getSetting(db, ENV) ?? '{}') as Record<string, Record<string, string | null>>;
export function writeAdoptedEnv(db: Db, stack: string, set: Record<string, string | null> | null): void {
  const { [stack]: have, ...rest } = readAdoptedEnv(db);
  setSetting(db, ENV, JSON.stringify(set ? { ...rest, [stack]: { ...have, ...set } } : rest));
}

/** Что показать перед принятием (ТЗ 15, шаг 6): отличия, что остаётся вне управления, открытые порты. */
function discoveryWarnings(adopting: { server: string; project: string }[], all: AdoptedStack[], found: Record<string, DiscoveredServer>): string[] {
  return [...new Set(adopting.map((x) => x.server))].flatMap((server) => {
    const d = found[server];
    if (!d) return [`Сервер ${server}: обнаружение не проводилось, отличия от инструкции и открытые порты неизвестны`];
    const mine = new Set(all.filter((x) => x.server === server).map((x) => x.project));
    const rest = d.projects.filter((p) => !p.orbit && !mine.has(p.name)).map((p) => p.name);
    return [
      `Сервер ${server}: отличия, остальные проекты и открытые порты показаны по обнаружению от ${d.at.slice(0, 16).replace('T', ' ')} UTC`,
      ...adopting.filter((x) => x.server === server).flatMap(({ project }) => {
        const p = d.projects.find((x) => x.name === project);
        if (!p) return [`Проекта ${project} не было при последнем обнаружении на сервере ${server}`];
        return p.notes.length ? [`Проект ${project} на сервере ${server}: ${p.notes.join('; ')}`] : [];
      }),
      ...(rest.length ? [`Сервер ${server}: вне управления Orbit остаются ${rest.join(', ')}`] : []),
      ...(d.published.length ? [`Сервер ${server}: порты, открытые Docker наружу (UFW их обычно не закрывает): ${d.published.map((p) => `${p.port}/${p.proto} (${p.container})`).join(', ')}`] : []),
    ];
  });
}

const DRAFT = 'adopted_stacks';
const TERMINAL = 'orbit-adopt';
const LIMITS = 'не нажимайте для них Deploy, Destroy и Delete в Komodo: это пересоздаст или удалит контейнеры. Снимать с управления нужно только из Orbit. Komodo хранит содержимое compose-файлов в своей базе, в том числе секреты, записанные в них открытым текстом';

/** Стеки принятых проектов топологии. */
export const adoptedStacks = (t: Topology | null | undefined): (AdoptedStack & { entry: AdoptedProject })[] =>
  (t?.servers ?? []).flatMap((s) => (s.adopted ?? []).map((entry) => ({ stack: adoptedStackName(s.id, entry.project), server: s.id, project: entry.project, run_directory: entry.run_directory, roles: Object.keys(entry.roles), entry })));

const dir = (p: string) => p.replace(/\/+$/, '');
/** Стек с таким проектом или каталогом на этом сервере переписал бы установку администратора. */
export const sameInstall = (a: AdoptedStack, server: string, c: { project_name?: string; run_directory?: string }): boolean =>
  a.server === server && (a.project === c.project_name || dir(a.run_directory) === dir(c.run_directory ?? ''));

/** Учёт принятых стеков: пишется до CreateStack, чтобы прерванное принятие не оставило стек без следа. */
export function readAdoptedStacks(db: Db): AdoptedStack[] {
  const row = db.prepare('SELECT body FROM drafts WHERE id = ?').get(DRAFT) as { body: string } | undefined;
  return row ? (JSON.parse(row.body) as AdoptedStack[]) : [];
}
function writeAdoptedStacks(db: Db, author: string, list: AdoptedStack[]): void {
  db.prepare(
    'INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, author = excluded.author, updated_at = excluded.updated_at',
  ).run(DRAFT, JSON.stringify(list), author, new Date().toISOString());
}

export function adoptedConfig(server: string, a: AdoptedProject, pinned: boolean): StackConfig {
  const none = { path: '', command: '', shell_mode: true };
  return {
    server_id: server, files_on_host: true, run_directory: a.run_directory, file_paths: pinned ? [...a.files.filter((f) => f !== OVERRIDE), OVERRIDE] : a.files, project_name: a.project,
    // пустой environment: Komodo не трогает .env администратора; auto_pull по умолчанию включён, плавающий тег пересоздал бы контейнер
    config_files: [], environment: '', pre_deploy: none, post_deploy: none, auto_pull: false, run_build: false, auto_update: false,
  };
}

/** Чем стек Komodo отличается от нужного для принятого проекта. */
export function adoptedDiff(want: StackConfig, have: Partial<StackConfig>): (keyof StackConfig)[] {
  return [
    ...configDiff(want, have),
    ...(['auto_pull', 'run_build', 'auto_update'] as const).filter((k) => have[k] !== false),
    ...(have.server_id ? [] : (['server_id'] as const)), // стек отвязан прерванным снятием
  ];
}

/** Отказы, после которых шаблоны Orbit переписали бы или остановили чужую установку. */
function refuseConflicts(input: PlanInput, live: AdoptedStack[], want: RenderedStack[], applied: RenderedStack[]): void {
  const { topology, komodo } = input;
  for (const s of topology.servers) {
    const before = input.applied?.servers.find((x) => x.id === s.id);
    const taken = s.roles.find((r) => isAdopted(s, r) && ((before?.roles.includes(r) && !isAdopted(before, r)) || input.orbitStacks?.includes(`${s.id}-${r}`)));
    if (taken) throw new PlanError(`Роль ${taken} на сервере ${s.id} развёрнута Orbit, а в черновике отмечена принятой: Orbit удалил бы свой работающий стек. Сначала уберите роль и примените план, затем принимайте другую установку`);
    const role = s.roles.find((r) => !isAdopted(s, r) && ((before && isAdopted(before, r)) || live.some((x) => x.server === s.id && x.roles.includes(r))));
    if (role) throw new PlanError(`Роль ${role} на сервере ${s.id} была принята, а в черновике принятой не отмечена: Orbit развернул бы её заново поверх работающей установки. Чтобы снять установку с управления, уберите из черновика и саму роль`);
  }
  for (const a of [...adoptedStacks(topology), ...live]) {
    const what = `принятый проект ${a.project} на сервере ${a.server}`;
    const clash = want.find((w) => sameInstall(a, w.server, w));
    if (clash) throw new PlanError(`Стек ${clash.name} занял бы тот же проект или каталог, что и ${what}: Orbit переписал бы чужие файлы. Уберите роль ${clash.role} с этого сервера`);
    // удаление стека Orbit останавливает проект по имени
    const doomed = [...applied.filter((x) => x.server === a.server).map((x) => x.name), ...(input.orbitStacks ?? []).filter((n) => n.startsWith(`${a.server}-`))]
      .find((n) => !want.some((w) => w.name === n) && komodo.stacks[n]?.config.project_name === a.project);
    if (doomed) throw new PlanError(`Стек Orbit ${doomed} управляет тем же compose-проектом, что и ${what}: его удаление остановило бы контейнеры`);
  }
}

/** Метки правил UFW (`модуль.роль`) принятых ролей, которых на сервере в топологии больше нет: установка работает дальше, её правила остаются. */
export function keptRuleTags(t: Topology, registry: ModuleRegistry, server: string, stacks: AdoptedStack[]): Set<string> {
  const placed = new Set(t.servers.find((s) => s.id === server)?.roles);
  const roles = stacks.filter((x) => x.server === server).flatMap((x) => x.roles).filter((r) => !placed.has(r));
  return new Set(roles.flatMap((r) => { const m = registry.roleOwner(r)?.module.id; return m ? [`${m}.${r}`] : []; }));
}

export interface AdoptionPlan {
  /** Проверка прав и принятие: до любых других шагов. */
  head: Step[];
  /** Снятие с управления. */
  tail: Step[];
  warnings: string[];
  /** Стеки Orbit, которые встанут на место снятой с управления установки: их создание опасно. */
  over: Set<string>;
  keepRules: (server: string) => Set<string>;
}

export function adoptionSteps(input: PlanInput, want: RenderedStack[], applied: RenderedStack[]): AdoptionPlan {
  const { topology, registry, komodo } = input;
  const now = adoptedStacks(topology);
  const was = adoptedStacks(input.applied);
  const recorded = (input.adoptedStacks ?? []).filter((x) => !x.released);
  // applied и учёт расходятся, если процедура оборвалась; роли берутся из обоих
  const live = [...new Set([...was, ...recorded].map((x) => x.stack))].map((n): AdoptedStack => {
    const all = [...was, ...recorded].filter((x) => x.stack === n);
    return { ...all[0], roles: [...new Set(all.flatMap((x) => x.roles))] };
  });
  refuseConflicts(input, live, want, applied);
  const hooks: Step[] = [];
  const adopt: Step[] = [];
  for (const { stack, server, project, entry } of now) {
    const seen = input.discovered?.[server]?.projects.find((p) => p.name === project);
    if (entry.level === 'manage' && seen && seen.status !== 'recognized') throw new PlanError(`Проект ${project} на сервере ${server} распознан не полностью (${seen.notes.join('; ')}): для него доступно только «Наблюдение»`);
    // переход на «Управление» только по итогу обнаружения; уже применённый уровень план не останавливает
    if (entry.level === 'manage' && !seen && was.find((x) => x.stack === stack)?.entry.level !== 'manage') throw new PlanError(`Проекта ${project} нет в итоге последнего обнаружения на сервере ${server}: распознан ли он полностью, неизвестно. Выполните обнаружение, затем включайте «Управление»`);
    if (want.some((w) => w.name === stack)) throw new PlanError(`Имя ${stack} нужно и принятому проекту ${project}, и стеку роли: переименуйте сервер`);
    const have = komodo.stacks[stack] as KomodoStack | undefined;
    const known = was.some((x) => x.stack === stack);
    if (have && !known && !recorded.some((x) => x.stack === stack)) throw new PlanError(`В Komodo уже есть стек ${stack}, созданный не Orbit. Переименуйте его в Komodo и постройте план заново`);
    const config = adoptedConfig(server, entry, Object.hasOwn(input.adoptedPins ?? {}, stack));
    const diff = have ? adoptedDiff(config, have.config) : [];
    // проекта нет в applied: шаг нужен и при готовом стеке (прерванное принятие), иначе контейнеры остались бы несверенными
    if (known && have && !diff.length) continue;
    const base = { server, stack, restarts: [] as string[], dangerous: false };
    const roles = Object.keys(entry.roles);
    const record: AdoptedStack = { stack, server, project, run_directory: entry.run_directory, roles };
    for (const role of roles) {
      const module = registry.roleOwner(role)?.module;
      if (module?.hooks?.adopt) hooks.push({ ...base, id: `${stack}:hook:adopt:${role}`, kind: 'hook', summary: `Проверить доступ и сопоставить данные роли ${role} на сервере ${server} (только чтение)`, data: { hook: 'adopt', module: module.id, role } });
    }
    adopt.push({
      ...base,
      id: `${stack}:stack.adopt`,
      kind: 'stack.adopt',
      summary: `Принять compose-проект ${project} на сервере ${server} (${roles.join(', ')}): ${!have ? 'создать' : diff.length ? `исправить (${diff.join(', ')})` : 'сверить'} стек Komodo ${stack} без деплоя, файлы и контейнеры не меняются`,
      data: { project, config, record },
    });
  }

  const tail: Step[] = [];
  // запись учёта без стека: снятие оборвалось после DeleteStack, секреты ещё не удалены
  const gone = live.filter((x) => !now.some((y) => y.stack === x.stack) && (komodo.stacks[x.stack] || recorded.some((r) => r.stack === x.stack)));
  // роли недоступных серверов остаются применёнными (appliedAfter), их секреты ещё нужны
  const inUse = new Set([...placedRoles(topology, registry), ...(input.applied ? placedRoles(input.applied, registry).filter((p) => Object.hasOwn(input.unreachable ?? {}, p.server.id)) : [])].map((p) => p.moduleId));
  for (const x of gone) {
    const modules = new Set(x.roles.flatMap((r) => registry.roleOwner(r)?.module ?? []));
    // Variable общая на модуль: удаляется, только если ролей модуля в топологии больше нет
    const variables = [...new Set([...modules].filter((m) => !inUse.has(m.id)).flatMap((m) => Object.values(m.roles).flatMap((r) => [...(r.stack?.secrets ?? []), ...(r.stack?.hook_secrets ?? [])].map((k) => variableName(m.id, k)))))].filter((n) => komodo.variables.includes(n)).sort();
    tail.push({
      id: `${x.stack}:stack.release`,
      server: x.server,
      stack: x.stack,
      kind: 'stack.release',
      summary: `Снять с управления compose-проект ${x.project} на сервере ${x.server}. Удаляется: стек Komodo ${x.stack}${variables.length ? `, секреты Orbit ${variables.join(', ')}` : ''}. Остаётся: контейнеры, данные и файлы проекта, копии бэкапов, правила UFW${variables.length ? '. Токен, введённый при принятии, отзовите сами' : ''}`,
      restarts: [],
      dangerous: true,
      data: { project: x.project, variables, record: { stack: x.stack, server: x.server, project: x.project, run_directory: x.run_directory, roles: x.roles, released: true } satisfies AdoptedStack },
    });
  }
  const warnings = adopt.length ? [`Принятые стеки (${adopt.map((s) => s.stack).join(', ')}): ${LIMITS}`, ...discoveryWarnings(adopt.map((s) => ({ server: s.server, project: s.data!.project as string })), now, input.discovered ?? {}), ...adoptedWithoutBackup(topology, registry).map(noBackupMessage), ...missingDataWarnings(topology, registry)] : [];
  const released = (input.adoptedStacks ?? []).filter((x) => x.released);
  const over = new Set<string>();
  for (const a of released) {
    for (const w of want.filter((x) => sameInstall(a, x.server, x) && !komodo.stacks[x.name])) {
      over.add(w.name);
      warnings.push(`Стек ${w.name} займёт проект или каталог установки ${a.project}, которую Orbit раньше снял с управления (${a.run_directory} на сервере ${a.server}): если она ещё работает, её файлы и контейнеры будут заменены`);
    }
  }
  // решение заказчика 24.12.2026: новую роль рядом с «Наблюдением» добавлять можно, но с явным предупреждением
  const placed = placedRoles(topology, registry);
  for (const w of want.filter((x) => !komodo.stacks[x.name])) {
    const m = registry.get(w.module)!;
    for (const { capability } of [...(m.roles[w.role].requires ?? []), ...(m.requires ?? [])]) {
      const p = capabilityProvider(placed, registry, capability, w.server);
      if (p && p.server.adopted?.some((a) => a.level === 'observe' && Object.hasOwn(a.roles, p.name))) warnings.push(`Роль ${w.role} на сервере ${w.server} использует ${p.name} (сервер ${p.server.id}), принятую на уровне «Наблюдение»: чтобы её подключить, Orbit создаст в ${p.name} свои записи`);
    }
  }
  const keepRules = (server: string) => keptRuleTags(topology, registry, server, [...live, ...released]);
  return { head: [...hooks, ...adopt], tail, warnings, over, keepRules };
}

// ---- применение

export interface AdoptDeps { db: Db; client: StackApi; topology: Topology; author: string }
/** Имя контейнера -> всё, что меняется при пересоздании, перезапуске и остановке. */
export type Snapshot = Map<string, string>;

export async function snapshotProject(d: Pick<AdoptDeps, 'client' | 'topology'>, server: string, project: string): Promise<Snapshot> {
  // разовые контейнеры `compose run` появляются и исчезают сами
  const script = [
    `ids=$(docker ps -aq --no-trunc --filter ${shellQuote(`label=com.docker.compose.project=${project}`)} --filter label=com.docker.compose.oneoff=False) || exit 1`,
    '[ -z "$ids" ] || docker inspect -f \'c {{.Name}} {{.Id}} {{.Created}} {{.State.StartedAt}} {{.RestartCount}} {{.State.Status}}\' $ids',
  ].join('\n');
  const r = await runScript(d.client, d.topology, server, script, TERMINAL);
  if (r.exitCode !== 0) throw new Error(`контейнеры проекта ${project} на сервере ${server} не прочитаны (код ${r.exitCode ?? 'не получен'}): ${r.lines.slice(-2).join(' ').slice(-300)}`);
  return new Map(r.lines.filter((l) => l.startsWith('c /')).map((l) => { const [, name, ...rest] = l.trim().split(' '); return [name.slice(1), rest.join(' ')]; }));
}

/** Контейнеры, которые изменились, исчезли или появились. */
export const changedContainers = (a: Snapshot, b: Snapshot): string[] => [...new Set([...a.keys(), ...b.keys()])].filter((n) => a.get(n) !== b.get(n)).sort();

async function assertUntouched(d: AdoptDeps, s: Step, before: Snapshot): Promise<void> {
  const changed = changedContainers(before, await snapshotProject(d, s.server, s.data!.project as string));
  if (changed.length) throw new PlanError(`Контейнеры проекта ${String(s.data!.project)} на сервере ${s.server} изменились за время процедуры: ${changed.join(', ')}. Процедура остановлена, проверьте их на сервере`);
}

const stackExists = async (client: StackApi, stack: string) => (await client.listStacks()).some((x) => x.name === stack);

/** Запрос на запись, чей исход решает перечитывание: ответ мог потеряться, а запрос примениться. */
export async function settle(write: Promise<unknown>, applied: () => Promise<boolean>, what: string): Promise<void> {
  let error: unknown;
  await write.catch((e: unknown) => { error = e; });
  if (await applied()) return;
  throw error ?? new PlanError(what);
}

const record = (d: AdoptDeps, s: Step) => writeAdoptedStacks(d.db, d.author, [...readAdoptedStacks(d.db).filter((x) => x.stack !== s.stack), s.data!.record as AdoptedStack]);

export async function applyAdopt(d: AdoptDeps, s: Step, before: Snapshot): Promise<void> {
  const config = s.data!.config as StackConfig;
  const project = s.data!.project as string;
  if (!before.size) throw new PlanError(`Проект ${project} на сервере ${s.server} не найден: контейнеров с таким именем проекта нет. Повторите обнаружение`);
  const same = async () => (await stackExists(d.client, s.stack)) && !adoptedDiff(config, (await d.client.getStack(s.stack)).config).length;
  record(d, s); // до CreateStack
  if (!(await same())) {
    const write = (await stackExists(d.client, s.stack)) ? d.client.updateStack(s.stack, config) : d.client.createStack(s.stack, config);
    await settle(write, same, `Komodo сохранил стек ${s.stack} не с теми параметрами`);
  }
  await assertUntouched(d, s, before);
}

/** before: null, если сервера в Komodo уже нет: контейнеры не проверить, и остановить их Komodo тоже не может. Ответ: замечание к шагу. */
export async function applyRelease(d: AdoptDeps, s: Step, before: Snapshot | null): Promise<string | undefined> {
  if (await stackExists(d.client, s.stack)) {
    const detached = async () => (await d.client.getStack(s.stack)).config.server_id === '';
    if (!(await detached())) await settle(d.client.updateStack(s.stack, { server_id: '' }), detached, `Стек ${s.stack} не отвязался от сервера, удаление остановило бы контейнеры`);
    await settle(d.client.deleteStack(s.stack), async () => !(await stackExists(d.client, s.stack)), `Komodo не удалил стек ${s.stack}`);
  }
  if (before) await assertUntouched(d, s, before);
  for (const name of s.data!.variables as string[]) {
    await d.client.deleteVariable(name).catch((e: unknown) => {
      if (!(e instanceof KomodoError && e.body.includes('no variable found'))) throw new Error(`Секрет ${name} не удалён из Komodo: ${msg(e)}`, { cause: e });
    });
  }
  writeAdoptedEnv(d.db, s.stack, null);
  writeAdoptedPin(d.db, s.stack, null); // файл закрепления остаётся на сервере, при новом принятии он попадёт в files
  record(d, s);
  return before ? undefined : `сервера ${s.server} в Komodo нет: состояние контейнеров не проверено`;
}
