// Токен бота для модуля backup (T1/T2): роль объявляет secret и core_secret TELEGRAM_BOT_TOKEN, значение пишет ядро.
// Источник значения: файл токена Orbit в каталоге секретов (служебный пользователь Komodo видит секретные Variables только маской).
// Значение не попадает в план, журнал, логи и ответы API: в плане только имя Variable и действие, сравнение по хешу.
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { KomodoError, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { readToken } from '../notifier/token.ts';
import type { Step } from '../plan/plan.ts';
import { placedRoles, variableName } from '../render/context.ts';
import type { Topology } from '../topology/types.ts';

export const TOKEN_SECRET = 'TELEGRAM_BOT_TOKEN';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

export interface BackupTokenInfo {
  step: Step | null;
  warnings: string[];
  /** Стеки роли backup, которым после смены Variable нужен принудительный деплой (контейнер читает env только при старте). */
  redeploy: string[];
}

/** Роли backup, которым ядро пишет токен: variable и имена стеков. */
function wanted(registry: ModuleRegistry, t: Topology) {
  const byVariable = new Map<string, { server: string; stacks: string[] }>();
  for (const p of placedRoles(t, registry)) {
    if (!p.moduleId || p.name !== 'backup' || !p.role.stack?.core_secrets?.includes(TOKEN_SECRET)) continue;
    const v = variableName(p.moduleId, TOKEN_SECRET);
    const e = byVariable.get(v) ?? { server: p.server.id, stacks: [] };
    e.stacks.push(`${p.server.id}-${p.name}`);
    byVariable.set(v, e);
  }
  return byVariable;
}

export async function collectBackupToken(d: { db: Db; client: Pick<StackApi, 'getVariable'>; registry: ModuleRegistry; topology: Topology; secretsDir?: string }): Promise<BackupTokenInfo | null> {
  const list = [...wanted(d.registry, d.topology)];
  if (!list.length) return null;
  const token = d.secretsDir ? await readToken(d.secretsDir) : null;
  if (!token) {
    return { step: null, redeploy: [], warnings: ['Токен бота Telegram не задан в Orbit: отправка копий бэкапов в Telegram выключена, Variable токена для модуля backup не создаётся. Настройте Telegram на экране «Настройки»'] };
  }
  const pending = new Set((d.db.prepare('SELECT stack FROM pending_redeploy').all() as { stack: string }[]).map((r) => r.stack));
  const hash = sha(token);
  const changed: { variable: string; action: 'create' | 'update'; server: string; stacks: string[] }[] = [];
  const redeploy = new Set<string>();
  for (const [variable, e] of list) {
    let cur: string | null = null;
    try {
      cur = (await d.client.getVariable(variable)).value;
    } catch (err) {
      // K8: отсутствующая Variable отвечает ошибкой с этим текстом; прочие ошибки не значат «нет»
      if (!(err instanceof KomodoError && err.body.includes('no variable found'))) throw err;
    }
    e.stacks.filter((s) => pending.has(s)).forEach((s) => redeploy.add(s));
    if (cur !== null && sha(cur) === hash) continue;
    changed.push({ variable, action: cur === null ? 'create' : 'update', server: e.server, stacks: e.stacks });
    e.stacks.forEach((s) => redeploy.add(s));
  }
  if (!changed.length) return { step: null, warnings: [], redeploy: [...redeploy] };
  const names = changed.map((c) => `${c.variable} (${c.action === 'create' ? 'создать' : 'обновить'})`).join(', ');
  return {
    warnings: [],
    redeploy: [...redeploy],
    step: {
      id: 'backup:backup.token',
      server: changed[0].server,
      stack: 'backup',
      kind: 'backup.token',
      summary: `Токен бота для бэкапов: ${names}; значение берётся из секретов Orbit и в плане не показывается, стеки backup перезапустятся`,
      diff: changed.map((c) => `Variable ${c.variable}: ${c.action === 'create' ? 'будет создана' : 'значение изменится'}`).join('\n'),
      restarts: [],
      dangerous: false,
      data: { variables: changed.map((c) => ({ variable: c.variable, stacks: c.stacks })) },
    },
  };
}

/** Применение шага: значение читается из файла токена при применении, а не из плана. Возвращает значение для маскирования в ошибках. */
export async function applyBackupToken(s: Step, d: { db: Db; client: Pick<StackApi, 'getVariable'>; secretsDir: string; save: (name: string, value: string) => Promise<void> }): Promise<string[]> {
  const token = await readToken(d.secretsDir);
  if (!token) throw new Error('Токен бота Telegram пропал из каталога секретов, шаг не выполнен');
  const items = (s.data as { variables: { variable: string; stacks: string[] }[] }).variables;
  // запись до смены Variables: прерывание до stack.deploy не должно потерять передеплой
  for (const it of items) {
    for (const stack of it.stacks) {
      d.db.prepare('INSERT INTO pending_redeploy (stack, values_sha, created_at) VALUES (?, ?, ?) ON CONFLICT (stack) DO UPDATE SET values_sha = excluded.values_sha').run(stack, sha(token), new Date().toISOString());
    }
  }
  for (const it of items) await d.save(it.variable, token);
  return [token];
}
