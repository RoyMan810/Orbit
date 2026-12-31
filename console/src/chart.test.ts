import { describe, expect, it } from 'vitest';
import { marks, nearest, segments, x, y } from './chart.ts';

const S = 60_000;
const pts = (...list: [n: number, v: number | null][]) => list.map(([n, v]) => ({ t: n * S, v }));

describe('график нагрузки', () => {
  it('шкала всегда 0–100 снизу вверх, выход за края прижат', () => {
    expect([0, 25, 100, 130, -5].map(y)).toEqual([100, 75, 0, 0, 100]);
    expect([0, 5, 10].map((t) => x(t, 0, 10))).toEqual([0, 50, 100]);
  });
  it('пропуск больше полутора шагов разрывает линию, меньший нет', () => {
    expect(segments(pts([0, 1], [1, 2], [2.5, 3], [4.1, 4], [5, 5]), S).map((s) => s.map((p) => p.v))).toEqual([[1, 2, 3], [4, 5]]);
  });
  it('точка без значения тоже разрыв, а не ноль', () => {
    expect(segments(pts([0, 1], [1, null], [2, 3]), S).map((s) => s.map((p) => p.v))).toEqual([[1], [3]]);
  });
  it('ближайшая точка под указателем: и в разрыве, и за краями', () => {
    expect([-9, 4, 6, 70, 999].map((t) => nearest([0, 10, 100], t))).toEqual([0, 0, 1, 2, 2]);
  });
  it('пустые данные', () => {
    expect(segments([], S)).toEqual([]);
    expect(nearest([], 5)).toBe(-1);
  });
  it('метки времени идут от начала до конца периода через равные промежутки', () => {
    expect(marks('hour', 3_600_000)).toEqual([0, 600_000, 1_200_000, 1_800_000, 2_400_000, 3_000_000, 3_600_000]);
    const days = marks('fortnight', 14 * 86_400_000);
    expect(days[1]! - days[0]!).toBe(2 * 86_400_000);
  });
});
