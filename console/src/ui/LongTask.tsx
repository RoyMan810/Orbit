// Один вид ожидания на все экраны: что делается, сколько уже идёт и можно ли уйти.
import { useEffect, useState } from 'react';
import { Loader } from '@mantine/core';
import { fmtDuration } from '../lib.ts';
import { text } from '../text.ts';
import { elapsedSince, stepKind, taskPhase, taskShown, type TaskStep } from './longTask.ts';
import { Status } from './ui.tsx';
import c from './ui.module.css';

const t = text.longTask;

// fmtDuration после минуты отбрасывает секунды: идущее время замирало бы, а обычное занижалось
const duration = (ms: number) => (ms >= 60_000 && ms < 3_600_000 && ms % 60_000 >= 1000 ? `${fmtDuration(ms)} ${fmtDuration(ms % 60_000)}` : fmtDuration(ms));

/** startedAt: время начала в миллисекундах. stays: 'server' продолжится без экрана, 'screen' только пока он открыт. */
export function LongTask({ title, startedAt, usualMs, stays, steps }: { title: string; startedAt: number; usualMs?: number; stays: 'server' | 'screen'; steps?: TaskStep[] }) {
  const [mountedAt] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  const elapsed = elapsedSince(startedAt, now);
  const phase = taskPhase(elapsed, usualMs);
  const shown = taskShown(startedAt, mountedAt, now);
  // живая область есть с начала: появившуюся вместе с текстом диктор может пропустить
  return (
    <div className={shown ? c.longTask : undefined}>
      <div role="status">
        {shown && <>
          <p className={c.taskHead}>
            <span className={c.spin} aria-hidden="true"><Loader size={18} color="action" /></span>
            <strong>{title}</strong>
            <span className={c.hint} aria-hidden="true">{t.elapsed(duration(elapsed))}{usualMs !== undefined && `, ${t.usual(duration(usualMs))}`}</span>
          </p>
          {phase === 'slow' && <p>{t.slow}</p>}
          <p className={c.hint}>{t.stays[stays]}</p>
        </>}
      </div>
      {shown && steps && (
        <ol className={c.taskSteps}>
          {steps.map((s, i) => <li key={i} data-state={s.state} aria-current={s.state === 'running' ? 'step' : undefined}><span>{s.title}</span><Status kind={stepKind[s.state]}>{t.step[s.state]}</Status></li>)}
        </ol>
      )}
    </div>
  );
}
