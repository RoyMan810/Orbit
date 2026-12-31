// Шаги плана мониторинга: секреты приёмников и целей пробы, alerter Komodo; запись каталога checks после применения.
import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { isUnknownOutcome, type KomodoServerItem, type ServerThresholds, type StackApi } from '../komodo/client.ts';
import { unifiedDiff } from '../plan/diff.ts';
import { PlanError, type Step } from '../plan/plan.ts';
import { dropPreviousHookSecrets, keepPreviousHookSecret, setHookSecret } from '../incidents/routes.ts';
import { isMasked } from './role-secrets.ts';
import { writeHookRotation } from '../secrets/state.ts';
import { LOAD_METRICS, type Topology } from '../topology/types.ts';
import { ALERTER_NAME, type MonitoringInfo } from './collect.ts';
import type { CheckRow } from './gatus.ts';

/** Шаг записи файлов секретов ролей (фоновые проверки и автообновление); не зависит от точек мониторинга. */
export function roleSecretsStep(files: string[], server: string): Step {
  return {
    server,
    stack: 'monitoring',
    restarts: [],
    dangerous: false,
    id: 'monitoring:monitoring.role-secrets',
    kind: 'monitoring.role-secrets',
    summary: `Секреты ролей для фоновых задач: записать файлы ролей (${files.length}) в каталог секретов контроллера (значения в плане не показываются)`,
    diff: files.join('\n'),
  };
}

/** Шаги мониторинга: секреты идут в начало плана (Variables нужны до деплоя стеков), alerter в конец (URL ссылается на секрет). */
export function monitoringSteps(info: MonitoringInfo): { head: Step[]; tail: Step[] } {
  const base = { server: info.server, stack: 'monitoring', restarts: [] as string[], dangerous: false };
  const head: Step[] = [];
  const tail: Step[] = [];
  const { hooks, targets, notes } = info.secrets;
  if (hooks.length || targets.length) {
    head.push({
      ...base,
      id: 'monitoring:monitoring.secrets',
      kind: 'monitoring.secrets',
      summary: `Секреты мониторинга: ${notes.join('; ') || 'записать цели пробы'} (значения в плане не показываются)`,
      // значения не входят ни в данные шага, ни в diff: цели пробы содержат подписку служебного пользователя (учётные данные VPN)
      diff: notes.join('\n'),
      data: { hooks, targets },
    });
  }
  const a = info.alerter;
  if (a.action) {
    tail.push({
      ...base,
      id: 'monitoring:monitoring.alerter',
      kind: 'monitoring.alerter',
      summary: `${a.action === 'create' ? 'Создать' : 'Обновить'} Custom alerter ${ALERTER_NAME} в Komodo (приёмник событий Orbit)`,
      diff: unifiedDiff(a.before ? JSON.stringify(a.before, null, 2) : '', JSON.stringify(a.config, null, 2), 'сейчас', 'будет'),
      data: { action: a.action, name: ALERTER_NAME, config: a.config },
    });
  }
  return { head, tail };
}

/**
 * Секреты мониторинга. Новый секрет приёмника генерируется здесь (32 байта, base64url); существующий (Variable есть, хеша нет) принимается как есть.
 * Возвращает все значения, которые нельзя показывать (для маскирования текстов ошибок).
 */
export async function applyMonitoringSecrets(
  s: Step,
  d: { db: Db; client: Pick<StackApi, 'getVariable'>; info: MonitoringInfo; save: (name: string, value: string) => Promise<void> },
): Promise<string[]> {
  const data = s.data as { hooks: { source: 'gatus' | 'komodo'; variable: string; create: boolean; rotate?: boolean }[]; targets: string[] };
  const hidden: string[] = [];
  // запись до смены Variables: прерывание до stack.deploy не должно потерять передеплой
  const valuesSha = createHash('sha256').update(JSON.stringify(Object.entries(d.info.values).sort())).digest('hex');
  for (const stack of d.info.redeploy) {
    d.db.prepare('INSERT INTO pending_redeploy (stack, values_sha, created_at) VALUES (?, ?, ?) ON CONFLICT (stack) DO UPDATE SET values_sha = excluded.values_sha').run(stack, valuesSha, new Date().toISOString());
  }
  for (const h of data.hooks) {
    let value: string;
    if (h.create) {
      value = randomBytes(32).toString('base64url');
      // смена по запросу: Gatus ещё шлёт прежний секрет, принимаются оба. Новый хеш до записи: запись могла примениться без ответа
      if (h.rotate) {
        keepPreviousHookSecret(d.db, h.source);
        setHookSecret(d.db, h.source, value);
      }
      await d.save(h.variable, value).catch(async (e: unknown) => {
        // чтение удалось: действующим снова считается то, что лежит в Variable
        const now = await d.client.getVariable(h.variable).then((v) => v.value, () => undefined);
        if (h.rotate && now && !isMasked(now)) setHookSecret(d.db, h.source, now);
        throw e;
      });
      if (h.rotate) writeHookRotation(d.db, 'deploy');
    } else value = (await d.client.getVariable(h.variable)).value;
    // маска вместо значения: хеш не трогаем
    if (isMasked(value)) continue;
    hidden.push(value);
    if (!h.rotate) setHookSecret(d.db, h.source, value);
    // alerter берёт значение из Variable без перезапуска: прежние больше не нужны (у Gatus их снимает применение после деплоя)
    if (h.source === 'komodo') dropPreviousHookSecrets(d.db, 'komodo');
  }
  for (const name of data.targets) {
    const value = d.info.values[name];
    if (value === undefined) throw new Error(`Цели пробы ${name} не собраны`);
    await d.save(name, value);
    hidden.push(value);
    // подписки внутри base64: в тексты ошибок попадать не должны ни в каком виде
    try {
      for (const t of JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as { subscription_url?: string }[]) if (t.subscription_url) hidden.push(t.subscription_url);
    } catch {
      // значение не JSON: достаточно самого значения
    }
  }
  return hidden;
}

export async function applyAlerter(s: Step, client: StackApi): Promise<void> {
  const d = s.data as { action: 'create' | 'update'; name: string; config: NonNullable<MonitoringInfo['alerter']['config']> };
  if (!client.createAlerter || !client.updateAlerter) throw new Error('Клиент Komodo без методов alerter');
  if (d.action === 'create') await client.createAlerter(d.name, d.config);
  else await client.updateAlerter(d.name, d.config);
}

/** Пороги нагрузки: шаг на каждый сервер топологии, у которого в Komodo действуют другие. */
export function limitSteps(t: Topology, servers: KomodoServerItem[]): Step[] {
  const want = t.monitoring?.resources;
  if (!want) return [];
  const config = Object.fromEntries(LOAD_METRICS.flatMap(([k]) => [[`${k}_warning`, want[k].warning], [`${k}_critical`, want[k].critical]])) as ServerThresholds;
  const show = (x: ServerThresholds) => LOAD_METRICS.map(([k, title]) => `${title}: предупредить ${x[`${k}_warning`]} %, срочно ${x[`${k}_critical`]} %`).join('\n');
  return t.servers.flatMap(({ id }): Step[] => {
    const server = servers.find((x) => x.name === id || x.id === id);
    const now = server?.info.alerting_thresholds;
    if (!server || (now && LOAD_METRICS.every(([k]) => now[`${k}_warning`] === want[k].warning && now[`${k}_critical`] === want[k].critical))) return [];
    return [{
      id: `monitoring:monitoring.limits:${id}`,
      server: id,
      stack: 'monitoring',
      kind: 'monitoring.limits',
      summary: `Пороги предупреждений: ${id}`,
      diff: unifiedDiff(now ? show(now) : 'неизвестно', show(config), 'сейчас', 'будет'),
      restarts: [],
      dangerous: false,
      data: { id: server.id, config },
    }];
  });
}

export async function applyLimits(s: Step, client: StackApi): Promise<void> {
  const d = s.data as { id: string; config: ServerThresholds };
  try {
    await client.updateServer(d.id, d.config);
  } catch (e) {
    // обычный Error: исход неизвестен, применение сверит его новым планом
    if (isUnknownOutcome(e)) throw new Error(`Komodo не ответил: записаны ли пороги сервера ${s.server}, неизвестно. Постройте план снова.`, { cause: e });
    throw new PlanError(`Komodo не принял пороги сервера ${s.server}.`, undefined, 'Проверьте, что вы вошли как администратор Komodo, и повторите.');
  }
}

/** Каталог проверок Gatus после применения: upsert и удаление исчезнувших; строки Komodo и Orbit (сигналы хуков) не трогаются. */
export function syncChecks(db: Db, rows: CheckRow[], now = new Date()): void {
  const upsert = db.prepare(
    `INSERT INTO checks (id, source, object, depends, title, location, interval_s, failure_threshold, success_threshold, gatus_key, points, updated_at)
     VALUES (?, 'gatus', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET source = 'gatus', object = excluded.object, depends = excluded.depends, title = excluded.title, location = excluded.location,
       interval_s = excluded.interval_s, failure_threshold = excluded.failure_threshold, success_threshold = excluded.success_threshold,
       gatus_key = excluded.gatus_key, points = excluded.points, updated_at = excluded.updated_at`,
  );
  const keep = new Set(rows.map((r) => r.id));
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN');
  try {
    for (const r of rows) upsert.run(r.id, r.object, JSON.stringify(r.depends), r.title, r.location, r.interval_s, r.failure_threshold, r.success_threshold, r.gatus_key, JSON.stringify(r.points), now.toISOString());
    for (const { id } of db.prepare("SELECT id FROM checks WHERE source = 'gatus'").all() as { id: string }[]) {
      if (keep.has(id)) continue;
      db.prepare('DELETE FROM signals WHERE check_id = ?').run(id);
      db.prepare('DELETE FROM checks WHERE id = ?').run(id);
    }
    if (own) db.exec('COMMIT');
  } catch (e) {
    if (own) db.exec('ROLLBACK');
    throw e;
  }
}
