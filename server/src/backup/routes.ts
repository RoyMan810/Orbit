// API экрана Бэкапы (ADR 0007). Все маршруты под /api/*: нужна сессия администратора (хук registerAuth).
import type { FastifyInstance } from 'fastify';
import { addRevision } from '../journal.ts';
import { getSetting } from '../setup/index.ts';
import { DEFAULT_SCHEDULE, nextRun } from './cron.ts';
import { BackupError, DEFAULT_LOCAL_DIR, FILE_PATTERN, type Level } from './job.ts';
import { appliedTopology, BACKUP_TERMINAL, isBusy, serviceClient, startBackup, type BackupDeps } from './run.ts';
import { backupServers } from './scheduler.ts';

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
    const rows = d.db.prepare('SELECT * FROM backups WHERE deleted_at IS NULL ORDER BY id DESC').all() as { server: string }[];
    return {
      schedule,
      next_run: next,
      key_set: !!getSetting(d.db, 'backup.age_public'),
      local_dir: t?.backups?.local_dir ?? DEFAULT_LOCAL_DIR,
      servers: backupServers(d).map((server) => ({ server, running: isBusy(server), backups: rows.filter((r) => r.server === server) })),
    };
  });

  app.post<{ Body: { server: string } }>(
    '/api/backups/run',
    { schema: { body: { type: 'object', required: ['server'], additionalProperties: false, properties: { server: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' } } } } },
    async (request, reply) => {
      const { server } = request.body;
      if (!backupServers(d).includes(server)) return reply.code(404).send({ error: 'no_backup_role', message: `На сервере "${server}" нет роли backup.` });
      try {
        const { id } = startBackup(d, server, 'manual' satisfies Level, request.session!.username);
        return reply.code(202).send({ procedure_id: id });
      } catch (e) {
        if (!(e instanceof BackupError)) throw e;
        return reply.code(/уже выполняется/.test(e.message) ? 409 : 422).send({ error: 'backup_refused', message: e.message });
      }
    },
  );

  app.delete<{ Params: { id: string } }>('/api/backups/:id', async (request, reply) => {
    const row = d.db.prepare('SELECT id, server, file FROM backups WHERE id = ? AND deleted_at IS NULL').get(Number(request.params.id)) as { id: number; server: string; file: string } | undefined;
    if (!row) return reply.code(404).send({ error: 'not_found', message: 'Копия не найдена.' });
    // имя только по шаблону: в команду rm не попадает ничего другого
    if (!FILE_PATTERN.test(row.file)) return reply.code(422).send({ error: 'bad_file_name', message: 'Имя файла копии не соответствует шаблону, удаление отклонено.' });
    const dir = (appliedTopology(d.db)?.backups?.local_dir ?? DEFAULT_LOCAL_DIR).replace(/\/+$/, '');
    try {
      const r = await (await serviceClient(d)).executeTerminal(row.server, `rm -f -- ${q(`${dir}/${row.file}`)}`, BACKUP_TERMINAL);
      if (r.exitCode !== 0) return reply.code(502).send({ error: 'delete_failed', message: `Не удалось удалить файл на сервере (код ${r.exitCode ?? 'неизвестен'}).` });
    } catch (e) {
      return reply.code(502).send({ error: 'delete_failed', message: `Сервер недоступен: ${msg(e)}` });
    }
    d.db.prepare('UPDATE backups SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    addRevision(d.db, request.session!.username, `Бэкапы: удалена копия ${row.file}`, { server: row.server, id: row.id });
    return { ok: true };
  });
}
