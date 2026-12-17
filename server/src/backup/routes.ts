// API экрана Бэкапы (ADR 0007). Все маршруты под /api/*: нужна сессия администратора (хук registerAuth).
import type { FastifyInstance } from 'fastify';
import { addRevision } from '../journal.ts';
import { getSetting } from '../setup/index.ts';
import { DEFAULT_SCHEDULE, nextRun } from './cron.ts';
import { BackupError, DEFAULT_KEEP, DEFAULT_LOCAL_DIR, FILE_PATTERN, type Level } from './job.ts';
import { appliedTopology, BACKUP_CHECK_TERMINAL, isBusy, onHost, serviceClient, startBackup, type BackupDeps } from './run.ts';
import { backupServers } from './scheduler.ts';
import { verifyState } from './verify.ts';

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function registerBackups(app: FastifyInstance, d: BackupDeps) {
  app.get('/api/backups', async () => {
    const t = appliedTopology(d.db);
    const schedule = t?.backups?.schedule ?? DEFAULT_SCHEDULE;
    let next: string | null = null;
    try {
      next = nextRun(schedule, (d.now ?? (() => new Date()))())?.toISOString() ?? null;
    } catch {
      // неверное расписание: next_run остаётся null, ошибку показывает экран настроек
    }
    const now = (d.now ?? (() => new Date()))();
    // verify: ok | failed | stale (успех был давно) | never; unverified = не ok (копия не проверена или проверка старше 35 дней)
    const rows = (d.db.prepare('SELECT * FROM backups WHERE deleted_at IS NULL ORDER BY id DESC').all() as { server: string; verified_at: string | null; verify_ok: number | null }[])
      .map((r) => { const verify = verifyState(r, now); return { ...r, verify, unverified: verify !== 'ok' }; });
    const servers = backupServers(d);
    return {
      // копии серверов, где больше нет роли backup или самого сервера: удаляются только записью (DELETE ?force=1)
      orphans: rows.filter((r) => !servers.includes(r.server)),
      schedule,
      next_run: next,
      key_set: !!getSetting(d.db, 'backup.age_public'),
      local_dir: t?.backups?.local_dir ?? DEFAULT_LOCAL_DIR,
      telegram: t?.backups?.telegram ?? true,
      // значения, которые сервер берёт при пустом ключе topology.backups (редактор показывает их как подсказку)
      defaults: { schedule: DEFAULT_SCHEDULE, local_dir: DEFAULT_LOCAL_DIR, telegram: true, retention: DEFAULT_KEEP },
      servers: servers.map((server) => ({ server, running: isBusy(server), controller: !!t?.servers.find((x) => x.id === server)?.roles.includes('controller'), backups: rows.filter((r) => r.server === server) })),
    };
  });

  app.post<{ Body: { server: string; scope?: 'svc' | 'ctl' } }>(
    '/api/backups/run',
    { schema: { body: { type: 'object', required: ['server'], additionalProperties: false, properties: { server: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' }, scope: { enum: ['svc', 'ctl'] } } } } },
    async (request, reply) => {
      const { server, scope = 'svc' } = request.body;
      if (!backupServers(d).includes(server)) return reply.code(404).send({ error: 'no_backup_role', message: `На сервере "${server}" нет роли backup.` });
      try {
        const { id } = startBackup(d, server, 'manual' satisfies Level, request.session!.username, { scope: scope === 'ctl' ? 'controller' : 'service' });
        return reply.code(202).send({ procedure_id: id });
      } catch (e) {
        if (!(e instanceof BackupError)) throw e;
        return reply.code(/уже выполняется/.test(e.message) ? 409 : 422).send({ error: 'backup_refused', message: e.message });
      }
    },
  );

  // force: убрать только запись, к серверу не обращаться (сервера или роли backup больше нет, файл уже пропал); файл на сервере остаётся
  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>('/api/backups/:id', async (request, reply) => {
    const row = d.db.prepare('SELECT id, server, file, dir FROM backups WHERE id = ? AND deleted_at IS NULL').get(Number(request.params.id)) as { id: number; server: string; file: string; dir: string | null } | undefined;
    if (!row) return reply.code(404).send({ error: 'not_found', message: 'Копия не найдена.' });
    const force = request.query.force === '1' || request.query.force === 'true';
    if (!force) {
      // тот же терминал orbit-backup пересоздаётся и оборвал бы идущий бэкап
      if (isBusy(row.server)) return reply.code(409).send({ error: 'backup_running', message: `На сервере "${row.server}" идёт бэкап: удалить копию можно после его завершения.` });
      // имя только по шаблону: в команду rm не попадает ничего другого
      if (!FILE_PATTERN.test(row.file)) return reply.code(422).send({ error: 'bad_file_name', message: 'Имя файла копии не соответствует шаблону, удаление отклонено.' });
      // каталог, записанный вместе с копией; у старых записей без него текущий local_dir
      const dir = (row.dir ?? appliedTopology(d.db)?.backups?.local_dir ?? DEFAULT_LOCAL_DIR).replace(/\/+$/, '');
      const path = q(`${dir}/${row.file}`);
      try {
        const r = await (await serviceClient(d)).executeTerminal(row.server, onHost(d.db, row.server, `[ -f ${path} ] || exit 3; rm -f -- ${path}`), BACKUP_CHECK_TERMINAL);
        if (r.exitCode === 3) return reply.code(404).send({ error: 'file_missing', message: 'Файл не найден на сервере. Запись можно убрать без обращения к серверу: повторите с force=1.' });
        if (r.exitCode !== 0) return reply.code(502).send({ error: 'delete_failed', message: `Не удалось удалить файл на сервере (код ${r.exitCode ?? 'неизвестен'}).` });
      } catch (e) {
        return reply.code(502).send({ error: 'delete_failed', message: `Сервер недоступен: ${msg(e)}` });
      }
    }
    d.db.prepare('UPDATE backups SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    addRevision(d.db, request.session!.username, `Бэкапы: удалена ${force ? 'запись о копии (файл на сервере не тронут)' : 'копия'} ${row.file}`, { server: row.server, id: row.id, force });
    return { ok: true, file_removed: !force };
  });
}
