// Процедура обновления модуля (ТЗ 13, A9, ADR 0007): одна для кнопки и автообновления.
// совместимость -> окно обслуживания -> бэкап pre_update -> upgrade_pre -> закрепление и выкатка -> health (хук и Docker) -> upgrade_post -> окно закрыто.
import { createHash } from 'node:crypto';
import { startBackup, appliedTopology, type BackupDeps } from '../backup/run.ts';
import { BackupError } from '../backup/job.ts';
import { applyLock, runApply } from '../apply/apply.ts';
import { MASKED, readRoleSecrets } from '../monitoring/role-secrets.ts';
import type { Db } from '../db/index.ts';
import type { RunOptions } from '../hooks/runner.ts';
import { finishProcedure, startProcedure } from '../journal.ts';
import type { StackApi } from '../komodo/client.ts';
import { enqueue } from '../notifier/queue.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, PlanError, type Plan, type Step } from '../plan/plan.ts';
import { placedRoles, variableName } from '../render/context.ts';
import { renderTopology, type ImagePin } from '../render/render.ts';
import { type Topology, isAdopted } from '../topology/types.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { isUpgrading } from './controller.ts';
import { currentOf, isFloating, readLock, readPins, removePin, setPin, type PinRow } from './pins.ts';
import { fetchDigest, isVerified } from './versions.ts';
import { msg, shellQuote as q } from '../util.ts';

export const UPDATE_TERMINAL = 'orbit-update';
export const DEFAULT_WINDOW_MIN = 30;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export type BackupOutcome = { ok: true; backupId: number } | { ok: false; error: string };
export interface UpdateDeps extends BackupDeps {
  /** Клиент Komodo: служебного пользователя (автообновление, права Stack Write и Execute) или администратора (кнопка). */
  client: StackApi;
  hook?: RunOptions;
  /** Фон (автообновление): хуки берут секреты из файлов ролей каталога секретов, а не из Variables (CR-30). */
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
export async function planUpdate(d: UpdateDeps, req: UpdateRequest): Promise<UpdatePlan & { _pins: { before: PinRow | null; target: ImagePin | null } }> {
  const t = appliedTopology(d.db);
  if (!t) throw new UpdateRefusal('not_applied', 'Топология ещё не применена.');
  const mod = t.modules[req.module];
  if (!mod) throw new UpdateRefusal('module_off', `Модуль ${req.module} не включён.`);
  const lock = readLock(d.registry, req.module).find((i) => i.image === req.image);
  if (!lock) throw new UpdateRefusal('unknown_image', `Образа ${req.image} нет в images.lock модуля ${req.module}.`);
  const cur = currentOf(d.db, d.registry, req.module, req.image)!;
  const before = readPins(d.db).find((p) => p.module === req.module && p.image === req.image) ?? null;
  const unpin = req.tag === undefined;
  let to = { tag: lock.tag, digest: lock.digest };
  if (!unpin) {
    const tag = req.tag!;
    if (isFloating(tag) && !mod.allow_latest) throw new UpdateRefusal('floating_tag', `Тег ${tag} плавающий: он допустим только при allow_latest модуля.`);
    let digest = req.digest;
    if (!digest) {
      const known = d.db.prepare('SELECT available_digest FROM versions WHERE module = ? AND image = ? AND available_tag = ?').get(req.module, req.image, tag) as { available_digest: string | null } | undefined;
      try {
        digest = known?.available_digest ?? (await fetchDigest(fetch, req.image, tag));
      } catch (e) {
        throw new UpdateRefusal('digest_unknown', `Digest тега ${tag} не получен: ${msg(e)}`);
      }
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new UpdateRefusal('bad_digest', 'Digest должен быть вида sha256:<64 hex>.');
    to = { tag, digest };
  }
  const verified = unpin || isVerified(d.registry, req.module, req.image, to.tag);
  // нарушение совместимости снимается только для непроверенной версии и только явным флагом; автообновление не снимает
  if (!verified && (req.auto || !req.confirm_unverified)) {
    throw new UpdateRefusal('unverified', req.auto ? `Версия ${to.tag} не проверена: автообновление её не ставит.` : `Версия ${to.tag} не проверена (нет в images.lock и compat.yaml). Для установки нужен confirm_unverified.`);
  }
  const target: ImagePin | null = unpin ? null : { module: req.module, image: req.image, ...to };
  const pins = pinsWith(readPins(d.db), req.module, req.image, target);
  // затронутые стеки: те, чей отрисованный compose ссылается на образ
  const stacks = stacksUsing(t, d.registry, req.module, req.image);
  if (!stacks.length && placedRoles(t, d.registry).some((p) => p.moduleId === req.module && isAdopted(p.server, p.name))) throw new UpdateRefusal('adopted', `Роли модуля ${req.module} приняты с существующей установкой: Orbit их пока не обновляет, обновите образ на сервере сами.`);
  if (!stacks.length) throw new UpdateRefusal('no_stacks', `Образ ${req.image} не используется ни одной ролью модуля ${req.module} в применённой топологии.`);
  // фон: хукам обновления нужны сохранённые секреты ролей; проверка до любых изменений (копия, окно, выкатка)
  if (req.auto) {
    for (const s of stacks) {
      const need = d.registry.get(s.module)?.roles[s.role]?.update_secrets ?? [];
      if (!need.length) continue;
      const have = (await readRoleSecrets(d.config.secretsDir, s.server, s.module, s.role)) ?? {};
      const lack = need.filter((k) => !have[k] || have[k] === MASKED);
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
  const names = new Set(stacks.map((s) => s.name));
  let plan: Plan;
  try {
    plan = buildPlan({ topology: t, applied: t, registry: d.registry, pins, viaUpdate: true, komodo: await fetchKomodoState(d.client, orbitStackNames(t, t, d.registry)) });
  } catch (e) {
    if (e instanceof PlanError) throw new UpdateRefusal('plan_failed', e.message);
    throw new UpdateRefusal('komodo_unavailable', `Komodo не ответил, план не построен: ${msg(e)}`);
  }
  const steps = plan.steps.filter((s) => names.has(s.stack));
  const backupServers = [...new Set(placedRoles(t, d.registry).filter((p) => p.moduleId === req.module && p.role.backup && stacks.some((s) => s.server === p.server.id && s.role === p.name)).map((p) => p.server.id))];
  const out = {
    module: req.module, image: req.image, from: { tag: cur.tag, digest: cur.digest }, to, unpin, verified, role: lock.role ?? '',
    stacks: stacks.map((s) => ({ stack: s.name, server: s.server, role: s.role, migrates_on_start: migrates(d, s.module, s.role) })),
    backup_servers: backupServers,
    controller_backup: stacks.find((s) => t.servers.find((x) => x.id === s.server)?.roles.includes('controller') && !d.registry.get(s.module)?.roles[s.role]?.backup)?.server ?? null,
    window_minutes: t.maintenance?.update_window_minutes ?? DEFAULT_WINDOW_MIN,
    steps: steps.map((s) => ({ id: s.id, stack: s.stack, summary: s.summary, ...(s.diff ? { diff: s.diff } : {}), dangerous: s.dangerous })),
    hash: '',
    _pins: { before, target },
  };
  out.hash = createHash('sha256').update(JSON.stringify({ ...out, _pins: undefined, hash: undefined })).digest('hex');
  return out;
}

const running = new Set<string>();
export const isUpdating = (module: string) => running.has(module);
export const anyUpdating = () => running.size > 0;

export interface StackOutcomeRow { stack: string; server: string; state: string }

export type UpdateResult = 'succeeded' | 'partial' | 'rolled_back' | 'needs_restore' | 'failed' | 'unknown';
interface StackOutcome { stack: string; server: string; state: 'updated' | 'rolled_back' | 'needs_restore' | 'skipped' | 'failed' | 'unknown'; detail?: string }

/** Запуск процедуры. Бросает UpdateRefusal, если модуль уже обновляется; возвращает id и промис завершения (не отклоняется). */
export function startUpdate(d: UpdateDeps, p: Awaited<ReturnType<typeof planUpdate>>, author: string): { id: number; done: Promise<UpdateResult> } {
  if (running.has(p.module)) throw new UpdateRefusal('busy', `Модуль ${p.module} уже обновляется.`);
  if (applyLock.running) throw new UpdateRefusal('busy', 'Идёт применение черновика: обновление можно начать после него.');
  if (isUpgrading(d.db)) throw new UpdateRefusal('busy', 'Идёт обновление контроллера: модули обновляются после него.');
  running.add(p.module);
  const details: Record<string, unknown> = { module: p.module, image: p.image, from: p.from, to: p.to, unpin: p.unpin, before_pin: p._pins.before, stacks: [] };
  const id = startProcedure(d.db, 'module.update', author, details);
  const save = () => d.db.prepare('UPDATE procedures SET details = ? WHERE id = ?').run(JSON.stringify(details), id);
  const done = execute(d, p, id, author, details, save).finally(() => running.delete(p.module));
  return { id, done };
}

async function execute(d: UpdateDeps, p: Awaited<ReturnType<typeof planUpdate>>, id: number, author: string, details: Record<string, unknown>, save: () => void): Promise<UpdateResult> {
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
    const apply = (pins: ImagePin[], st: UpdatePlan['stacks'][number]) => deployStack(d, p.module, st, pins, author, id);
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
      if (b && !b.ok && migrates(d, p.module, st.role)) {
        warnings.push(`бэкап pre_update сервера ${st.server} не сделан (${b.error}): роль ${st.role} с миграциями не обновляется`);
        push({ state: 'skipped', detail: `нет бэкапа: ${b.error}` });
        continue;
      }
      if (b?.ok) backupIds[st.server] = backupId = b.backupId;
      else if (b && !b.ok) warnings.push(`бэкап pre_update сервера ${st.server} не сделан: ${b.error}`);
      pinTarget();
      const r = await apply(toPins, st);
      if (r.state === 'ok') {
        push({ state: 'updated' });
        continue;
      }
      if (r.state === 'unknown') {
        push({ state: 'unknown', detail: r.detail });
        error = r.detail;
        break stop;
      }
      // сбой выкатки или health
      if (migrates(d, p.module, st.role)) {
        backupId = b?.ok ? b.backupId : undefined; // копия именно этого сервера: откат берёт её, а не последнюю из других серверов
        push({ state: 'needs_restore', detail: r.detail });
        error = `${st.stack}: ${r.detail}. Роль мигрирует БД при старте: автоматического отката нет, нужно «прежний digest и восстановление бэкапа pre_update»${b?.ok ? ` (копия #${b.backupId})` : ''}`;
        break stop;
      }
      const back = await apply(backPins, st);
      if (back.state === 'ok') push({ state: 'rolled_back', detail: r.detail });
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
    if (pinned && !outcomes.some((o) => o.state === 'updated' || o.state === 'needs_restore' || o.state === 'unknown')) restorePin();
    if (result === 'partial') error = `обновлены не все стеки: ${outcomes.filter((o) => o.state !== 'updated').map((o) => `${o.stack} (${o.state}${o.detail ? `: ${o.detail}` : ''})`).join('; ')}`;
    if (result === 'rolled_back') error = `новая версия не прошла проверку, выполнен откат на прежний digest: ${outcomes.map((o) => `${o.stack}: ${o.detail ?? ''}`).join('; ')}`;
    if (result === 'failed' && !error) error = outcomes.map((o) => `${o.stack}: ${o.detail ?? o.state}`).join('; ') || 'обновление не выполнено';
  } catch (e) {
    result = 'unknown';
    error = `исход неизвестен: ${msg(e)}`;
    d.log.error({ module: p.module, err: msg(e) }, 'обновление: непредвиденный сбой');
  }
  // ADR 0007: при сбое с миграцией окно остаётся до решения администратора (откат через /rollback или удаление окна на экране окон).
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
export async function rollbackDeploy(d: UpdateDeps, a: { module: string; image: string; before: PinRow | null; st: { stack: string; server: string; role: string }; outcomes: StackOutcomeRow[]; parent: number; author: string }): Promise<{ ok: boolean; detail: string }> {
  const backPins = pinsWith(readPins(d.db), a.module, a.image, a.before ? { module: a.module, image: a.image, tag: a.before.tag, digest: a.before.digest } : null);
  const r = await deployStack(d, a.module, { ...a.st, migrates_on_start: migrates(d, a.module, a.st.role) }, backPins, a.author, a.parent, true).catch((e: unknown) => ({ state: 'unknown' as const, detail: `исход неизвестен: ${msg(e)}` }));
  if (r.state !== 'ok') return { ok: false, detail: `выкатка прежнего образа: ${r.detail}` };
  if (!a.outcomes.some((o) => o.stack !== a.st.stack && o.state === 'updated')) restorePinOf(d, a.module, a.image, a.before);
  return { ok: true, detail: '' };
}

function openWindow(d: UpdateDeps, p: UpdatePlan): number | null {
  const t = appliedTopology(d.db);
  const scope = p.stacks.map((s) => `service:${s.server}:${p.module}.${s.role}`);
  if (!t) return null;
  const r = d.db.prepare('INSERT INTO maintenance_windows (title, starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`Обновление ${p.module}`, (d.now ?? (() => new Date()))().toISOString(), p.window_minutes, 'none', JSON.stringify(scope), new Date().toISOString());
  return Number(r.lastInsertRowid);
}
const closeWindow = (db: Db, id: number | null) => void (id !== null && db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(id));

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

/** Один стек: upgrade_pre, обычные шаги плана (файлы, деплой по итоговому Update, wire, health), проверка Docker, upgrade_post. */
async function deployStack(d: UpdateDeps, module: string, st: UpdatePlan['stacks'][number], pins: ImagePin[], author: string, parent: number, force = false): Promise<{ state: 'ok' | 'failed' | 'unknown'; detail: string }> {
  const manifest = d.registry.get(module)!;
  const stackPlan = async (): Promise<Plan> => {
    const t = appliedTopology(d.db)!;
    const plan = buildPlan({ topology: t, applied: t, registry: d.registry, pins, viaUpdate: true, komodo: await fetchKomodoState(d.client, orbitStackNames(t, t, d.registry)) });
    const mine = plan.steps.filter((s) => s.stack === st.stack);
    // force (откат): повтор после сбоя health даёт пустой план, но контейнеры могут быть остановлены: deploy принудительный
    const at = mine.findIndex((s) => s.kind === 'stack.deploy');
    if (force && at >= 0) mine[at] = { ...mine[at], data: { ...mine[at].data, force: true } };
    else if (force) {
      const wire = mine.findIndex((s) => s.kind === 'reload' || s.kind === 'hook');
      const step: Step = { id: `${st.stack}:stack.deploy`, server: st.server, stack: st.stack, kind: 'stack.deploy', summary: `Принудительно запустить стек ${st.stack} с прежним образом`, restarts: [], dangerous: false, data: { force: true } };
      mine.splice(wire < 0 ? mine.length : wire, 0, step);
    }
    return { ...plan, steps: [...hookStep('upgrade_pre'), ...mine] };
  };
  const hookStep = (hook: 'upgrade_pre' | 'upgrade_post'): Step[] =>
    manifest.hooks?.[hook] ? [{ id: `${st.stack}:hook:${hook}`, server: st.server, stack: st.stack, kind: 'hook', summary: `Хук ${hook} роли ${st.role}`, restarts: [], dangerous: false, data: { hook, module, role: st.role } }] : [];
  const run = async (plan: Plan, replan: () => Promise<Plan>) => {
    if (!plan.steps.length) return 'succeeded' as const;
    const t = appliedTopology(d.db)!;
    const procedure = startProcedure(d.db, 'update.deploy', author, { stack: st.stack, parent });
    // топологию обновление не меняет: applied не пишется, иначе снимок t затрёт применение, закончившееся раньше (аудит п. 1)
    return runApply({ db: d.db, client: d.client, registry: d.registry, topology: t, applied: t, plan, replan, author, procedure, recordApplied: false, emit: () => {}, hookOptions: d.hook, poll: d.poll, ...(d.background ? { roleSecretsDir: d.config.secretsDir } : {}) });
  };
  let plan: Plan;
  try {
    plan = await stackPlan();
  } catch (e) {
    return { state: 'failed', detail: `план выкатки не построен (ничего не изменено): ${msg(e)}` };
  }
  const r = await run(plan, stackPlan).catch(() => 'unknown' as const);
  if (r !== 'succeeded') return { state: r === 'unknown' ? 'unknown' : 'failed', detail: lastError(d.db, st.stack) };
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

/** containers: только эти контейнеры (в принятом проекте могут стоять посторонние остановленные). Контейнеры стека running и RestartCount не растёт за healthWatchMs: бот в цикле падений тоже «running» (стенд S5). */
export async function dockerHealth(d: Pick<UpdateDeps, 'healthWatchMs' | 'sleep'> & { client: Pick<StackApi, 'executeTerminal'>; terminal?: string }, server: string, project: string, containers?: string[]): Promise<{ ok: boolean; detail: string }> {
  const cmd = `docker inspect -f '{{.Name}} {{.State.Status}} {{.RestartCount}}' ${containers ? containers.map(q).join(' ') : `$(docker compose -p ${q(project)} ps -a -q)`}`;
  const snap = async () => {
    const r = await d.client.executeTerminal(server, cmd, d.terminal ?? UPDATE_TERMINAL, 2 * 60_000);
    if (r.exitCode === null) throw new Error(`проверка Docker на ${server}: код выхода не получен`);
    const items = r.lines.map((l) => l.replace(ANSI, '').trim()).flatMap((l) => {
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
