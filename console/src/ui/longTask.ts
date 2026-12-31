// Время и фазы долгой операции (без React). Проект: ADR 0011, раздел «Долгие операции».
import type { StatusKind } from './ui.tsx';

export type TaskPhase = 'start' | 'running' | 'slow';
export interface TaskStep { title: string; state: 'waiting' | 'running' | 'done' | 'error' | 'unknown' }

export const stepKind: Record<TaskStep['state'], StatusKind> = { waiting: 'disabled', running: 'running', done: 'ok', error: 'fail', unknown: 'unknown' };

/** До секунды индикатор не показывается; «затянулось» только когда известно, сколько обычно занимает. */
export function taskPhase(elapsedMs: number, usualMs?: number): TaskPhase {
  if (elapsedMs < 1000) return 'start';
  return usualMs !== undefined && elapsedMs > usualMs ? 'slow' : 'running';
}

/** startedAt может прийти с сервера, а часы браузера отставать. */
export const elapsedSince = (startedAt: number, now: number): number => Math.max(0, now - startedAt);

/** Часы браузера отстают от сервера: прошедшее время стоит на 0, поэтому секунда считается и от появления на экране. */
export const taskShown = (startedAt: number, mountedAt: number, now: number): boolean => taskPhase(elapsedSince(startedAt, now)) !== 'start' || now - mountedAt >= 1000;
