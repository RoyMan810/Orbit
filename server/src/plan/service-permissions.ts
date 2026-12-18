// Права служебного пользователя Orbit (CR-29 п. 2): Stack Write на группе orbit-service, чтобы фоновые обновления и бэкапы
// меняли и выкатывали стеки без сессии администратора. Шаг применяется от имени администратора. Стенд M6, S6.
import type { StackApi } from '../komodo/client.ts';
import type { Step } from './plan.ts';

export const SERVICE_GROUP = 'orbit-service';

export interface ServicePermissions {
  group_id: string;
  /** Текущий уровень `all.Stack` группы; null, если права на тип нет. */
  stack_level: string | null;
}

/** Читает состояние группы; undefined: группы нет (мастер не пройден) или клиент без метода (тесты), шаг не нужен. */
export async function collectServicePermissions(client: StackApi): Promise<ServicePermissions | undefined> {
  if (!client.listUserGroups) return undefined;
  const g = (await client.listUserGroups()).find((x) => x.name === SERVICE_GROUP);
  if (!g) return undefined;
  // уровень приходит строкой ("Write") или объектом {level, specific}
  const v = g.all?.Stack;
  const level = typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { level?: unknown }).level === 'string' ? (v as { level: string }).level : null;
  return { group_id: g._id.$oid, stack_level: level };
}

export function servicePermissionsStep(p: ServicePermissions | undefined, server: string): Step | null {
  if (!p || p.stack_level === 'Write') return null;
  return {
    id: 'service:service.permissions',
    server,
    stack: 'orbit-service',
    kind: 'service.permissions',
    summary: `Права служебного пользователя Komodo: Stack ${p.stack_level ?? 'нет'} -> Write (обновление и бэкапы без сессии администратора)`,
    diff: `- all.Stack: ${p.stack_level ?? '(нет)'}\n+ all.Stack: Write`,
    restarts: [],
    dangerous: false,
    data: { group_id: p.group_id, level: 'Write' },
  };
}

export async function applyServicePermissions(s: Step, client: StackApi): Promise<void> {
  if (!client.updatePermissionOnResourceType) throw new Error('Клиент Komodo без updatePermissionOnResourceType');
  await client.updatePermissionOnResourceType({ group: s.data!.group_id as string, resource_type: 'Stack', level: 'Write' });
}
