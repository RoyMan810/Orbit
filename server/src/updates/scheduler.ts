// Ежесуточная проверка версий и автообновление (ТЗ 13, A9): та же процедура, от имени служебного пользователя Komodo.
import { appliedTopology, serviceClient } from '../backup/run.ts';
import type { StackApi } from '../komodo/client.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { planUpdate, startUpdate, UpdateRefusal, type UpdateDeps } from './module-update.ts';
import { checkVersions, updatableModules, type VersionDeps } from './versions.ts';

export type AutoDeps = Omit<UpdateDeps, 'client'> & { fetch?: typeof fetch; client?: () => Promise<StackApi> };
const DAY_MS = 86_400_000;

/** Клиент служебного пользователя; в процессе это KomodoClient (serviceClient сужает тип до терминала). */
const serviceStack = async (d: AutoDeps): Promise<StackApi> => (d.client ? d.client() : ((await serviceClient(d)) as unknown as StackApi));

/** Автообновление: модули с auto_update, проверенная доступная версия, один раз на тег. Непроверенные не ставятся никогда. */
export async function runAutoUpdates(d: AutoDeps): Promise<void> {
  const t = appliedTopology(d.db);
  for (const module of updatableModules(d.db, d.registry)) {
    if (!t?.modules[module]?.auto_update) continue;
    const rows = d.db.prepare("SELECT * FROM versions WHERE module = ? AND error IS NULL AND available_tag IS NOT NULL AND available_tag != current_tag AND verified = 1 AND (auto_tried_tag IS NULL OR auto_tried_tag != available_tag)").all(module) as { image: string; available_tag: string; available_digest: string }[];
    for (const v of rows) {
      // тег помечается до запуска: упавшая версия не ставится заново каждые сутки
      d.db.prepare('UPDATE versions SET auto_tried_tag = ? WHERE module = ? AND image = ?').run(v.available_tag, module, v.image);
      try {
        const deps: UpdateDeps = { ...d, client: await serviceStack(d), background: true };
        const plan = await planUpdate(deps, { module, image: v.image, tag: v.available_tag, digest: v.available_digest, auto: true });
        await startUpdate(deps, plan, 'auto-update').done;
      } catch (e) {
        if (!(e instanceof UpdateRefusal)) throw e;
        d.log.warn({ module, image: v.image, reason: e.message }, 'автообновление не запущено');
        // секреты появятся после применения плана администратором: тег снова доступен для суточной попытки
        if (e.code === 'role_secrets_missing') d.db.prepare('UPDATE versions SET auto_tried_tag = NULL WHERE module = ? AND image = ?').run(module, v.image);
      }
    }
  }
}

/** Раз в сутки: проверка версий, затем автообновление. Время последней проверки хранится в настройках. */
export function startUpdateChecker(o: AutoDeps & VersionDeps & { tickMs?: number }): { stop(): void } {
  let busy = false;
  const tick = async () => {
    const last = Date.parse(getSetting(o.db, 'updates.last_check') ?? '');
    if (busy || (Number.isFinite(last) && Date.now() - last < DAY_MS)) return;
    busy = true;
    try {
      setSetting(o.db, 'updates.last_check', new Date().toISOString());
      await checkVersions(o);
      await runAutoUpdates(o);
    } catch (e) {
      o.log.warn({ err: e instanceof Error ? e.message : String(e) }, 'обновления: сбой суточной проверки');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), o.tickMs ?? 10 * 60_000);
  timer.unref();
  const first = setTimeout(() => void tick(), 60_000);
  first.unref();
  return { stop: () => { clearInterval(timer); clearTimeout(first); } };
}
