import type { KeyboardEvent, PointerEvent } from 'react';
import { nearest, segments, x, y } from './chart.ts';
import c from './Load.module.css';

/** Одна линия на шкале 0–100 %. at: время выбранного замера, общее для графиков одного экрана. */
export function Chart({ name, times, values, step, from, to, limit, at, onAt, say, empty }: {
  name: string; times: number[]; values: (number | null)[]; step: number; from: number; to: number; limit?: number;
  at: number | null; onAt: (t: number | null) => void; say: (t: number, v: number | null) => string; /** Слова вместо линии. */ empty: string;
}) {
  const parts = segments(times.map((t, n) => ({ t, v: values[n]! })), step);
  const spot = (p: { t: number; v: number }) => `${x(p.t, from, to).toFixed(2)} ${y(p.v).toFixed(2)}`;
  const i = at === null ? -1 : nearest(times, at);
  const go = (n: number) => onAt(times[Math.min(times.length - 1, Math.max(0, n))]!);
  const onKeyDown = (e: KeyboardEvent) => {
    const now = i < 0 ? times.length - 1 : i;
    const next = { ArrowLeft: now - 1, ArrowDown: now - 1, ArrowRight: now + 1, ArrowUp: now + 1, PageDown: now - 10, PageUp: now + 10, Home: 0, End: times.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    go(next);
  };
  const onPointerMove = (e: PointerEvent) => {
    const box = e.currentTarget.getBoundingClientRect();
    go(nearest(times, from + ((e.clientX - box.left) / box.width) * (to - from)));
  };
  const shown = i < 0 ? times.length - 1 : i;
  const slider = times.length > 0 && {
    role: 'slider', tabIndex: 0, 'aria-label': name, 'aria-valuemin': 0, 'aria-valuemax': times.length - 1, 'aria-valuenow': shown, 'aria-valuetext': say(times[shown]!, values[shown]!),
    onKeyDown, onPointerMove, onPointerLeave: () => onAt(null), onFocus: () => at === null && go(times.length - 1), onBlur: () => onAt(null),
  };
  const left = i < 0 ? 0 : x(times[i]!, from, to);
  return (
    <div className={c.plot} {...slider}>
      {[100, 50, 0].map((v) => <span key={v} className={c.tick} style={{ top: `${y(v)}%` }} aria-hidden>{v}%</span>)}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
        <path className={c.grid} d="M0 0H100M0 50H100M0 100H100" />
        {limit !== undefined && <path className={c.limit} d={`M0 ${y(limit)}H100`} />}
        <path className={c.line} d={parts.filter((s) => s.length > 1).map((s) => `M${s.map(spot).join('L')}`).join('')} />
        {/* одиночный замер между пропусками: точка, иначе его не видно */}
        <path className={c.single} d={parts.filter((s) => s.length === 1).map((s) => `M${spot(s[0]!)}h0`).join('')} />
      </svg>
      {parts.length === 0 && <span className={c.none}>{empty}</span>}
      {i >= 0 && (
        <div className={c.cross} style={{ left: `${left}%` }} data-left={left > 60 || undefined} aria-hidden>
          {values[i] !== null && <i style={{ top: `${y(values[i]!)}%` }} />}
          <span>{say(times[i]!, values[i]!)}</span>
        </div>
      )}
    </div>
  );
}
