// Операции, меняющие серверы, не идут одновременно: compose up посреди восстановления запустил бы приложение на половине данных,
// а перезапуск Core или агента оборвал бы чужую команду. Каждый вход спрашивает changing() синхронно, до первого await и до своего замка.
import { applyLock } from './apply/apply.ts';
import { restoring } from './backup/run.ts';
import type { Db } from './db/index.ts';
import { isUpgrading, serversUpdating } from './updates/controller.ts';
import { anyUpdating } from './updates/module-update.ts';

type Operation = 'apply' | 'module' | 'restore' | 'controller' | 'servers';

/** Какая операция идёт («применение», ...) или null. except: вид, который вход проверяет сам (разные модули и серверы независимы). */
export function changing(db: Db, except?: Operation): string | null {
  const all: [Operation, boolean, string][] = [
    ['apply', applyLock.running, 'применение или перевыпуск секрета'],
    ['module', anyUpdating(), 'обновление модуля'],
    ['restore', restoring.size > 0, 'восстановление из копии'],
    ['controller', isUpgrading(db), 'обновление контроллера'],
    ['servers', serversUpdating(), 'обновление серверов'],
  ];
  return all.find(([op, on]) => on && op !== except)?.[2] ?? null;
}
