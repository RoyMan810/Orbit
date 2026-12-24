// Применение шага firewall.apply (ADR 0005): скрипт с таймером отката, затем подтверждение связи с повторами.
import { randomUUID } from 'node:crypto';
import { PlanError, type Step } from '../plan/plan.ts';
import { isUnknownOutcome, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { msg } from '../util.ts';
import { firewallProvider, providerScript, runScript, TERMINAL } from './host.ts';

export const ROLLBACK_SECONDS = 120;
const tail = (lines: string[]) => lines.slice(-5).join(' ');

export interface FirewallApplyDeps {
  client: Pick<StackApi, 'executeTerminal'>;
  registry: ModuleRegistry;
  topology: Topology;
  /** Событие хода выполнения шага. */
  note: (message: string) => void;
  /** Подтверждение: сколько ждать ответа терминала и пауза между попытками (тесты уменьшают). */
  confirm?: { waitMs?: number; intervalMs?: number };
}

/**
 * Ошибка PlanError: исход известен (изменений нет или связь не подтверждена, откат по таймеру).
 * Обычный Error (в том числе сеть и таймаут): исход неизвестен, таймер отката вернёт правила, если связь не восстановится.
 */
export async function applyFirewall(d: FirewallApplyDeps, s: Step): Promise<void> {
  const mod = firewallProvider(d.registry);
  if (!mod) throw new PlanError('нет модуля-поставщика файрвола');
  const data = s.data as { install: boolean; add: unknown[]; remove: string[][]; ssh_port: number; ssh_from: (string | null)[]; docker?: unknown };
  const apply_id = randomUUID();
  if (!/^[0-9a-f-]{36}$/.test(apply_id)) throw new PlanError('недопустимый id применения');
  const script = providerScript(d.registry, mod, 'apply.sh.hbs', { apply_id, rollback_seconds: ROLLBACK_SECONDS, install: data.install, add: data.add, remove: data.remove, docker: data.docker ?? null });
  const r = await runScript(d.client, d.topology, s.server, script, TERMINAL.apply).catch((e: unknown) => {
    if (!isUnknownOutcome(e)) throw e;
    throw new Error(`исход неизвестен: сервер не ответил (${msg(e)}). Если правила успели измениться, таймер отката вернёт прежние в течение ${ROLLBACK_SECONDS} с; постройте план заново`, { cause: e });
  });
  // метка печатается после взвода таймера: до неё правила не менялись, после таймер вернёт прежние
  const armed = r.lines.some((l) => l.trim() === 'ORBIT-ROLLBACK-ARMED');
  if (r.exitCode === null) {
    throw new Error(armed ? `применение UFW: код выхода не получен; таймер отката вернёт прежние правила в течение ${ROLLBACK_SECONDS / 60} минут` : 'применение UFW: код выхода не получен; если таймер отката успел взвестись, он вернёт прежние правила');
  }
  if (r.exitCode !== 0 && r.lines.some((l) => l.trim() === 'ORBIT-ROLLED-BACK')) throw new PlanError(`применение UFW не удалось (код ${r.exitCode}), прежние правила возвращены: ${tail(r.lines)}`);
  if (r.exitCode !== 0 && !armed) throw new PlanError(`правила не менялись (код ${r.exitCode}): ${tail(r.lines)}`);
  if (r.exitCode !== 0) throw new Error(`применение UFW завершилось с кодом ${r.exitCode}: ${tail(r.lines)}; таймер отката вернёт прежние правила в течение ${ROLLBACK_SECONDS / 60} минут`);

  d.note('UFW включён, подтверждаю связь…');
  const confirm = providerScript(d.registry, mod, 'confirm.sh.hbs', { apply_id, ssh_port: data.ssh_port, ssh_from: data.ssh_from });
  const { waitMs = 60_000, intervalMs = 3000 } = d.confirm ?? {};
  const until = Date.now() + waitMs;
  // агент мог переподключиться после смены правил: пока терминал не ответил, повторяем
  for (;;) {
    try {
      const c = await runScript(d.client, d.topology, s.server, confirm, TERMINAL.apply, 15_000);
      if (c.exitCode === 0 && c.lines.includes('CONFIRMED')) return;
      if (c.exitCode === 3) throw new PlanError(`связь не подтверждена: ${tail(c.lines)}${c.lines.some((l) => l.includes('откат уже сработал')) ? '' : `; таймер вернёт прежние правила в течение ${ROLLBACK_SECONDS / 60} минут`}`);
    } catch (e) {
      if (e instanceof PlanError) throw e;
    }
    if (Date.now() >= until) break;
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  throw new Error('исход неизвестен: таймер отката вернёт прежние правила, если связь не восстановится; постройте план после восстановления агента');
}
