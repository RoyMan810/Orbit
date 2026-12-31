// Чистая логика графиков нагрузки. Координаты в процентах площади графика, время в мс.
import type { Metric } from './monitoring.ts';

export type Point = { at: string } & Record<Metric, number | null>;

const HOUR = 3_600_000;
/** span: длина периода, parts: на сколько частей его делят метки времени. */
const PERIOD = { hour: { span: HOUR, parts: 6 }, day: { span: 24 * HOUR, parts: 6 }, fortnight: { span: 14 * 24 * HOUR, parts: 7 } };
export type Period = keyof typeof PERIOD;
export const PERIODS = Object.keys(PERIOD) as Period[];

export const spanOf = (p: Period): number => PERIOD[p].span;
export const marks = (p: Period, end: number): number[] => {
  const { span, parts } = PERIOD[p];
  return Array.from({ length: parts + 1 }, (_, n) => end - span + (span / parts) * n);
};

export const x = (t: number, from: number, to: number): number => ((t - from) / (to - from)) * 100;
export const y = (percent: number): number => 100 - Math.min(100, Math.max(0, percent));

/** Непрерывные куски линии: пропуск замеров это разрыв, а не прямая. */
export function segments(points: { t: number; v: number | null }[], step: number): { t: number; v: number }[][] {
  const out: { t: number; v: number }[][] = [];
  let last: number | null = null;
  for (const { t, v } of points) {
    if (v !== null) {
      if (last === null || t - last > step * 1.5) out.push([]);
      out.at(-1)!.push({ t, v });
    }
    last = v === null ? null : t;
  }
  return out;
}

/** Номер ближайшего по времени замера; -1: замеров нет. */
export const nearest = (times: number[], t: number): number =>
  times.reduce((best, x, n) => (best < 0 || Math.abs(x - t) < Math.abs(times[best]! - t) ? n : best), -1);
