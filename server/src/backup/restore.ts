// Восстановление сервиса: план, затем (confirm + confirm_dangerous) перенос копии на цель,
// копия pre_restore, режим restore контейнера, health модуля, итог в журнал и Telegram. Обрыв = «исход неизвестен».
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { runApply } from '../apply/apply.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { KomodoClient, type StackApi } from '../komodo/client.ts';
import { enqueue } from '../notifier/queue.ts';
import type { Step } from '../plan/plan.ts';
import { capabilityProvider, grantNeeds, placedRoles, variableName } from '../render/context.ts';
import { tokensRevived } from '../secrets/state.ts';
import { markRegrant } from '../monitoring/role-secrets.ts';
import { closeWindow, dockerHealth, insertWindow } from '../updates/module-update.ts';
import { readFile } from 'node:fs/promises';
import { BackupError, FILE_PATTERN } from './job.ts';
import { hasKey, readPrivateKey } from './key.ts';
import { buildOp, runOp, type OpsDeps } from './ops.ts';
import { appliedTopology, isBusy, restoring, startBackup, tryLock } from './run.ts';
import { changing } from '../busy.ts';
import { isAdopted } from '../topology/types.ts';
import { backupServers } from './scheduler.ts';
import { getTransfer, pullFromServer, pushToServer, removeFromTarget, type TransferRow } from './transfer.ts';
import { msg } from '../util.ts';

/** Терминал проверки health после восстановления: свой, чтобы не пересекаться с orbit-update. */
export const RESTORE_TERMINAL = 'orbit-restore';

/** Окно обслуживания на время остановки сервиса: цель восстановления до часа с запасом. */
const RESTORE_WINDOW_MIN = 90;

export class RestoreRefusal extends BackupError {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Источник: копия на сервере (запись backups) или файл в каталоге передачи (загружен или перенесён). */
export type RestoreSource = { kind: 'backup'; id: number } | { kind: 'transfer'; id: number };
export type PreRestore = 'required' | 'try' | 'skip';

interface Copy { file: string; scope: string; server: string | null; dir: string | null; sha256: string | null; bytes: number | null; created_at: string; roles: string[] | null; backupId: number | null }

export interface RestorePlan {
  file: string;
  source_server: string | null;
  target: string;
  /** Файл надо перенести на цель через контроллер. */
  transfer: boolean;
  roles: string[];
  stop: string[];
  replaced: { postgres: string[]; volumes: string[] };
  /** Файлы стека из копии не перезаписываются: итог покажет, отличаются ли они (по хешу, без значений). */
  files_compared: string[];
  /** Каталоги данных (data, uploads бота): заменяются целиком. */
  files_replaced: string[];
  pre_restore: PreRestore;
  warnings: string[];
  steps: string[];
  /** Хеш плана: подтверждение привязано к показанному плану (как у обновлений). */
  hash: string;
}

function loadCopy(d: OpsDeps, src: RestoreSource): Copy {
  if (src.kind === 'backup') {
    const r = d.db.prepare('SELECT * FROM backups WHERE id = ? AND deleted_at IS NULL').get(src.id) as { server: string; scope: string; file: string; dir: string | null; sha256: string | null; bytes: number | null; created_at: string; roles: string | null } | undefined;
    if (!r) throw new RestoreRefusal('not_found', 'Копия не найдена.');
    return { ...r, roles: r.roles ? (JSON.parse(r.roles) as string[]) : null, backupId: src.id };
  }
  const t = getTransfer(d, src.id);
  if (!t) throw new RestoreRefusal('not_found', 'Файл в каталоге передачи не найден (мог быть удалён автоочисткой через 24 часа).');
  const server = t.source === 'upload' ? null : t.source;
  // файл забран в Orbit из копии сервера: роли берутся из её записи (сервер-источник мог уже потерять роли при переносе)
  const rec = server ? (d.db.prepare('SELECT roles, dir FROM backups WHERE server = ? AND file = ?').get(server, t.file) as { roles: string | null; dir: string | null } | undefined) : undefined;
  return { file: t.file, scope: t.scope, server, dir: rec?.dir ?? null, sha256: t.sha256, bytes: t.bytes, created_at: t.created_at, roles: rec?.roles ? (JSON.parse(rec.roles) as string[]) : null, backupId: null };
}

/** План восстановления. Бросает RestoreRefusal: контроллер, нет ключа, нет роли backup или ролей копии на цели. */
export async function planRestore(d: OpsDeps, src: RestoreSource, targetIn?: string, pre: PreRestore = 'required', only?: string[]): Promise<RestorePlan> {
  const copy = loadCopy(d, src);
  if (copy.scope !== 'service' || !FILE_PATTERN.test(copy.file)) throw new RestoreRefusal('controller_scope', 'Копия контроллера восстанавливается через мастер, а не здесь.');
  const t = appliedTopology(d.db);
  if (!t) throw new RestoreRefusal('not_applied', 'План ещё ни разу не применяли.');
  if (!hasKey(d.db) || !(await readPrivateKey(d.config.secretsDir))) throw new RestoreRefusal('no_key', 'Нет приватного ключа бэкапов в секретах Orbit: восстановление невозможно.');
  const target = targetIn ?? copy.server;
  if (!target) throw new RestoreRefusal('target_required', 'Для файла, загруженного в интерфейс, нужно указать сервер.');
  if (!backupServers(d).includes(target)) throw new RestoreRefusal('no_backup_role', `На сервере "${target}" нет роли backup.`);
  const placed = placedRoles(t, d.registry).filter((p) => p.server.id === target && p.moduleId && p.role.backup);
  const have = placed.map((p) => `${p.moduleId}.${p.name}`);
  // роли копии: записаны при бэкапе; у старых копий и загруженных файлов считаем ролями копии то, что стоит на цели (проверка ролей невозможна)
  const allRoles = copy.roles ?? (copy.server ? placedRoles(t, d.registry).filter((p) => p.server.id === copy.server && p.moduleId && p.role.backup).map((p) => `${p.moduleId}.${p.name}`) : have);
  // only: откат обновления восстанавливает роли одного модуля, соседние на сервере не трогаются
  const asked = only ? allRoles.filter((r) => only.includes(r)) : allRoles;
  // «Наблюдение» данных не меняет; соседние роли копии при этом восстанавливаются
  const observed = placed.filter((p) => p.server.adopted?.some((a) => a.level === 'observe' && Object.hasOwn(a.roles, p.name))).map((p) => `${p.moduleId}.${p.name}`).filter((r) => asked.includes(r));
  const roles = asked.filter((r) => !observed.includes(r));
  if (observed.length && !roles.length) throw new RestoreRefusal('adopted', `Роли ${observed.join(', ')} на сервере "${target}" приняты на уровне «Наблюдение»: Orbit не меняет их данные. Восстановление доступно на уровне «Управление».`);
  const missing = roles.filter((r) => !have.includes(r));
  if (!roles.length) throw new RestoreRefusal('no_roles', 'В копии нет данных ролей: восстанавливать нечего.');
  // перенос принятой роли между серверами не поддерживается
  const adopted = placedRoles(t, d.registry).filter((p) => (p.server.id === target || p.server.id === copy.server) && p.moduleId && roles.includes(`${p.moduleId}.${p.name}`) && isAdopted(p.server, p.name));
  if (adopted.length && copy.server && copy.server !== target) throw new RestoreRefusal('adopted', `Роль ${adopted[0].name} принята на сервере "${adopted[0].server.id}": перенос принятой роли между серверами не поддерживается.`);
  if (missing.length) throw new RestoreRefusal('roles_missing', `На сервере "${target}" не стоят роли из копии: ${missing.join(', ')}. Добавьте сервисы на странице сервера и примените изменения, затем повторите.`);
  const built = buildOp(d, { server: target, mode: 'restore', file: copy.file, roles }, { key: 'https://x/api/backup/key/' + 'A'.repeat(43) });
  // файл уже лежит на цели, если это копия самой цели: запись backups живая (для файла из каталога передачи проверяем, что копию не удалила ротация)
  const onTarget = copy.server === target && (src.kind === 'backup' || !!d.db.prepare('SELECT 1 FROM backups WHERE server = ? AND file = ? AND deleted_at IS NULL').get(target, copy.file));
  const transfer = !onTarget;
  const warnings = ['Данные, записанные после создания копии, пропадут.', 'Файлы стека (.env) из копии не перезаписывают текущие: секреты живут в Komodo; результат сравнения (отличается или совпадает, без значений) будет в итоге.'];
  if (observed.length) warnings.push(`Не восстанавливаются роли на уровне «Наблюдение»: ${observed.join(', ')}.`);
  const untested = adopted.map((p) => `${p.moduleId}.${p.name}`);
  if (untested.length) warnings.push(`После восстановления у принятых ролей (${untested.join(', ')}) проверяется только работа контейнеров, ответ службы проверьте сами.`);
  if (pre === 'skip') warnings.push('Копия текущего состояния pre_restore не делается по вашему запросу.');
  if (copy.server && copy.server !== target) warnings.push(`Копия снята на сервере ${copy.server}, восстановление идёт на ${target}.`);
  if (built.job.files.length) warnings.push(`Каталоги данных из копии заменяются целиком: ${built.job.files.join(', ')}.`);
  const plan: Omit<RestorePlan, 'hash'> = {
    file: copy.file, source_server: copy.server, target, transfer, roles, stop: built.job.stop ?? [],
    replaced: { postgres: built.job.postgres.map((x) => x.name), volumes: built.job.volumes },
    files_compared: built.job.compare_files ?? [], files_replaced: built.job.files, pre_restore: pre, warnings,
    steps: [
      ...(transfer ? [copy.server && !(src.kind === 'transfer') ? `перенос копии с ${copy.server} через контроллер на ${target}` : `передача файла из каталога контроллера на ${target}`] : []),
      ...(pre === 'skip' ? [] : [`копия текущего состояния pre_restore на ${target}${pre === 'try' ? ' (сбой не останавливает откат)' : ''}`]),
      `остановка контейнеров: ${built.job.stop?.join(', ') || 'нет'}`,
      `базы данных (заменяются целиком): ${built.job.postgres.map((x) => x.name).join(', ') || 'нет БД'}`,
      `тома: ${built.job.volumes.join(', ') || 'нет'}`,
      ...(built.job.files.length ? [`каталоги данных (заменяются целиком): ${built.job.files.join(', ')}`] : []),
      'запуск контейнеров и проверка health, на это время открыто окно обслуживания (хук health, RestartCount не растёт 60 с)',
    ],
  };
  return { ...plan, hash: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

/** regrant: потребители, чей ключ перевыпустит план администратора (пометка roles.regrant). */
export interface HealthResult { ok: boolean; detail: string; regrant?: string[] }

export interface RestoreDeps extends OpsDeps {
  /** Подмена проверки health в тестах: по умолчанию хук health роли и RestartCount через Docker. */
  health?: (server: string, roles: string[]) => Promise<HealthResult>;
  healthWatchMs?: number;
  /** Подмена клиента Komodo в тестах defaultHealth: по умолчанию служебный ключ из секретов. */
  client?: StackApi;
  sleep?: (ms: number) => Promise<void>;
}
/** Дополнения запуска для отката обновления (updates/routes.ts). */
export interface RestoreOptions {
  server?: string;
  preRestore: PreRestore;
  /** Только эти роли копии ("модуль.роль"). */
  roles?: string[];
  /** Приложение после восстановления не запускается: его поднимет finish выкаткой стека с прежним образом. */
  noStart?: boolean;
  /** Вместо стандартной проверки health: выкатка стека и своя проверка; успех процедуры = ok. */
  finish?: () => Promise<{ ok: boolean; detail: string }>;
}

/** Health модуля: хук health стека (через runApply) и Docker (running, RestartCount не растёт). */
export async function defaultHealth(d: RestoreDeps, server: string, roles: string[]): Promise<HealthResult> {
  const t = appliedTopology(d.db)!;
  let client = d.client;
  if (!client) {
    const key = await readFile(join(d.config.secretsDir, 'komodo-service.json'), 'utf8').then((x) => JSON.parse(x) as { key: string; secret: string });
    client = new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'apiKey', apiKey: key.key, apiSecret: key.secret } }) as unknown as StackApi;
  }
  const all = placedRoles(t, d.registry);
  const regrant: string[] = [];
  for (const p of all.filter((x) => x.server.id === server && x.moduleId && roles.includes(`${x.moduleId}.${x.name}`))) {
    const project = p.role.stack?.project_name;
    if (project) {
      const own = p.server.adopted?.find((a) => Object.hasOwn(a.roles, p.name))?.roles[p.name].containers;
      const dh = await dockerHealth({ client, healthWatchMs: d.healthWatchMs, sleep: d.sleep, terminal: RESTORE_TERMINAL }, server, project, own);
      if (!dh.ok) return { ok: false, detail: `${p.moduleId}.${p.name}: ${dh.detail}` };
    }
    // принятая роль: wire меняет панель под Orbit, а health ждёт порты и /health своего шаблона; остаётся проверка контейнеров
    const hooks = isAdopted(p.server, p.name) ? undefined : d.registry.get(p.moduleId!)?.hooks;
    // восстановленная БД не знает токен, выпущенный после копии (перенос, ротация): сначала wire, затем health; секреты из файлов ролей
    const steps: Step[] = (['wire', 'health'] as const).filter((h) => hooks?.[h]).map((h) => ({ id: `${server}-${p.name}:hook:${h}`, server, stack: `${server}-${p.name}`, kind: 'hook', summary: `Хук ${h} роли ${p.name}`, restarts: [], dangerous: false, data: { hook: h, module: p.moduleId, role: p.name } }));
    if (steps.length) {
      const plan = { steps, hash: '' };
      const proc = startProcedure(d.db, 'restore.health', 'restore', { stack: steps[0].stack });
      const r = await runApply({ db: d.db, client: client as StackApi, registry: d.registry, topology: t, applied: t, plan, replan: async () => plan, author: 'restore', procedure: proc, emit: () => {}, roleSecretsDir: d.config.secretsDir, recordApplied: false });
      if (r !== 'succeeded') return { ok: false, detail: `${p.moduleId}.${p.name}: хук ${steps.map((x) => x.data!.hook).join(' и ')} не прошёл` };
    }
    // копия панели может быть старше ключа потребителя (бот): в восстановленной БД этого токена нет. Фон Variables не пишет:
    // ставим пометку, план администратора выдаст ключ заново (grant), запишет Variable и перезапустит потребителя
    const marks = regrantOf(d, all, p);
    // копия старше отзыва вернула бы отозванные токены: снова числим их неотозванными
    tokensRevived(d.db, [...marks.map((x) => x.variable), ...Object.keys(p.role.tokens ?? {}).map((s) => variableName(p.moduleId!, s))]);
    if (marks.length) {
      markRegrant(d.db, marks.map((x) => x.variable));
      regrant.push(...marks.map((x) => x.who));
    }
  }
  return { ok: true, detail: '', regrant };
}

/** Потребители возможностей, которые предоставляет роль p: Variable их ключа (одна на модуль) и подпись для итога. */
function regrantOf(d: RestoreDeps, all: ReturnType<typeof placedRoles>, p: ReturnType<typeof placedRoles>[number]): { variable: string; who: string }[] {
  const out = new Map<string, string>();
  const module = d.registry.get(p.moduleId!);
  if (!module?.hooks?.grant) return [];
  for (const c of all.filter((x) => x.moduleId && !isAdopted(x.server, x.name))) {
    const needs = grantNeeds(d.registry, c.moduleId!, c.role);
    // токены своего модуля (страница подписки): объявлены в tokens, выдаются grant того же поставщика
    const required = [...(c.role.requires ?? []), ...(d.registry.get(c.moduleId!)?.requires ?? [])];
    if (c.moduleId === p.moduleId && module.grant_rotation && required.some((r) => capabilityProvider(all, d.registry, r.capability, c.server.id) === p)) {
      for (const s of c.role.stack?.secrets ?? []) {
        const variable = variableName(c.moduleId!, s);
        if (c.role.tokens?.[s] && !needs.some((n) => n.secret === s) && !out.has(variable)) out.set(variable, `${c.moduleId}.${c.name} на ${c.server.id} (${s})`);
      }
    }
    for (const n of needs) {
      const prov = capabilityProvider(all, d.registry, n.capability, c.server.id);
      const variable = variableName(c.moduleId!, n.secret);
      if (prov?.moduleId === p.moduleId && prov.name === p.name && prov.server.id === p.server.id && !out.has(variable)) out.set(variable, `${c.moduleId}.${c.name} на ${c.server.id} (${n.secret})`);
    }
  }
  return [...out].map(([variable, who]) => ({ variable, who }));
}

/** Запуск восстановления; синхронно бросает RestoreRefusal (то же, что план) или BackupError (сервер занят). */
export async function startRestore(d: RestoreDeps, src: RestoreSource, opts: RestoreOptions, author: string): Promise<{ id: number; done: Promise<void> }> {
  const plan = await planRestore(d, src, opts.server, opts.preRestore, opts.roles);
  const copy = loadCopy(d, src);
  const why = changing(d.db, 'restore');
  if (why) throw new RestoreRefusal('busy', `Идёт ${why}: восстановление можно начать после.`);
  if (copy.server && copy.server !== plan.target && isBusy(copy.server)) throw new RestoreRefusal('busy', 'На сервере-источнике идёт бэкап или другая операция с копиями.');
  // замок цели держится всю процедуру: перенос, pre_restore, restore, health (иначе между шагами мог бы начаться бэкап)
  const unlock = tryLock(plan.target, 'идёт восстановление');
  if (!unlock) throw new RestoreRefusal('busy', 'На сервере идёт бэкап или другая операция с копиями.');
  restoring.add(plan.target);
  const release = () => {
    restoring.delete(plan.target);
    unlock();
  };
  let id: number;
  try {
    id = startProcedure(d.db, 'backup.restore', author, { file: plan.file, source: copy.server, target: plan.target, roles: plan.roles, backup_id: copy.backupId });
    addRevision(d.db, author, `Бэкапы: восстановление ${plan.file} на ${plan.target}`, { procedure: id, plan });
  } catch (e) {
    release();
    throw e;
  }
  const done = execute(d, copy, plan, id, author, opts).catch((e: unknown) => d.log.error({ err: msg(e) }, 'восстановление: непредвиденный сбой')).finally(release);
  return { id, done };
}

async function execute(d: RestoreDeps, copy: Copy, plan: RestorePlan, id: number, author: string, opts: RestoreOptions): Promise<void> {
  const target = plan.target;
  const notify = (o: { ok: boolean; unknown?: boolean; error?: string; files?: { name: string; same: boolean }[]; moved?: string[]; regrant?: string[] }) =>
    enqueue(d.db, 'backup.restore', { server: target, file: plan.file, ok: o.ok, unknown: !!o.unknown, error: o.error ?? '', files: o.files ?? [], moved: o.moved ?? [], regrant: o.regrant ?? [], procedure_id: id });
  const fail = (error: string, unknown = false) => {
    finishProcedure(d.db, id, unknown ? 'unknown' : 'failed', error);
    notify({ ok: false, unknown, error });
  };
  let created = false;
  let succeeded = false;
  let window: number | null = null;
  const movedKey = `restore.moved:${target}:${copy.file}`;
  try {
    // 1. перенос на цель
    if (plan.transfer) {
      let row: TransferRow | undefined;
      if (copy.backupId && copy.server) {
        row = await pullFromServer(d, { server: copy.server, file: copy.file, dir: copy.dir, sha256: copy.sha256, bytes: copy.bytes }, id);
      } else {
        row = d.db.prepare('SELECT * FROM transfers WHERE file = ?').get(copy.file) as TransferRow | undefined;
      }
      if (!row) return fail('файл копии пропал из каталога передачи контроллера');
      created = (await pushToServer(d, target, row, id, true)).created;
      // факт переноса переживает сбой: файл от прошлой попытки (created=false при том же sha256) тоже наш и удаляется после успеха
      if (created) d.db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(movedKey, row.sha256, new Date().toISOString());
      else created = (d.db.prepare('SELECT value FROM settings WHERE key = ?').get(movedKey) as { value: string } | undefined)?.value === row.sha256;
    }
    // 2. копия текущего состояния
    if (plan.pre_restore !== 'skip') {
      const { done, id: pid } = startBackup(d, target, 'pre_restore', author, { locked: true, protect: copy.file });
      await done;
      const st = d.db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(pid) as { status: string; error: string | null };
      if (st.status !== 'succeeded' && plan.pre_restore === 'required') {
        return fail(`копия pre_restore не сделана (${st.error ?? st.status}); восстановление не начато. Если на сервере нет данных, повторите с skip_pre_restore`);
      }
    }
    // 3. restore. У отката обновления (finish) окно уже открыто самим обновлением
    if (!opts.finish) window = insertWindow(d, `Восстановление на ${target}`, plan.roles.map((r) => `service:${target}:${r}`), RESTORE_WINDOW_MIN);
    if (window !== null) d.db.prepare("UPDATE procedures SET details = json_set(details, '$.window_id', ?) WHERE id = ?").run(window, id);
    const out = await runOp(d, { server: target, mode: 'restore', file: copy.file, dir: (!plan.transfer && copy.dir) || undefined, roles: plan.roles, procedure: id, locked: true, noStart: opts.noStart });
    if (out.state === 'unknown') return fail(`исход неизвестен: ${out.detail}. Состояние сервиса на ${target} неизвестно: проверьте контейнеры и данные до повторного запуска`, true);
    if (out.state === 'failed') return fail(out.result.error ?? 'восстановление не удалось');
    // 4. health
    const h: HealthResult = await (opts.finish ?? (() => (d.health ?? ((s, r) => defaultHealth(d, s, r)))(target, plan.roles)))();
    if (!h.ok) return fail(`данные восстановлены, но health не прошёл: ${h.detail}`);
    d.db.prepare('UPDATE procedures SET details = json_set(details, \'$.files\', json(?), \'$.moved\', json(?), \'$.regrant\', json(?)) WHERE id = ?').run(JSON.stringify(out.result.files ?? []), JSON.stringify(out.result.moved ?? []), JSON.stringify(h.regrant ?? []), id);
    finishProcedure(d.db, id, 'succeeded', h.detail || undefined);
    succeeded = true;
    notify({ ok: true, files: out.result.files, moved: out.result.moved, regrant: h.regrant });
  } catch (e) {
    fail(msg(e), /исход неизвестен/.test(msg(e)));
  } finally {
    closeWindow(d.db, window);
    // убираем только файл, который создал этот перенос, и только после успеха (при сбое он нужен для повтора); собственная копия цели не трогается.
    // Сервер может быть недоступен, сбой не критичен
    if (created && succeeded) {
      try {
        await removeFromTarget(d, target, copy.file);
        d.db.prepare('DELETE FROM settings WHERE key = ?').run(movedKey);
      } catch (e) {
        d.log.warn({ target, err: msg(e) }, 'не удалось убрать перенесённую копию на цели');
      }
    }
  }
}

export function registerRestore(app: FastifyInstance, d: RestoreDeps) {
  type Body = { server?: string; confirm?: boolean; confirm_dangerous?: boolean; skip_pre_restore?: boolean; hash?: string };
  const schema = { body: { type: 'object', additionalProperties: false, properties: { hash: { type: 'string' }, server: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' }, confirm: { type: 'boolean' }, confirm_dangerous: { type: 'boolean' }, skip_pre_restore: { type: 'boolean' } } } };
  const handler = (kind: RestoreSource['kind']) => async (request: { params: { id: string }; body: Body; session?: { username: string } }, reply: FastifyReply) => {
    const src: RestoreSource = { kind, id: Number(request.params.id) };
    const b = request.body ?? {};
    const pre: PreRestore = b.skip_pre_restore ? 'skip' : 'required';
    try {
      const plan = await planRestore(d, src, b.server, pre);
      if (!b.confirm) return { plan, needs_confirm: ['confirm', 'hash', 'confirm_dangerous'] };
      if (!b.hash) return reply.code(400).send({ error: 'hash_required', message: 'Для запуска передайте hash плана.' });
      if (b.hash !== plan.hash) return reply.code(409).send({ error: 'plan_stale', message: 'План устарел, обновите.' });
      if (!b.confirm_dangerous) return reply.code(400).send({ error: 'confirm_dangerous', message: 'Восстановление заменяет данные сервиса: нужно отдельное подтверждение confirm_dangerous.', plan });
      const { id } = await startRestore(d, src, { server: b.server, preRestore: pre }, request.session!.username);
      return reply.code(202).send({ procedure_id: id });
    } catch (e) {
      if (!(e instanceof RestoreRefusal)) throw e;
      return reply.code(e.code === 'busy' ? 409 : e.code === 'not_found' ? 404 : 422).send({ error: e.code, message: e.message });
    }
  };
  app.post<{ Params: { id: string }; Body: Body }>('/api/backups/:id/restore', { schema }, handler('backup'));
  app.post<{ Params: { id: string }; Body: Body }>('/api/transfers/:id/restore', { schema }, handler('transfer'));
}
