// Ежемесячная проверка копий: последняя копия svc сервера восстанавливается во временный postgres, считаются таблицы и ревизия миграций.
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/index.ts';
import { finishProcedure, startProcedure } from '../journal.ts';
import { enqueue } from '../notifier/queue.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { BackupError } from './job.ts';
import { hasKey } from './key.ts';
import { runOp, type OpsDeps } from './ops.ts';
import { appliedTopology } from './run.ts';
import { DEFAULT_SCHEDULE, nextRun } from './cron.ts';
import { backupScopes, backupServers } from './scheduler.ts';
import { adoptedWithoutBackup, noBackupMessage, placedRoles } from '../render/context.ts';
import { msg } from '../util.ts';

export const UNVERIFIED_AFTER_DAYS = 35;
const DAY = 86_400_000;
const nowOf = (d: Pick<OpsDeps, 'now'>) => (d.now ?? (() => new Date()))();

interface Copy { id: number; server: string; file: string; dir: string | null; roles: string | null; created_at: string; verified_at: string | null; verify_ok: number | null }

/** Состояние проверки копии: ok (успешно и не старше 35 дней), failed, stale (успех был, но давно), never. */
export function verifyState(c: Pick<Copy, 'verified_at' | 'verify_ok'>, now: Date): 'ok' | 'failed' | 'stale' | 'never' {
  if (!c.verified_at) return 'never';
  if (!c.verify_ok) return 'failed';
  return now.getTime() - Date.parse(c.verified_at) > UNVERIFIED_AFTER_DAYS * DAY ? 'stale' : 'ok';
}

/** Проверка последней копии сервера. BackupError до запуска: нет копии, ключа, сервер занят. Возвращает процедуру и завершение (не отклоняется). */
export function startVerify(d: OpsDeps, server: string, author: string): { id: number; done: Promise<void> } {
  if (!hasKey(d.db)) throw new BackupError('нет ключа бэкапов');
  const copy = d.db.prepare("SELECT * FROM backups WHERE server = ? AND scope = 'service' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1").get(server) as Copy | undefined;
  if (!copy) throw new BackupError(`У сервера "${server}" нет копий для проверки`);
  const id = startProcedure(d.db, 'backup.verify', author, { server, backup_id: copy.id, file: copy.file });
  const notify = (ok: boolean, error?: string, unknown = false) => enqueue(d.db, 'backup.verify', { server, file: copy.file, ok, unknown, error: error ?? '', procedure_id: id });
  const done = (async () => {
    try {
      const roles = copy.roles ? (JSON.parse(copy.roles) as string[]) : undefined;
      // задание строится по текущей топологии: базу снятой с сервера роли проверить нечем, и «ок» без неё был бы нечестным
      const t = appliedTopology(d.db);
      const here = new Set(t ? placedRoles(t, d.registry).filter((p) => p.server.id === server).map((p) => `${p.moduleId}.${p.name}`) : []);
      const gone = (roles ?? []).filter((r) => {
        const [module, name] = r.split('.');
        const spec = d.registry.get(module)?.roles[name];
        return !here.has(r) && (!spec || !!spec.backup?.postgres?.length);
      });
      const out = await runOp(d, { server, mode: 'verify', file: copy.file, dir: copy.dir ?? undefined, roles, procedure: id });
      if (out.state === 'unknown') {
        finishProcedure(d.db, id, 'unknown', `исход неизвестен: ${out.detail}`);
        return notify(false, out.detail, true);
      }
      const ok = out.state === 'ok' && !gone.length;
      const failure = out.state === 'ok' ? '' : (out.result.error ?? out.result.checks?.filter((c) => !c.ok).map((c) => `${c.name}: ${c.error}`).join('; ') ?? 'проверка не прошла');
      const detail = ok ? JSON.stringify(out.result.checks ?? []) : [gone.length ? `не проверены роли ${gone.join(', ')}: сняты с сервера после копии` : '', failure].filter(Boolean).join('; ');
      d.db.prepare('UPDATE backups SET verified_at = ?, verify_ok = ?, verify_detail = ? WHERE id = ?').run(nowOf(d).toISOString(), ok ? 1 : 0, detail, copy.id);
      if (ok) finishProcedure(d.db, id, 'succeeded');
      else finishProcedure(d.db, id, 'failed', detail);
      notify(ok, ok ? undefined : detail);
    } catch (e) {
      // отказ до запуска (образ, сервер недоступен): проверки не было, копия остаётся без отметки
      finishProcedure(d.db, id, 'failed', msg(e));
      notify(false, msg(e));
    }
  })();
  return { id, done };
}

/** Раз в месяц: все серверы с копиями по очереди (замок сервера один, параллелить нечего). */
export async function runMonthlyVerify(d: OpsDeps): Promise<void> {
  for (const server of backupServers(d)) {
    try {
      await startVerify(d, server, 'scheduler').done;
    } catch (e) {
      if (!(e instanceof BackupError)) throw e;
      d.log.warn({ server, reason: e.message }, 'проверка копий не запущена');
    }
  }
}

/** Проверка раз в десять минут: в текущем месяце после 5:00 (после ночного бэкапа) запуск один раз; отметка в settings переживает рестарт. */
export function startVerifyScheduler(d: OpsDeps & { tickMs?: number }): { stop(): void } {
  const timer = setInterval(() => {
    const now = nowOf(d);
    const month = now.toISOString().slice(0, 7);
    if (now.getDate() < 2 || now.getHours() < 5 || getSetting(d.db, 'backup.verify_month') === month || !appliedTopology(d.db)) return;
    setSetting(d.db, 'backup.verify_month', month);
    void runMonthlyVerify(d).catch((e: unknown) => d.log.error({ err: msg(e) }, 'ежемесячная проверка копий'));
  }, d.tickMs ?? 10 * 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export interface BackupWarning { code: 'no_key' | 'no_telegram' | 'single_external' | 'no_external' | 'not_verified' | 'adopted_no_data' | 'stale'; server?: string; message: string }

/** Запас на само выполнение копии, прежде чем запуск по расписанию считается пропущенным. */
const RUN_GRACE_MS = 2 * 3_600_000;

/** Пропущены два запуска расписания подряд после `since` (один пропуск бывает и от перезапуска контроллера). */
function missedTwice(schedule: string, since: Date, now: Date): boolean {
  try {
    const first = nextRun(schedule, since);
    const second = first && nextRun(schedule, first);
    return !!second && now.getTime() - second.getTime() > RUN_GRACE_MS;
  } catch {
    return false; // неверное расписание показывает проверка черновика
  }
}

/** Предупреждения для Обзора: ключ, единственная внешняя копия, копий давно нет, давняя проверка. */
export function backupWarnings(d: { db: Db; registry: OpsDeps['registry']; now?: () => Date }): BackupWarning[] {
  const servers = backupServers(d);
  const now = nowOf(d);
  const w: BackupWarning[] = [];
  // без ключа бэкапы не запускаются: «предупреждений нет» было бы нечестным статусом даже до включения модуля backup
  if (!hasKey(d.db)) w.push({ code: 'no_key', message: 'Ключ не создан: бэкапы не запускаются.' });
  if (!getSetting(d.db, 'telegram.chat_id')) w.push({ code: 'no_telegram', message: 'Telegram не настроен: сообщений об инцидентах нет, внешней копии бэкапов тоже.' });
  const applied = appliedTopology(d.db);
  for (const p of applied ? adoptedWithoutBackup(applied, d.registry) : []) w.push({ code: 'adopted_no_data', server: p.server.id, message: noBackupMessage(p) });
  if (!servers.length) return w;
  const tg = (applied?.backups?.telegram ?? true) && !!getSetting(d.db, 'telegram.chat_id'); // без чата копии в Telegram не уходят
  if (tg) w.push({ code: 'single_external', message: 'Внешняя копия только одна (Telegram), а он хранение не гарантирует. SFTP и S3 появятся в следующей версии.' });
  const schedule = applied?.backups?.schedule ?? DEFAULT_SCHEDULE;
  for (const server of servers) {
    for (const scope of backupScopes(d, server)) {
      const what = scope === 'controller' ? 'контроллера' : `сервера ${server}`;
      const copy = d.db.prepare('SELECT MAX(created_at) AS t FROM backups WHERE server = ? AND scope = ? AND deleted_at IS NULL').get(server, scope) as { t: string | null };
      // копий нет: отсчёт от первой попытки (отказы тоже пишутся в журнал, без scope), новый сервер попыток ещё не имеет
      const tried = copy.t ? null : (d.db.prepare("SELECT MIN(started_at) AS t FROM procedures WHERE kind = 'backup.run' AND json_extract(details, '$.server') = ? AND COALESCE(json_extract(details, '$.scope'), ?) = ?").get(server, scope, scope) as { t: string | null }).t;
      const since = copy.t ? new Date(copy.t) : tried ? new Date(Date.parse(tried) - 60_000) : null;
      if (since && missedTwice(schedule, since, now)) {
        w.push({ code: 'stale', server, message: `${copy.t ? `Свежей копии ${what} нет: последняя от ${copy.t.slice(0, 10)}` : `У ${what} нет ни одной копии`}, два запуска по расписанию подряд пропущены. Причина в Журнале.` });
      }
    }
    const last = d.db.prepare("SELECT * FROM backups WHERE server = ? AND scope = 'service' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1").get(server) as (Copy & { telegram_status: string | null }) | undefined;
    if (!last) continue;
    if (tg && last.telegram_status === 'failed') w.push({ code: 'no_external', server, message: `Последняя копия сервера ${server} не ушла в Telegram: она только на сервере.` });
    // успешная проверка любой копии сервера не старше 35 дней; без проверок отсчёт идёт от самой ранней копии
    const ok = d.db.prepare("SELECT MAX(verified_at) AS t FROM backups WHERE server = ? AND scope = 'service' AND verify_ok = 1").get(server) as { t: string | null };
    const first = d.db.prepare("SELECT MIN(created_at) AS t FROM backups WHERE server = ? AND scope = 'service'").get(server) as { t: string | null };
    const since = ok.t ?? first.t;
    if (since && now.getTime() - Date.parse(since) > UNVERIFIED_AFTER_DAYS * DAY) {
      w.push({ code: 'not_verified', server, message: ok.t ? `Копии сервера ${server} не проверялись успешно дольше ${UNVERIFIED_AFTER_DAYS} дней.` : `Копии сервера ${server} ни разу не проверялись, самой ранней больше ${UNVERIFIED_AFTER_DAYS} дней.` });
    }
  }
  return w;
}

export function registerVerify(app: FastifyInstance, d: OpsDeps) {
  app.post<{ Body: { server: string } }>(
    '/api/backups/verify',
    { schema: { body: { type: 'object', required: ['server'], additionalProperties: false, properties: { server: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' } } } } },
    async (request, reply) => {
      if (!backupServers(d).includes(request.body.server)) return reply.code(404).send({ error: 'no_backup_role', message: `На сервере "${request.body.server}" нет роли backup.` });
      try {
        return reply.code(202).send({ procedure_id: startVerify(d, request.body.server, request.session!.username).id });
      } catch (e) {
        if (!(e instanceof BackupError)) throw e;
        return reply.code(422).send({ error: 'verify_refused', message: e.message });
      }
    },
  );
  app.get('/api/backups/warnings', async () => ({ warnings: backupWarnings(d) }));
}
