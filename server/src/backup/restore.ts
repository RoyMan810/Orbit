// Восстановление сервиса (ТЗ 14.2, A11, ADR 0007): план, затем (confirm + confirm_dangerous) перенос копии на цель,
// копия pre_restore, режим restore контейнера, health модуля, итог в журнал и Telegram. Обрыв = «исход неизвестен».
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { runApply } from '../apply/apply.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { KomodoClient, type StackApi } from '../komodo/client.ts';
import { enqueue } from '../notifier/queue.ts';
import type { Step } from '../plan/plan.ts';
import { placedRoles } from '../render/context.ts';
import { dockerHealth } from '../updates/module-update.ts';
import { readFile } from 'node:fs/promises';
import { BackupError, FILE_PATTERN } from './job.ts';
import { readPrivateKey } from './key.ts';
import { buildOp, runOp, type OpsDeps } from './ops.ts';
import { appliedTopology, BACKUP_CHECK_TERMINAL, isBusy, serviceClient, startBackup } from './run.ts';
import { backupServers } from './scheduler.ts';
import { getTransfer, pullFromServer, pushToServer, type TransferRow } from './transfer.ts';

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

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
  pre_restore: PreRestore;
  warnings: string[];
  steps: string[];
}

function loadCopy(d: OpsDeps, src: RestoreSource): Copy {
  if (src.kind === 'backup') {
    const r = d.db.prepare('SELECT * FROM backups WHERE id = ? AND deleted_at IS NULL').get(src.id) as { server: string; scope: string; file: string; dir: string | null; sha256: string | null; bytes: number | null; created_at: string; roles: string | null } | undefined;
    if (!r) throw new RestoreRefusal('not_found', 'Копия не найдена.');
    return { ...r, roles: r.roles ? (JSON.parse(r.roles) as string[]) : null, backupId: src.id };
  }
  const t = getTransfer(d, src.id);
  if (!t) throw new RestoreRefusal('not_found', 'Файл в каталоге передачи не найден (мог быть удалён автоочисткой через 24 часа).');
  return { file: t.file, scope: t.scope, server: t.source === 'upload' ? null : t.source, dir: null, sha256: t.sha256, bytes: t.bytes, created_at: t.created_at, roles: null, backupId: null };
}

/** План восстановления. Бросает RestoreRefusal: контроллер, нет ключа, нет роли backup или ролей копии на цели. */
export async function planRestore(d: OpsDeps, src: RestoreSource, targetIn?: string, pre: PreRestore = 'required'): Promise<RestorePlan> {
  const copy = loadCopy(d, src);
  if (copy.scope !== 'service' || !FILE_PATTERN.test(copy.file)) throw new RestoreRefusal('controller_scope', 'Копия контроллера восстанавливается через мастер, а не здесь.');
  const t = appliedTopology(d.db);
  if (!t) throw new RestoreRefusal('not_applied', 'Топология ещё не применена.');
  if (!(await readPrivateKey(d.config.secretsDir))) throw new RestoreRefusal('no_key', 'Нет приватного ключа бэкапов в секретах Orbit: восстановление невозможно.');
  const target = targetIn ?? copy.server;
  if (!target) throw new RestoreRefusal('target_required', 'Для файла, загруженного в интерфейс, нужно указать сервер.');
  if (!backupServers(d).includes(target)) throw new RestoreRefusal('no_backup_role', `На сервере "${target}" нет роли backup.`);
  const placed = placedRoles(t, d.registry).filter((p) => p.server.id === target && p.moduleId && p.role.backup);
  const have = placed.map((p) => `${p.moduleId}.${p.name}`);
  // роли копии: записаны при бэкапе; у старых копий и загруженных файлов считаем ролями копии то, что стоит на цели (проверка ролей невозможна)
  const roles = copy.roles ?? (copy.server ? placedRoles(t, d.registry).filter((p) => p.server.id === copy.server && p.moduleId && p.role.backup).map((p) => `${p.moduleId}.${p.name}`) : have);
  const missing = roles.filter((r) => !have.includes(r));
  if (!roles.length) throw new RestoreRefusal('no_roles', 'В копии нет данных ролей: восстанавливать нечего.');
  if (missing.length) throw new RestoreRefusal('roles_missing', `На сервере "${target}" не стоят роли из копии: ${missing.join(', ')}. Перенесите роли в Топологии и примените план, затем повторите.`);
  const built = buildOp(d, { server: target, mode: 'restore', file: copy.file, roles }, { key: 'https://x/api/backup/key/' + 'A'.repeat(43) });
  const transfer = !copy.server || copy.server !== target;
  const warnings = ['Данные, записанные после создания копии, пропадут.', 'Файлы стека (.env) из копии не перезаписывают текущие: секреты живут в Komodo; результат сравнения (отличается или совпадает, без значений) будет в итоге.'];
  if (pre === 'skip') warnings.push('Копия текущего состояния pre_restore не делается по вашему запросу.');
  if (copy.server && copy.server !== target) warnings.push(`Копия снята на сервере ${copy.server}, восстановление идёт на ${target}.`);
  return {
    file: copy.file, source_server: copy.server, target, transfer, roles, stop: built.job.stop ?? [],
    replaced: { postgres: built.job.postgres.map((x) => x.name), volumes: built.job.volumes },
    files_compared: built.job.files, pre_restore: pre, warnings,
    steps: [
      ...(transfer ? [copy.server && !(src.kind === 'transfer') ? `перенос копии с ${copy.server} через контроллер на ${target}` : `передача файла из каталога контроллера на ${target}`] : []),
      ...(pre === 'skip' ? [] : [`копия текущего состояния pre_restore на ${target}${pre === 'try' ? ' (сбой не останавливает откат)' : ''}`]),
      `остановка контейнеров: ${built.job.stop?.join(', ') || 'нет'}`,
      `pg_restore --clean --if-exists: ${built.job.postgres.map((x) => x.name).join(', ') || 'нет БД'}`,
      `тома: ${built.job.volumes.join(', ') || 'нет'}`,
      'запуск контейнеров и проверка health (хук health, RestartCount не растёт 60 с)',
    ],
  };
}

export interface RestoreDeps extends OpsDeps {
  /** Подмена проверки health в тестах: по умолчанию хук health роли и RestartCount через Docker. */
  health?: (server: string, roles: string[]) => Promise<{ ok: boolean; detail: string }>;
  healthWatchMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Health модуля: хук health стека (через runApply) и Docker (running, RestartCount не растёт). */
async function defaultHealth(d: RestoreDeps, server: string, roles: string[]): Promise<{ ok: boolean; detail: string }> {
  const t = appliedTopology(d.db)!;
  const key = await readFile(join(d.config.secretsDir, 'komodo-service.json'), 'utf8').then((x) => JSON.parse(x) as { key: string; secret: string });
  const client = new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'apiKey', apiKey: key.key, apiSecret: key.secret } });
  for (const p of placedRoles(t, d.registry).filter((x) => x.server.id === server && x.moduleId && roles.includes(`${x.moduleId}.${x.name}`))) {
    const project = p.role.stack?.project_name;
    if (project) {
      const dh = await dockerHealth({ client, healthWatchMs: d.healthWatchMs, sleep: d.sleep }, server, project);
      if (!dh.ok) return { ok: false, detail: `${p.moduleId}.${p.name}: ${dh.detail}` };
    }
    if (d.registry.get(p.moduleId!)?.hooks?.health) {
      const step: Step = { id: `${server}-${p.name}:hook:health`, server, stack: `${server}-${p.name}`, kind: 'hook', summary: `Хук health роли ${p.name}`, restarts: [], dangerous: false, data: { hook: 'health', module: p.moduleId, role: p.name } };
      const plan = { steps: [step], hash: '' };
      const proc = startProcedure(d.db, 'restore.health', 'restore', { stack: step.stack });
      const r = await runApply({ db: d.db, client: client as StackApi, registry: d.registry, topology: t, applied: t, plan, replan: async () => plan, author: 'restore', procedure: proc, emit: () => {} });
      if (r !== 'succeeded') return { ok: false, detail: `${p.moduleId}.${p.name}: хук health не прошёл` };
    }
  }
  return { ok: true, detail: '' };
}

/** Запуск восстановления; синхронно бросает RestoreRefusal (то же, что план) или BackupError (сервер занят). */
export async function startRestore(d: RestoreDeps, src: RestoreSource, opts: { server?: string; preRestore: PreRestore }, author: string): Promise<{ id: number; done: Promise<void> }> {
  const plan = await planRestore(d, src, opts.server, opts.preRestore);
  const copy = loadCopy(d, src);
  if (isBusy(plan.target) || (copy.server && isBusy(copy.server))) throw new RestoreRefusal('busy', 'На сервере идёт бэкап или другая операция с копиями.');
  const id = startProcedure(d.db, 'backup.restore', author, { file: plan.file, source: copy.server, target: plan.target, roles: plan.roles, backup_id: copy.backupId });
  addRevision(d.db, author, `Бэкапы: восстановление ${plan.file} на ${plan.target}`, { procedure: id, plan });
  const done = execute(d, copy, plan, id, author).catch((e: unknown) => d.log.error({ err: msg(e) }, 'восстановление: непредвиденный сбой'));
  return { id, done };
}

async function execute(d: RestoreDeps, copy: Copy, plan: RestorePlan, id: number, author: string): Promise<void> {
  const target = plan.target;
  const notify = (o: { ok: boolean; unknown?: boolean; error?: string; files?: { name: string; same: boolean }[] }) =>
    enqueue(d.db, 'backup.restore', { server: target, file: plan.file, ok: o.ok, unknown: !!o.unknown, error: o.error ?? '', files: o.files ?? [], procedure_id: id });
  const fail = (error: string, unknown = false) => {
    finishProcedure(d.db, id, unknown ? 'unknown' : 'failed', error);
    notify({ ok: false, unknown, error });
  };
  let transferred = false;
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
      await pushToServer(d, target, row, id);
      transferred = true;
    }
    // 2. копия текущего состояния
    if (plan.pre_restore !== 'skip') {
      const { done, id: pid } = startBackup(d, target, 'pre_restore', author);
      await done;
      const st = d.db.prepare('SELECT status, error FROM procedures WHERE id = ?').get(pid) as { status: string; error: string | null };
      if (st.status !== 'succeeded' && plan.pre_restore === 'required') {
        return fail(`копия pre_restore не сделана (${st.error ?? st.status}); восстановление не начато. Если на сервере нет данных, повторите с skip_pre_restore`);
      }
    }
    // 3. restore
    const out = await runOp(d, { server: target, mode: 'restore', file: copy.file, roles: plan.roles, procedure: id });
    if (out.state === 'unknown') return fail(`исход неизвестен: ${out.detail}. Состояние сервиса на ${target} неизвестно: проверьте контейнеры и данные до повторного запуска`, true);
    if (out.state === 'failed') return fail(out.result.error ?? 'восстановление не удалось');
    // 4. health
    const h = await (d.health ?? ((s, r) => defaultHealth(d, s, r)))(target, plan.roles);
    if (!h.ok) return fail(`данные восстановлены, но health не прошёл: ${h.detail}`);
    d.db.prepare('UPDATE procedures SET details = json_set(details, \'$.files\', json(?)) WHERE id = ?').run(JSON.stringify(out.result.files ?? []), id);
    finishProcedure(d.db, id, 'succeeded');
    notify({ ok: true, files: out.result.files });
  } catch (e) {
    fail(msg(e), /исход неизвестен/.test(msg(e)));
  } finally {
    // чужая копия на цели больше не нужна; сервер может быть недоступен, сбой не критичен
    if (transferred) {
      try {
        const dir = (appliedTopology(d.db)?.backups?.local_dir ?? '/var/backups/orbit').replace(/\/+$/, '');
        await (await serviceClient(d)).executeTerminal(target, `rm -f -- ${q(`${dir}/${copy.file}`)}`, BACKUP_CHECK_TERMINAL);
      } catch (e) {
        d.log.warn({ target, err: msg(e) }, 'не удалось убрать перенесённую копию на цели');
      }
    }
  }
}

export function registerRestore(app: FastifyInstance, d: RestoreDeps) {
  type Body = { server?: string; confirm?: boolean; confirm_dangerous?: boolean; skip_pre_restore?: boolean };
  const schema = { body: { type: 'object', additionalProperties: false, properties: { server: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' }, confirm: { type: 'boolean' }, confirm_dangerous: { type: 'boolean' }, skip_pre_restore: { type: 'boolean' } } } };
  const handler = (kind: RestoreSource['kind']) => async (request: { params: { id: string }; body: Body; session?: { username: string } }, reply: FastifyReply) => {
    const src: RestoreSource = { kind, id: Number(request.params.id) };
    const b = request.body ?? {};
    const pre: PreRestore = b.skip_pre_restore ? 'skip' : 'required';
    try {
      const plan = await planRestore(d, src, b.server, pre);
      if (!b.confirm) return { plan, needs_confirm: ['confirm', 'confirm_dangerous'] };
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
