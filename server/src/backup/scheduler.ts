// Планировщик бэкапов: по cron из topology.backups.schedule запускает бэкап на каждом сервере с ролью backup.
import { hasServiceBackup, placedRoles } from '../render/context.ts';
import { BackupError, levelFor } from './job.ts';
import { DEFAULT_SCHEDULE, parseCron } from './cron.ts';
import { appliedTopology, recordRefusal, startBackup, type BackupDeps } from './run.ts';

export interface BackupSchedulerOptions extends BackupDeps {
  /** Период проверки расписания (тесты). */
  tickMs?: number;
}

/** Серверы applied-топологии с ролью backup. */
export function backupServers(d: Pick<BackupDeps, 'db' | 'registry'>): string[] {
  const t = appliedTopology(d.db);
  return t ? [...new Set(placedRoles(t, d.registry).filter((p) => p.name === 'backup' && p.moduleId).map((p) => p.server.id))] : [];
}

/** Что копируется на сервере: сначала сервисы, потом контроллер (один терминал и одна блокировка на сервер). */
export function backupScopes(d: Pick<BackupDeps, 'db' | 'registry'>, server: string): ('service' | 'controller')[] {
  const t = appliedTopology(d.db);
  const s = t?.servers.find((x) => x.id === server);
  return [...(t && s && hasServiceBackup(t, d.registry, s) ? ['service' as const] : []), ...(s?.roles.includes('controller') ? ['controller' as const] : [])];
}

/** Один запуск по расписанию: серверы независимы, недоступный или занятый пропускается с предупреждением. */
export async function runScheduledBackups(d: BackupDeps, now: Date): Promise<void> {
  const dateLevel = levelFor(now);
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  await Promise.all(backupServers(d).map(async (server) => {
    for (const scope of backupScopes(d, server)) {
      // при расписании чаще раза в сутки monthly и weekly получает первая удачная копия даты, иначе за день вытеснялись бы прошлые месяцы
      const taken = d.db.prepare('SELECT 1 FROM backups WHERE server = ? AND scope = ? AND level = ? AND created_at >= ?').get(server, scope, dateLevel, midnight);
      const level = taken ? 'daily' : dateLevel;
      try {
        await startBackup(d, server, level, 'scheduler', { scope }).done;
      } catch (e) {
        if (!(e instanceof BackupError)) throw e;
        d.log.warn({ server, scope, reason: e.message }, 'бэкап по расписанию не запущен');
        // «уже выполняется» не ошибка расписания; остальное (нет ключа и т.п.) видно администратору
        if (!/уже выполняется/.test(e.message)) recordRefusal(d.db, server, level, 'scheduler', e.message);
      }
    }
  }));
}

/** Проверка каждые 20 с; одна и та же минута срабатывает один раз. */
export function startBackupScheduler(o: BackupSchedulerOptions): { stop(): void } {
  let last = '';
  const timer = setInterval(() => {
    const now = (o.now ?? (() => new Date()))();
    const minute = now.toISOString().slice(0, 16);
    if (minute === last) return;
    const schedule = appliedTopology(o.db)?.backups?.schedule ?? DEFAULT_SCHEDULE;
    let due = false;
    try {
      due = parseCron(schedule)(now);
    } catch (e) {
      o.log.warn({ schedule, err: (e as Error).message }, 'бэкапы: неверное расписание');
    }
    if (!due) return;
    last = minute;
    void runScheduledBackups(o, now).catch((e) => o.log.error({ err: (e as Error).message }, 'бэкапы: сбой запуска по расписанию'));
  }, o.tickMs ?? 20_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
