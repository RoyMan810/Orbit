// Ежесуточная проверка версий и автообновление: та же процедура, от имени служебного пользователя Komodo.
import { appliedTopology, serviceClient } from '../backup/run.ts';
import { addRevision } from '../journal.ts';
import { enqueue } from '../notifier/queue.ts';
import type { StackApi } from '../komodo/client.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { planUpdate, startUpdate, UpdateRefusal, type UpdateDeps } from './module-update.ts';
import { checkOrbitRelease } from './orbit-release.ts';
import { checkVersions, sameDigest, updatableModules, type VersionDeps } from './versions.ts';
import { msg } from '../util.ts';

export type AutoDeps = Omit<UpdateDeps, 'client'> & { fetch?: typeof fetch; client?: () => Promise<StackApi> };
const DAY_MS = 86_400_000;
export const refusalKey = (module: string) => `updates.auto_refusal.${module}`;
const notifiedKey = (module: string) => `updates.auto_refusal_notified.${module}`;

/** Отказ автообновления: событие в журнале, статус для экрана Обновления и сообщение в Telegram не чаще раза в сутки на модуль. */
function recordRefusal(d: AutoDeps, module: string, v: { image: string; available_tag: string }, e: UpdateRefusal): void {
  const at = new Date().toISOString();
  setSetting(d.db, refusalKey(module), JSON.stringify({ at, code: e.code, message: e.message, image: v.image, tag: v.available_tag }));
  addRevision(d.db, 'auto-update', `Автообновление ${module} ${v.available_tag} не запущено: ${e.message}`, { module, image: v.image, tag: v.available_tag, code: e.code });
  const last = Date.parse(getSetting(d.db, notifiedKey(module)) ?? '');
  if (Number.isFinite(last) && Date.parse(at) - last < DAY_MS) return;
  setSetting(d.db, notifiedKey(module), at);
  enqueue(d.db, 'update.refused', { module, image: v.image, tag: v.available_tag, reason: e.message });
}

/** Клиент служебного пользователя; в процессе это KomodoClient (serviceClient сужает тип до терминала). */
const serviceStack = async (d: AutoDeps): Promise<StackApi> => (d.client ? d.client() : ((await serviceClient(d)) as unknown as StackApi));

/** Автообновление: модули с auto_update, проверенная доступная версия, один раз на тег. Непроверенные не ставятся никогда. */
export async function runAutoUpdates(d: AutoDeps): Promise<void> {
  const t = appliedTopology(d.db);
  for (const module of updatableModules(d.db, d.registry)) {
    if (!t?.modules[module]?.auto_update) continue;
    // пока администратор не решил, что делать с базой, остальные роли модуля не меняются
    if (d.db.prepare("SELECT 1 FROM procedures WHERE kind = 'module.update' AND json_extract(details, '$.module') = ? AND json_extract(details, '$.needs_restore') = 1").get(module)) continue;
    const rows = d.db.prepare("SELECT * FROM versions WHERE module = ? AND error IS NULL AND available_tag IS NOT NULL AND available_tag != current_tag AND verified = 1 AND (auto_tried_tag IS NULL OR auto_tried_tag != available_tag)").all(module) as { image: string; current_digest: string | null; available_tag: string; available_digest: string }[];
    // тот же образ под другим тегом (stable = v5.38.0): обновления нет, процедура не запускается
    const todo = rows.filter((r) => !sameDigest(r.current_digest, r.available_digest));
    for (const v of todo) {
      try {
        const deps: UpdateDeps = { ...d, client: await serviceStack(d), background: true };
        const plan = await planUpdate(deps, { module, image: v.image, tag: v.available_tag, digest: v.available_digest, auto: true });
        d.db.prepare('DELETE FROM settings WHERE key = ?').run(refusalKey(module));
        const { done } = startUpdate(deps, plan, 'auto-update');
        // помечается только запущенная версия: упавшая не ставится заново каждые сутки, а отказ до запуска повторяется завтра
        d.db.prepare('UPDATE versions SET auto_tried_tag = ? WHERE module = ? AND image = ?').run(v.available_tag, module, v.image);
        if ((await done) !== 'succeeded') break;
      } catch (e) {
        const r = e instanceof UpdateRefusal ? e : new UpdateRefusal('error', msg(e));
        d.log.warn({ module, image: v.image, reason: r.message }, 'автообновление не запущено');
        recordRefusal(d, module, v, r);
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
      await checkOrbitRelease(o);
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
