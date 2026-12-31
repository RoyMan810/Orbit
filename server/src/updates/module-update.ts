// Процедура обновления модуля: одна для кнопки и автообновления.
// совместимость -> окно обслуживания -> бэкап pre_update -> upgrade_pre -> закрепление и выкатка -> health (хук и Docker) -> upgrade_post -> окно закрыто.
import { createHash } from 'node:crypto';
import { changeOf, changeVersion, foreignRefusal, inspect, installsOf, keepAddresses, manualCommand, overrideFile, tagOf, versionToPin, type AdoptedChange, type Addresses, type ChangeResult, type LiveInstall } from '../adoption/version.ts';
import { imageRef } from '../adoption/match.ts';
import { adoptedStacks, OVERRIDE, readAdoptedPins } from '../adoption/stacks.ts';
import { startBackup, appliedTopology, type BackupDeps } from '../backup/run.ts';
import { BackupError } from '../backup/job.ts';
import { runApply } from '../apply/apply.ts';
import { isMasked, readRoleSecrets } from '../monitoring/role-secrets.ts';
import type { Db } from '../db/index.ts';
import type { RunOptions } from '../hooks/runner.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import type { StackApi } from '../komodo/client.ts';
import { enqueue } from '../notifier/queue.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, PlanError, type Plan, type Step } from '../plan/plan.ts';
import { unifiedDiff } from '../plan/diff.ts';
import { missingDataWarnings, placedRoles, variableName } from '../render/context.ts';
import { renderTopology, type ImagePin } from '../render/render.ts';
import { type Topology, isAdopted } from '../topology/types.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { changing } from '../busy.ts';
import { currentOf, effectiveVersions, isFloating, readLock, readPins, removePin, setPin, type PinRow } from './pins.ts';
import { fetchDigest, isOlder, isVerified, releaseDigest } from './versions.ts';
import { msg, plain, shellQuote as q } from '../util.ts';

export const UPDATE_TERMINAL = 'orbit-update';
export const DEFAULT_WINDOW_MIN = 30;

export type BackupOutcome = { ok: true; backupId: number } | { ok: false; error: string };
export interface UpdateDeps extends BackupDeps {
  /** Клиент Komodo: служебного пользователя (автообновление, права Stack Write и Execute) или администратора (кнопка). */
  client: StackApi;
  hook?: RunOptions;
  /** Фон (автообновление): хуки берут секреты из файлов ролей каталога секретов, а не из Variables. */
  background?: boolean;
  poll?: { intervalMs?: number; timeoutMs?: number };
  /** Ожидание перед вторым замером RestartCount (по умолчанию 60 с). */
  healthWatchMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Подмена бэкапа pre_update в тестах. */
  backup?: (server: string, author: string) => Promise<BackupOutcome>;
  /** Подмена копии контроллера (scope ctl, pre_update) в тестах. */
  backupController?: (server: string, author: string) => Promise<BackupOutcome>;
  /** Восстановление копии для отката миграции (restore.ts); без неё откат возвращает 501. Бросает BackupError при отказе до запуска. */
  restore?: (a: RollbackRestore) => Promise<{ procedure_id: number; done: Promise<void> }>;
}
export interface RollbackRestore {
  backupId: number;
  author: string;
  /** Роли обновлённого модуля ("модуль.роль"): соседние роли сервера не восстанавливаются. */
  roles: string[];
  /** Вместо проверки health после восстановления: выкатка стека с прежним образом и health; приложение до неё остановлено. */
  finish: () => Promise<{ ok: boolean; detail: string }>;
}

export interface UpdateRequest {
  module: string;
  image: string;
  /** Нет: вернуть версию из images.lock (снять закрепление). */
  tag?: string;
  digest?: string;
  /** Принятый стек: закрепить версию, которая на нём сейчас работает (tag и digest не передаются). */
  stack?: string;
  /** Вместе со stack: не закрепить работающую версию, а вернуть закреплённую (расхождение). */
  restore?: boolean;
  confirm_unverified?: boolean;
  /** Автообновление: непроверенные версии не ставит никогда. */
  auto?: boolean;
}

export interface UpdatePlan {
  module: string;
  image: string;
  from: { tag: string; digest: string };
  to: { tag: string; digest: string };
  /** Закрепление снимается (возврат к images.lock). */
  unpin: boolean;
  verified: boolean;
  role: string;
  stacks: { stack: string; server: string; role: string; migrates_on_start: boolean }[];
  backup_servers: string[];
  /** Сервер-контроллер, чьи стеки обновляются без своего backup роли: перед обновлением делается копия контроллера (scope ctl). */
  controller_backup: string | null;
  window_minutes: number;
  /** Что останется без обновления и о чём знать до подтверждения. */
  notes: string[];
  steps: { id: string; stack: string; summary: string; diff?: string; dangerous: boolean }[];
  hash: string;
}
export class UpdateRefusal extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const migrates = (d: UpdateDeps, module: string, role: string) => !!d.registry.get(module)?.roles[role]?.migrates_on_start;

/** Возврат на прежний образ. С плавающего тега на версию порядок неизвестен: разрешён только тот же digest. */
const mayDowngrade = (from: { tag: string; digest: string }, to: { tag: string; digest: string }) =>
  isOlder(to.tag, from.tag) || (isFloating(from.tag) && !isFloating(to.tag) && from.digest !== to.digest);

/** Возвращает прежнее закрепление (или снимает, если его не было). */
export function restorePinOf(d: Pick<UpdateDeps, 'db'>, module: string, image: string, before: PinRow | null): void {
  if (before) setPin(d.db, { module: before.module, role: before.role, image: before.image, tag: before.tag, digest: before.digest, prev: before.prev_tag ? { tag: before.prev_tag, digest: before.prev_digest ?? '' } : null, verified: !!before.verified, author: before.author, at: before.created_at });
  else removePin(d.db, module, image);
}

/** Закрепления после замены записи (module, image): target = null убирает закрепление. */
function pinsWith(pins: PinRow[], module: string, image: string, target: ImagePin | null): ImagePin[] {
  return [...pins.filter((p) => !(p.module === module && p.image === image)), ...(target ? [target] : [])];
}

/** План обновления: проверки, затронутые стеки и шаги из обычного плана (то, что покажет интерфейс). Бросает UpdateRefusal. */
export async function planUpdate(d: UpdateDeps, req: UpdateRequest): Promise<UpdatePlan & { _pins: { before: PinRow | null; target: ImagePin | null }; _adopted: Record<string, AdoptedChange> }> {
  const t = appliedTopology(d.db);
  if (!t) throw new UpdateRefusal('not_applied', 'План ещё ни разу не применяли.');
  const mod = t.modules[req.module];
  if (!mod) throw new UpdateRefusal('module_off', `Модуль ${req.module} не включён.`);
  const lock = readLock(d.registry, req.module).find((i) => i.image === req.image);
  if (!lock) throw new UpdateRefusal('unknown_image', `Образа ${req.image} нет в images.lock модуля ${req.module}.`);
  const cur = currentOf(d.db, d.registry, req.module, req.image)!;
  const before = readPins(d.db).find((p) => p.module === req.module && p.image === req.image) ?? null;
  const pinning = req.stack !== undefined;
  const unpin = req.tag === undefined && !pinning;
  // возврат к images.lock относится только к стекам Orbit
  const installs = unpin ? [] : installsOf(t, d.registry, req.module, req.image).filter((i) => !pinning || i.stack === req.stack);
  // изменения принятых установок только по подтверждению администратора
  const adopted = req.auto ? installs.map((i): LiveInstall => ({ ...i, refusal: 'автообновление принятые установки не меняет: обновите её на экране «Обновления»', foreign: null, foreign_changed: false, pin: null, drifted: false, before: null, live: null, recorded: null, file: null })) : await inspect({ db: d.db, client: d.client, registry: d.registry, hook: d.hook }, t, installs);
  // до первого изменения чужой установки нужна копия: роль с данными, которые Orbit скопировать не может, не меняется
  for (const i of adopted) if (!i.refusal && d.registry.get(req.module)!.roles[i.role].backup && !placedRoles(t, d.registry).some((p) => p.server.id === i.server && p.name === i.role && p.role.backup)) i.refusal = 'Orbit не может сделать копию её данных: база не определена';
  let to = { tag: lock.tag, digest: lock.digest };
  if (pinning) to = req.restore ? restoreTarget(d, req, adopted[0]) : await pinTarget(d, req, adopted[0]);
  else if (!unpin) {
    const tag = req.tag!;
    if (isFloating(tag) && !mod.allow_latest) throw new UpdateRefusal('floating_tag', `Тег ${tag} плавающий: он допустим только при allow_latest модуля.`);
    let digest = releaseDigest(d.registry, req.module, req.image, tag) ?? req.digest;
    if (!digest) {
      const known = d.db.prepare('SELECT available_digest FROM versions WHERE module = ? AND image = ? AND available_tag = ?').get(req.module, req.image, tag) as { available_digest: string | null } | undefined;
      try {
        digest = known?.available_digest || (await fetchDigest(fetch, req.image, tag));
      } catch (e) {
        throw new UpdateRefusal('digest_unknown', `Digest тега ${tag} не получен: ${msg(e)}`);
      }
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new UpdateRefusal('bad_digest', 'Digest должен быть вида sha256:<64 hex>.');
    to = { tag, digest };
  }
  // закрепляется то, что уже работает: новой версии нет
  const verified = unpin || pinning || isVerified(d.registry, req.module, req.image, to.tag);
  // нарушение совместимости снимается только для непроверенной версии и только явным флагом; автообновление не снимает
  if (!verified && (req.auto || !req.confirm_unverified)) {
    throw new UpdateRefusal('unverified', req.auto ? `Версия ${to.tag} не проверена: автообновление её не ставит.` : `Версия ${to.tag} не проверена (нет в images.lock и compat.yaml). Для установки нужен confirm_unverified.`);
  }
  const target: ImagePin | null = unpin ? null : { module: req.module, image: req.image, ...to };
  const pins = pinsWith(readPins(d.db), req.module, req.image, target);
  // затронутые стеки: те, чей отрисованный compose ссылается на образ
  const why = (i: LiveInstall) => i.refusal ?? i.foreign ?? (i.drifted ? 'версия на сервере расходится с закреплением Orbit: закрепите работающую версию заново' : !i.pin ? 'сначала закрепите работающую версию' : i.pin.digest === to.digest ? 'уже на этой версии' : isOlder(to.tag, i.pin.tag) ? `работает более новая версия ${i.pin.tag}` : migrates(d, req.module, i.role) && mayDowngrade(i.pin, to) ? `работает ${i.pin.tag}, и неизвестно, новее ли версия ${to.tag}` : null);
  const change = adopted.filter((i) => pinning || !why(i));
  // стек Orbit, уже стоящий на этой версии, ради принятой установки не передеплоивается и не закрепляется
  const stacks = pinning || (change.length && cur.digest === to.digest) ? [] : stacksUsing(t, d.registry, req.module, req.image);
  const left = adopted.filter((i) => !change.includes(i)).map((i) => `${i.role} на сервере ${i.server} (проект ${i.project}): ${why(i)}`);
  if (!stacks.length && !change.length && left.length) throw new UpdateRefusal('adopted', `Обновлять нечего. ${left.join('. ')}.`);
  if (!stacks.length && !change.length && placedRoles(t, d.registry).some((p) => p.moduleId === req.module && isAdopted(p.server, p.name))) throw new UpdateRefusal('adopted', `Роли модуля ${req.module} приняты, и этот образ Orbit у них не обновляет: обновите его на сервере сами.`);
  if (!stacks.length && !change.length) throw new UpdateRefusal('no_stacks', `Образ ${req.image} не используется ни одной ролью модуля ${req.module} в применённых настройках.`);
  // фон: хукам обновления нужны сохранённые секреты ролей; проверка до любых изменений (копия, окно, выкатка)
  if (req.auto) {
    for (const s of stacks) {
      const need = d.registry.get(s.module)?.roles[s.role]?.update_secrets ?? [];
      if (!need.length) continue;
      const have = (await readRoleSecrets(d.config.secretsDir, s.server, s.module, s.role)) ?? {};
      const lack = need.filter((k) => !have[k] || isMasked(have[k]));
      if (!lack.length) continue;
      // Variable нет вовсе: план администратора файл не заполнит, нужно создать секрет (у принятой установки ADMIN_PASSWORD в Orbit не задаётся: поля формы нет)
      const known = await Promise.resolve().then(() => d.client.listVariables()).then((l) => new Set(l.map((v) => v.name)), () => null);
      const absent = known ? lack.filter((k) => !known.has(variableName(s.module, k))) : [];
      if (absent.length) {
        throw new UpdateRefusal('role_secrets_missing', `Секрета ${absent.join(', ')} роли ${s.module}.${s.role} (сервер ${s.server}) нет в Komodo: Variable ${absent.map((k) => variableName(s.module, k)).join(', ')}. Пока её нет, обновление в фоне невозможно. В Orbit значение не задаётся: создайте секретную Variable в Komodo (у ADMIN_PASSWORD это пароль администратора панели) и примените план, он перенесёт значение в файл роли.`);
      }
      throw new UpdateRefusal('role_secrets_missing', `Секреты роли ${s.module}.${s.role} (сервер ${s.server}) для обновления в фоне не сохранены (${lack.join(', ')}): примените план от имени администратора, шаг «записать файлы ролей» их сохранит.`);
    }
  }
  // прежний образ на мигрированной базе не запускают; откат с восстановлением копии идёт мимо плана (rollbackDeploy)
  if (mayDowngrade(cur, to) && stacks.some((s) => migrates(d, s.module, s.role)) && !returnedByHand(d.db, req.module, req.image, to.digest)) {
    throw new UpdateRefusal('downgrade', `${isFloating(cur.tag) ? `Перейти с ${cur.tag} на ${to.tag} нельзя, неизвестно, какая версия новее` : `Понизить ${cur.tag} до ${to.tag} нельзя`}: роль мигрирует базу данных при старте, прежний образ на ней не запускают. Восстановите данные из копии, снятой до обновления.`);
  }
  const names = new Set(stacks.map((s) => s.name));
  let plan: Plan;
  try {
    plan = buildPlan({ topology: t, applied: t, registry: d.registry, pins, viaUpdate: [...names], komodo: await fetchKomodoState(d.client, orbitStackNames(t, t, d.registry)) });
  } catch (e) {
    if (e instanceof PlanError) throw new UpdateRefusal('plan_failed', e.message);
    throw new UpdateRefusal('komodo_unavailable', `Komodo не ответил, план не построен: ${msg(e)}`);
  }
  const steps: UpdatePlan['steps'] = plan.steps.filter((s) => names.has(s.stack)).map((s) => ({ id: s.id, stack: s.stack, summary: s.summary, ...(s.diff ? { diff: s.diff } : {}), dangerous: s.dangerous }));
  const changes = Object.fromEntries(change.map((i) => [i.stack, changeOf(i, req.image, to)]));
  for (const i of change) {
    const c = changes[i.stack];
    const role = d.registry.get(req.module)!.roles[i.role];
    steps.push({
      id: `${i.stack}:adopted.version`, stack: i.stack, dangerous: !!role.restart_dangerous || !!role.migrates_on_start || i.live!.built,
      summary: `${req.restore ? 'Вернуть версию, закреплённую в Orbit,' : pinning ? (i.live!.built ? 'Заменить образ, собранный на сервере, опубликованным той же версии' : 'Закрепить работающую версию') : 'Сменить закреплённую версию'} в ${i.entry.run_directory}/${OVERRIDE} и передеплоить проект ${i.project}: контейнер ${c.main} будет пересоздан. Если compose-файлы или .env меняли после последнего запуска, эти изменения тоже вступят в силу`,
      diff: unifiedDiff(c.before ? overrideFile(c.service, c.image, c.before) : '', overrideFile(c.service, c.image, to), 'сейчас', 'будет'),
    });
    const command = manualCommand(i.entry);
    if (command) left.push(`Проект ${i.project} на сервере ${i.server}: вручную запускайте его так: ${command}. Без файла ${OVERRIDE} compose вернёт прежний образ`);
  }
  left.push(...missingDataWarnings(t, d.registry).filter((w) => change.some((i) => w.startsWith(`Роль ${i.role} на сервере ${i.server}:`))));
  const github = d.registry.get(req.module)!.updates?.sources.find((s) => s.image === req.image)?.github;
  if (change.length && !pinning && github) left.push(`Если новая версия требует изменить compose-файл или .env, Orbit этого не делает: проверьте описание релиза, https://github.com/${github}/releases`);
  const all = [...stacks.map((s) => ({ stack: s.name, server: s.server, role: s.role, migrates_on_start: migrates(d, s.module, s.role) })), ...change.map((i) => ({ stack: i.stack, server: i.server, role: i.role, migrates_on_start: (!pinning || !!req.restore) && migrates(d, req.module, i.role) }))];
  const from = stacks.length ? { tag: cur.tag, digest: cur.digest } : pinning ? { tag: change[0].live!.built ? `${change[0].live!.version} (собран на сервере)` : req.restore ? change[0].live!.version ?? (imageRef(change[0].live!.image).tag || 'latest') : to.tag, digest: change[0].live!.digest ?? '' } : { tag: change[0].pin!.tag, digest: change[0].pin!.digest };
  const backupServers = [...new Set(placedRoles(t, d.registry).filter((p) => p.moduleId === req.module && p.role.backup && all.some((s) => s.server === p.server.id && s.role === p.name)).map((p) => p.server.id))];
  const out = {
    module: req.module, image: req.image, from, to, unpin, verified, role: lock.role ?? '',
    stacks: all,
    backup_servers: backupServers,
    controller_backup: stacks.find((s) => t.servers.find((x) => x.id === s.server)?.roles.includes('controller') && !d.registry.get(s.module)?.roles[s.role]?.backup)?.server ?? null,
    window_minutes: t.maintenance?.update_window_minutes ?? DEFAULT_WINDOW_MIN,
    notes: left,
    steps,
    hash: '',
    _pins: { before, target },
    _adopted: changes,
  };
  out.hash = createHash('sha256').update(JSON.stringify({ ...out, _pins: undefined, _adopted: undefined, hash: undefined })).digest('hex');
  return out;
}

/** «Решено вручную» по последнему обновлению образа: прежний образ и данные администратор уже вернул, снятие закрепления лишь догоняет это. */
function returnedByHand(db: Db, module: string, image: string, digest: string): boolean {
  const row = db.prepare("SELECT details FROM procedures WHERE kind = 'module.update' AND json_extract(details, '$.module') = ? AND json_extract(details, '$.image') = ? ORDER BY id DESC LIMIT 1").get(module, image) as { details: string } | undefined;
  const det = row ? (JSON.parse(row.details) as { resolved_manually?: boolean; from?: { digest: string } }) : null;
  return !!det?.resolved_manually && det.from?.digest === digest;
}

/** Версия, которую закрепит запрос stack: та же, что работает; у собранного на сервере образа опубликованный образ этой версии. */
async function pinTarget(d: UpdateDeps, req: UpdateRequest, i: LiveInstall | undefined): Promise<{ tag: string; digest: string }> {
  if (!i) throw new UpdateRefusal('no_stacks', `Принятого стека ${req.stack} с образом ${req.image} в применённых настройках нет.`);
  if (i.refusal) throw new UpdateRefusal('adopted', `Закрепить версию нельзя: ${i.refusal}.`);
  if (i.pin) throw new UpdateRefusal('already_pinned', `Версия ${i.pin.tag} уже закреплена.`);
  const v = versionToPin(d.registry, req.module, req.image, i);
  if (v.refusal !== undefined) throw new UpdateRefusal('adopted', `Закрепить версию нельзя: ${v.refusal}.`);
  let digest: string;
  try {
    digest = v.digest ?? releaseDigest(d.registry, req.module, req.image, v.tag) ?? (await fetchDigest(fetch, req.image, v.tag));
  } catch (e) {
    throw new UpdateRefusal('digest_unknown', `Опубликованный образ ${req.image}:${v.tag} не получен: ${msg(e)}`);
  }
  if (i.foreign) throw new UpdateRefusal('adopted', `Закрепить версию нельзя: ${foreignRefusal(i, req.image, { tag: v.tag, digest })}`);
  return { tag: v.tag, digest };
}

/** «Вернуть»: закреплённая версия вместо той, что запустили мимо Orbit. */
function restoreTarget(d: UpdateDeps, req: UpdateRequest, i: LiveInstall | undefined): { tag: string; digest: string } {
  const pin = req.stack ? readAdoptedPins(d.db)[req.stack] : undefined;
  if (!i || pin?.image !== req.image) throw new UpdateRefusal('no_stacks', `Orbit не закреплял версию ${req.image} у стека ${req.stack}: возвращать нечего.`);
  if (i.refusal) throw new UpdateRefusal('adopted', `Вернуть версию нельзя: ${i.refusal}.`);
  if (i.pin) throw new UpdateRefusal('already_pinned', `Закреплённая версия ${pin.tag} уже работает.`);
  if (i.foreign) throw new UpdateRefusal('adopted', `Вернуть версию нельзя: ${foreignRefusal(i, req.image, pin)}`);
  // базу более новая версия уже перевела на свою схему: прежний образ на ней не запускают
  if (migrates(d, req.module, i.role) && i.live!.digest !== pin.digest) {
    const now = i.live!.version && tagOf(d.registry, req.module, req.image, i.live!.version);
    // теги не вида X.Y.Z сравнить нельзя: пропускается только доказанное
    if (!now || (now !== pin.tag && !isOlder(now, pin.tag))) throw new UpdateRefusal('downgrade', `Вернуть версию ${pin.tag} нельзя: сейчас работает ${now ? `${now}, а не более старая версия` : 'версия, номер которой неизвестен'}, и она могла изменить базу данных. Закрепите работающую версию или восстановите данные из копии, снятой до смены версии.`);
  }
  return { tag: pin.tag, digest: pin.digest };
}

const running = new Set<string>();
export const isUpdating = (module: string) => running.has(module);
export const anyUpdating = () => running.size > 0;

/** Занимает модуль на время процедуры, которая деплоит его стеки. Возвращает освобождение; бросает UpdateRefusal, если занято. */
export function claimModule(db: Db, module: string): () => void {
  if (running.has(module)) throw new UpdateRefusal('busy', `Модуль ${module} уже обновляется.`);
  const why = changing(db, 'module');
  if (why) throw new UpdateRefusal('busy', `Идёт ${why}: обновление модуля можно начать после.`);
  running.add(module);
  return () => void running.delete(module);
}

export interface StackOutcomeRow { stack: string; server: string; state: string }

export type UpdateResult = 'succeeded' | 'partial' | 'rolled_back' | 'needs_restore' | 'failed' | 'unknown';
interface StackOutcome { stack: string; server: string; state: 'updated' | 'rolled_back' | 'needs_restore' | 'skipped' | 'failed' | 'unknown'; detail?: string }

/** Запуск процедуры. Бросает UpdateRefusal, если модуль уже обновляется; возвращает id и промис завершения (не отклоняется). */
export function startUpdate(d: UpdateDeps, p: Awaited<ReturnType<typeof planUpdate>>, author: string): { id: number; done: Promise<UpdateResult> } {
  const release = claimModule(d.db, p.module);
  const details: Record<string, unknown> = { module: p.module, image: p.image, from: p.from, to: p.to, unpin: p.unpin, before_pin: p._pins.before, adopted: p._adopted, stacks: [] };
  const id = startProcedure(d.db, 'module.update', author, details);
  const save = () => d.db.prepare('UPDATE procedures SET details = ? WHERE id = ?').run(JSON.stringify(details), id);
  const done = execute(d, p, id, author, details, save).finally(release);
  return { id, done };
}

async function execute(d: UpdateDeps, p: Awaited<ReturnType<typeof planUpdate>>, id: number, author: string, details: Record<string, unknown>, save: () => void): Promise<UpdateResult> {
  const versionsBefore = JSON.stringify(effectiveVersions(d.db, d.registry));
  const windowId = openWindow(d, p);
  const outcomes: StackOutcome[] = [];
  const warnings: string[] = [];
  let result: UpdateResult;
  let error: string | undefined;
  let backupId: number | undefined;
  const backupIds: Record<string, number> = {};
  try {
    const servers = await d.client.listServers().catch(() => []);
    const down = new Set(servers.filter((s) => s.info?.state && s.info.state !== 'Ok').map((s) => s.name));
    // бэкапы независимых серверов
    const backups = new Map<string, BackupOutcome>();
    await Promise.all(p.backup_servers.filter((s) => !down.has(s)).map(async (s) => backups.set(s, await (d.backup ?? ((sv, a) => defaultBackup(d, sv, a)))(s, author))));
    // копия контроллера для его стеков (ingress, Gatus) без backup у роли: после копий сервисов, чтобы не занять сервер дважды
    let ctlBackup: BackupOutcome | null = null;
    if (p.controller_backup && !down.has(p.controller_backup)) ctlBackup = await (d.backupController ?? ((sv, a) => defaultBackup(d, sv, a, 'controller')))(p.controller_backup, author);
    const pinsBefore = p._pins.before;
    // адреса до первого деплоя: с ними сверяются откат и «прежний digest с восстановлением копии»
    const first: Record<string, Addresses> = {};
    details.addresses = first;
    const apply = async (back: boolean, st: UpdatePlan['stacks'][number]): Promise<Deployed> => {
      const c = p._adopted[st.stack];
      if (c) {
        const r = await deployAdopted(d, st.stack, c, back, first[st.stack]);
        if (r.addresses !== undefined && !(st.stack in first)) first[st.stack] = r.addresses;
        return r;
      }
      return deployStack(d, p.module, st, back ? backPins : toPins, author, id);
    };
    let pinned = false;
    const pinTarget = () => {
      if (pinned) return;
      pinned = true;
      if (p.unpin) removePin(d.db, p.module, p.image);
      else setPin(d.db, { module: p.module, role: p.role, image: p.image, tag: p.to.tag, digest: p.to.digest, prev: p.from, verified: p.verified, author });
    };
    const restorePin = () => restorePinOf(d, p.module, p.image, pinsBefore);
    const toPins = pinsWith(readPins(d.db), p.module, p.image, p._pins.target);
    // прежняя версия: прежнее закрепление, а без него images.lock (рендер без pin)
    const backPins = pinsWith(readPins(d.db), p.module, p.image, pinsBefore ? { module: p.module, image: p.image, tag: pinsBefore.tag, digest: pinsBefore.digest } : null);
    stop: for (const st of p.stacks) {
      const push = (o: Omit<StackOutcome, 'stack' | 'server'>) => {
        outcomes.push({ stack: st.stack, server: st.server, ...o });
        details.stacks = outcomes;
        save();
      };
      if (down.has(st.server)) {
        warnings.push(`сервер ${st.server} недоступен: стек ${st.stack} пропущен`);
        push({ state: 'skipped', detail: 'сервер недоступен' });
        continue;
      }
      if (ctlBackup && !ctlBackup.ok && st.server === p.controller_backup && !d.registry.get(p.module)?.roles[st.role]?.backup) {
        warnings.push(`копия контроллера не сделана (${ctlBackup.error}): стек ${st.stack} не обновляется`);
        push({ state: 'skipped', detail: `нет копии контроллера: ${ctlBackup.error}` });
        continue;
      }
      const b = backups.get(st.server);
      const adopted = !!p._adopted[st.stack];
      if (b && !b.ok && (st.migrates_on_start || adopted)) {
        warnings.push(`бэкап pre_update сервера ${st.server} не сделан (${b.error}): роль ${st.role} ${adopted ? 'принятой установки' : 'с миграциями'} не обновляется`);
        push({ state: 'skipped', detail: `нет бэкапа: ${b.error}` });
        continue;
      }
      if (b?.ok) backupIds[st.server] = backupId = b.backupId;
      else if (b && !b.ok) warnings.push(`бэкап pre_update сервера ${st.server} не сделан: ${b.error}`);
      if (!adopted) pinTarget();
      const r = await apply(false, st);
      if (r.state === 'ok') {
        if (r.detail) warnings.push(`${st.stack}: ${r.detail}`);
        push({ state: 'updated' });
        continue;
      }
      if (r.state === 'unknown') {
        push({ state: 'unknown', detail: r.detail });
        error = r.detail;
        break stop;
      }
      // контейнер не тронут, файлы возвращены: откатывать и восстанавливать нечего
      if (r.deployed === false) {
        push({ state: 'failed', detail: r.detail });
        error = `${st.stack}: ${r.detail}`;
        break stop;
      }
      // сбой выкатки или health
      if (st.migrates_on_start) {
        backupId = b?.ok ? b.backupId : undefined; // копия именно этого сервера: откат берёт её, а не последнюю из других серверов
        push({ state: 'needs_restore', detail: r.detail });
        error = `${st.stack}: ${r.detail}. Роль мигрирует БД при старте: автоматического отката нет, нужно «прежний digest и восстановление бэкапа pre_update»${b?.ok ? ` (копия #${b.backupId})` : ''}`;
        break stop;
      }
      const back = await apply(true, st);
      if (back.state === 'ok') push({ state: 'rolled_back', detail: [r.detail, back.detail].filter(Boolean).join('; после отката: ') });
      else {
        push({ state: back.state === 'unknown' ? 'unknown' : 'failed', detail: `${r.detail}; откат не удался: ${back.detail}` });
        error = `${st.stack}: ${r.detail}; откат на прежний digest не удался: ${back.detail}`;
        break stop;
      }
    }
    const count = (s: StackOutcome['state']) => outcomes.filter((o) => o.state === s).length;
    if (outcomes.some((o) => o.state === 'unknown')) result = 'unknown';
    else if (count('needs_restore')) result = 'needs_restore';
    else if (count('failed')) result = 'failed';
    else if (count('updated') === p.stacks.length) result = 'succeeded';
    else if (count('updated')) result = 'partial';
    else result = count('rolled_back') ? 'rolled_back' : 'failed';
    // закрепление остаётся, только если хоть один стек работает на новой версии (или ждёт решения по миграции)
    if (pinned && !outcomes.some((o) => !p._adopted[o.stack] && (o.state === 'updated' || o.state === 'needs_restore' || o.state === 'unknown'))) restorePin();
    if (result === 'partial') error = `обновлены не все стеки: ${outcomes.filter((o) => o.state !== 'updated').map((o) => `${o.stack} (${o.state}${o.detail ? `: ${o.detail}` : ''})`).join('; ')}`;
    if (result === 'rolled_back') error = `новая версия не прошла проверку, выполнен откат на прежний digest: ${outcomes.map((o) => `${o.stack}: ${o.detail ?? ''}`).join('; ')}`;
    if (result === 'failed' && !error) error = outcomes.map((o) => `${o.stack}: ${o.detail ?? o.state}`).join('; ') || 'обновление не выполнено';
  } catch (e) {
    result = 'unknown';
    error = `исход неизвестен: ${msg(e)}`;
    d.log.error({ module: p.module, err: msg(e) }, 'обновление: непредвиденный сбой');
  }
  // при сбое с миграцией окно остаётся до решения администратора (откат через /rollback или удаление окна на экране окон).
  // Длительность максимальная по схеме окон (10080 мин = 7 суток): окно не «закрывается само» раньше решения, но и не вечное
  if (result === 'needs_restore' && windowId !== null) {
    d.db.prepare('UPDATE maintenance_windows SET duration_minutes = 10080 WHERE id = ?').run(windowId);
    details.window_id = windowId;
    details.window_note = 'Окно обслуживания открыто на максимальный срок (7 суток) до решения: успешный откат или удаление окна на экране окон закрывают его.';
  } else closeWindow(d.db, windowId);
  details.result = result;
  details.warnings = warnings;
  details.backup_ids = backupIds;
  if (result === 'needs_restore') Object.assign(details, { needs_restore: true, backup_id: backupId ?? null });
  save();
  // действующие версии сменились (вручную или автообновлением) при любом итоге; needs_restore пишет ревизию после решения (updates/routes.ts)
  const applied = appliedTopology(d.db);
  const versions = effectiveVersions(d.db, d.registry);
  if (applied && result !== 'needs_restore' && JSON.stringify(versions) !== versionsBefore) {
    addRevision(d.db, author, `Обновления: ${p.module}, ${p.image} ${p.from.tag} → ${p.to.tag}`, { module: p.module, image: p.image, from: p.from.tag, to: p.to.tag, procedure: id, result }, { topology: applied, versions });
  }
  if (result === 'succeeded') {
    finishProcedure(d.db, id, 'succeeded');
    // модуль обновлён (вручную или автоматически): отказ автообновления устарел
    d.db.prepare('DELETE FROM settings WHERE key = ?').run(`updates.auto_refusal.${p.module}`);
  } else finishProcedure(d.db, id, result === 'unknown' ? 'unknown' : 'failed', [error, ...warnings].filter(Boolean).join('; '));
  enqueue(d.db, 'update.result', { module: p.module, image: p.image, from: p.from.tag, to: p.to.tag, result, error: error ?? '', warnings, procedure_id: id, backup_id: backupId ?? null });
  return result;
}

/**
 * Выкатка стека с прежним образом для отката миграции (после восстановления копии; приложение к этому моменту остановлено флагом no_start).
 * Образ берётся из прежнего закрепления (или images.lock) явным списком закреплений, затем docker health. Закрепление в хранилище
 * возвращается только после успеха и только если нет других стеков на новой версии (иначе им грозит возврат без процедуры, см. план).
 */
export async function rollbackDeploy(d: UpdateDeps, a: { module: string; image: string; before: PinRow | null; st: { stack: string; server: string; role: string }; outcomes: StackOutcomeRow[]; parent: number; author: string; adopted?: AdoptedChange; addresses?: Addresses }): Promise<{ ok: boolean; detail: string }> {
  if (a.adopted) {
    const r = await deployAdopted(d, a.st.stack, a.adopted, true, a.addresses);
    return r.state === 'ok' ? { ok: true, detail: r.detail } : { ok: false, detail: `выкатка прежнего образа: ${r.detail}${r.applied ? '. Прежняя версия и данные уже возвращены: восстанавливать копию ещё раз не нужно' : ''}` };
  }
  const backPins = pinsWith(readPins(d.db), a.module, a.image, a.before ? { module: a.module, image: a.image, tag: a.before.tag, digest: a.before.digest } : null);
  const r = await deployStack(d, a.module, { ...a.st, migrates_on_start: migrates(d, a.module, a.st.role) }, backPins, a.author, a.parent, true).catch((e: unknown) => ({ state: 'unknown' as const, detail: `исход неизвестен: ${msg(e)}` }));
  if (r.state !== 'ok') return { ok: false, detail: `выкатка прежнего образа: ${r.detail}` };
  if (!a.outcomes.some((o) => o.stack !== a.st.stack && o.state === 'updated')) restorePinOf(d, a.module, a.image, a.before);
  return { ok: true, detail: '' };
}

export function openWindow(d: UpdateDeps, p: { module: string; stacks: { server: string; role: string }[]; window_minutes: number }): number | null {
  if (!appliedTopology(d.db)) return null;
  return insertWindow(d, `Обновление ${p.module}`, p.stacks.map((s) => `service:${s.server}:${p.module}.${s.role}`), p.window_minutes);
}
export function insertWindow(d: Pick<UpdateDeps, 'db' | 'now'>, title: string, scope: string[], minutes: number): number {
  const r = d.db.prepare('INSERT INTO maintenance_windows (title, starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(title, (d.now ?? (() => new Date()))().toISOString(), minutes, 'none', JSON.stringify(scope), new Date().toISOString());
  return Number(r.lastInsertRowid);
}
export const closeWindow = (db: Db, id: number | null) => void (id !== null && db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(id));

/** Бэкап pre_update сервера и ожидание итога; scope controller: копия контроллера (обновление контроллера). */
export async function defaultBackup(d: BackupDeps, server: string, author: string, scope: 'service' | 'controller' = 'service'): Promise<BackupOutcome> {
  const last = () => (d.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM backups WHERE server = ? AND level = 'pre_update'").get(server) as { id: number }).id;
  const was = last();
  try {
    const { id, done } = startBackup(d, server, 'pre_update', author, { scope });
    await done;
    const proc = d.db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(id) as { status: string; error: string | null };
    const now = last();
    if (proc.status === 'succeeded' && now > was) return { ok: true, backupId: now };
    return { ok: false, error: proc.error ?? 'копия не записана' };
  } catch (e) {
    if (e instanceof BackupError) return { ok: false, error: e.message };
    return { ok: false, error: msg(e) };
  }
}

/** deployed false: контейнер принятой установки не менялся. */
export interface Deployed { state: 'ok' | 'failed' | 'unknown'; detail: string; deployed?: boolean; /** Принятая установка: адреса контейнеров до первого деплоя, с ними сверяется и откат. */ addresses?: Addresses; /** Новое состояние работает, не удался только возврат адресов. */ applied?: boolean }

/** Принятая роль: файл закрепления, деплой, контейнеры роли. Хуки модуля рассчитаны на шаблоны Orbit и здесь не запускаются. */
async function deployAdopted(d: UpdateDeps, stack: string, c: AdoptedChange, back: boolean, first?: Addresses): Promise<Deployed> {
  const t = appliedTopology(d.db)!;
  return adoptedHealth(d, t, stack, c, await changeVersion(d, t, stack, c, back, first));
}

/** Итог деплоя принятой роли с учётом здоровья её контейнеров. */
export async function adoptedHealth(d: UpdateDeps, t: Topology, stack: string, c: Pick<AdoptedChange, 'role' | 'main' | 'healthy'>, r: ChangeResult): Promise<Deployed> {
  if (r.state !== 'ok') return r;
  const { server, project, entry } = adoptedStacks(t).find((x) => x.stack === stack)!;
  const healthy = async (): Promise<Deployed | null> => {
    const dh = await dockerHealth(d, server, project, entry.roles[c.role].containers);
    if (!dh.ok) return { state: 'failed', detail: dh.detail, addresses: r.addresses };
    // healthcheck контейнера учитывается, только если до смены он проходил: иначе откат ничего бы не исправил
    if (c.healthy) {
      const h = await containerHealth(d, server, c.main);
      if (h === 'starting') return { state: 'unknown', detail: `исход неизвестен: healthcheck контейнера ${c.main} не завершился за 5 минут` };
      if (h !== 'healthy') return { state: 'failed', detail: `healthcheck контейнера ${c.main}: ${h}`, addresses: r.addresses };
    }
    return null;
  };
  let kept: { restarted: boolean; note: string };
  try {
    const bad = await healthy();
    if (bad) return bad;
  } catch (e) {
    return { state: 'unknown', detail: `исход неизвестен: ${msg(e)}` };
  }
  // деплой удался: сбой возврата адресов не повод откатывать версию или базу
  const broke = (why: string): Deployed => ({ state: 'unknown', applied: true, detail: `деплой прошёл проверку, но после перезапуска контейнеров ради прежних внутренних адресов: ${why}` });
  try {
    kept = await keepAddresses(d, t, server, r.addresses ?? null);
    const bad = kept.restarted ? await healthy() : null;
    if (bad) return broke(bad.detail);
  } catch (e) {
    return broke(msg(e));
  }
  return { state: 'ok', detail: [r.others.length ? `вместе с ${c.main} изменились контейнеры ${r.others.join(', ')}` : '', kept.note].filter(Boolean).join('; '), addresses: r.addresses };
}

/** Итог healthcheck, когда он вышел из starting (до 5 минут). */
async function containerHealth(d: UpdateDeps, server: string, container: string): Promise<string> {
  let state = 'starting';
  for (let i = 0; i < 60 && state === 'starting'; i++) {
    if (i) await (d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(5000);
    const r = await d.client.executeTerminal(server, `docker inspect -f 'health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' ${q(container)}`, UPDATE_TERMINAL, 60_000);
    if (r.exitCode === null) throw new Error(`healthcheck контейнера ${container}: код выхода не получен`);
    state = r.lines.map((l) => /health=(\w+)/.exec(plain(l))?.[1]).find(Boolean) ?? 'не прочитан';
  }
  return state;
}

/** Один стек: upgrade_pre, обычные шаги плана (файлы, деплой по итоговому Update, wire, health), проверка Docker, upgrade_post. */
async function deployStack(d: UpdateDeps, module: string, st: UpdatePlan['stacks'][number], pins: ImagePin[], author: string, parent: number, force = false): Promise<Deployed> {
  const manifest = d.registry.get(module)!;
  const stackPlan = async (): Promise<Plan> => {
    const t = appliedTopology(d.db)!;
    const plan = buildPlan({ topology: t, applied: t, registry: d.registry, pins, viaUpdate: [st.stack], komodo: await fetchKomodoState(d.client, orbitStackNames(t, t, d.registry)) });
    const mine = plan.steps.filter((s) => s.stack === st.stack);
    // force (откат): повтор после сбоя health даёт пустой план, но контейнеры могут быть остановлены: deploy принудительный
    const at = mine.findIndex((s) => s.kind === 'stack.deploy');
    if (force && at >= 0) mine[at] = { ...mine[at], data: { ...mine[at].data, force: true } };
    else if (force) {
      const wire = mine.findIndex((s) => s.kind === 'reload' || s.kind === 'hook');
      const step: Step = { id: deployId, server: st.server, stack: st.stack, kind: 'stack.deploy', summary: `Принудительно запустить стек ${st.stack} с прежним образом`, restarts: [], dangerous: false, data: { force: true } };
      mine.splice(wire < 0 ? mine.length : wire, 0, step);
    }
    return { ...plan, steps: [...hookStep('upgrade_pre'), ...mine] };
  };
  const hookStep = (hook: 'upgrade_pre' | 'upgrade_post'): Step[] =>
    manifest.hooks?.[hook] ? [{ id: `${st.stack}:hook:${hook}`, server: st.server, stack: st.stack, kind: 'hook', summary: `Хук ${hook} роли ${st.role}`, restarts: [], dangerous: false, data: { hook, module, role: st.role } }] : [];
  const deployId = `${st.stack}:stack.deploy`;
  let started = false; // деплой начат: контейнер мог запуститься с новой версией
  const run = async (plan: Plan, replan: () => Promise<Plan>) => {
    if (!plan.steps.length) return 'succeeded' as const;
    const t = appliedTopology(d.db)!;
    const procedure = startProcedure(d.db, 'update.deploy', author, { stack: st.stack, parent });
    // топологию обновление не меняет: applied не пишется, иначе снимок t затрёт применение, закончившееся раньше
    return runApply({ db: d.db, client: d.client, registry: d.registry, topology: t, applied: t, plan, replan, author, procedure, recordApplied: false, emit: (e) => { started ||= e.type === 'step' && e.id === deployId; }, hookOptions: d.hook, poll: d.poll, ...(d.background ? { roleSecretsDir: d.config.secretsDir } : {}) });
  };
  let plan: Plan;
  try {
    plan = await stackPlan();
  } catch (e) {
    return { state: 'failed', deployed: false, detail: `план выкатки не построен (ничего не изменено): ${msg(e)}` };
  }
  const r = await run(plan, stackPlan).catch(() => 'unknown' as const);
  // деплой был в плане, но до него не дошло: контейнер прежний. Плана без деплоя это не касается: новая версия уже могла работать
  const untouched = !started && plan.steps.some((s) => s.id === deployId);
  if (r !== 'succeeded') return { state: r === 'unknown' ? 'unknown' : 'failed', ...(untouched ? { deployed: false } : {}), detail: lastError(d.db, st.stack) };
  try {
    const project = manifest.roles[st.role].stack?.project_name;
    const dh = project ? await dockerHealth(d, st.server, project) : { ok: true, detail: '' };
    if (!dh.ok) return { state: 'failed', detail: dh.detail };
    const post = await run({ steps: hookStep('upgrade_post'), hash: '' }, async () => ({ steps: hookStep('upgrade_post'), hash: '' }));
    return post === 'succeeded' ? { state: 'ok', detail: '' } : { state: post === 'unknown' ? 'unknown' : 'failed', detail: lastError(d.db, st.stack) };
  } catch (e) {
    // обрыв терминала после выкатки: состояние контейнеров неизвестно, откат не делается
    return { state: 'unknown', detail: `исход неизвестен: ${msg(e)}` };
  }
}

const lastError = (db: Db, stack: string): string =>
  ((db.prepare("SELECT error FROM procedures WHERE kind = 'update.deploy' AND json_extract(details, '$.stack') = ? ORDER BY id DESC LIMIT 1").get(stack) as { error: string | null } | undefined)?.error) ?? 'выкатка не удалась';

/** containers: только эти контейнеры (в принятом проекте могут стоять посторонние остановленные). Контейнеры стека running и RestartCount не растёт за healthWatchMs: бот в цикле падений тоже «running». */
export async function dockerHealth(d: Pick<UpdateDeps, 'healthWatchMs' | 'sleep'> & { client: Pick<StackApi, 'executeTerminal'>; terminal?: string }, server: string, project: string, containers?: string[]): Promise<{ ok: boolean; detail: string }> {
  const cmd = `docker inspect -f '{{.Name}} {{.State.Status}} {{.RestartCount}}' ${containers ? containers.map(q).join(' ') : `$(docker compose -p ${q(project)} ps -a -q)`}`;
  const snap = async () => {
    const r = await d.client.executeTerminal(server, cmd, d.terminal ?? UPDATE_TERMINAL, 2 * 60_000);
    if (r.exitCode === null) throw new Error(`проверка Docker на ${server}: код выхода не получен`);
    const items = r.lines.map(plain).flatMap((l) => {
      const m = /^\/?([\w.-]+) (\w+) (\d+)$/.exec(l);
      return m ? [{ name: m[1], state: m[2], restarts: Number(m[3]) }] : [];
    });
    return { items, exitCode: r.exitCode };
  };
  const a = await snap();
  if (a.exitCode !== 0 || !a.items.length) return { ok: false, detail: `контейнеры стека ${project} не найдены или docker inspect не удался` };
  const bad = a.items.filter((c) => c.state !== 'running');
  if (bad.length) return { ok: false, detail: `контейнеры не running: ${bad.map((c) => `${c.name}=${c.state}`).join(', ')}` };
  await (d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(d.healthWatchMs ?? 60_000);
  const b = await snap();
  const grow = b.items.filter((c) => c.state !== 'running' || c.restarts > (a.items.find((x) => x.name === c.name)?.restarts ?? 0));
  if (b.exitCode !== 0 || grow.length) return { ok: false, detail: `контейнеры перезапускаются или остановились: ${grow.map((c) => `${c.name} (${c.state}, перезапусков ${c.restarts})`).join(', ') || 'docker inspect не удался'}` };
  return { ok: true, detail: '' };
}

/** Стеки модуля, чей отрисованный compose ссылается на образ (пусто: образ ни одной ролью не используется). */
export function stacksUsing(t: Topology, registry: ModuleRegistry, module: string, image: string) {
  const re = new RegExp(`\\bimage:\\s*${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`);
  return Object.values(renderTopology(t, registry).servers).flatMap((s) => s.stacks).filter((s) => s.module === module && s.files.some((f) => re.test(f.contents)));
}
