// Черновик, план и применение как один процесс: линия с остановками и общая панель черновика.
import { Button } from '@mantine/core';
import type { useDraft } from '../api.ts';
import { navigate } from '../nav.tsx';
import { text } from '../text.ts';
import { icons, type IconName } from './icons.ts';
import { Ic, Row, Status } from './ui.tsx';
import c from './Process.module.css';

const t = text.ui.process;
export type Stage = 'draft' | 'plan' | 'apply' | 'done' | 'failed' | 'unknown';
const STOPS = ['draft', 'plan', 'apply'] as const;

/** note: пояснения под остановками вместо обычных. */
export function Process({ stage, note = {} }: { stage: Stage; note?: Partial<Record<(typeof STOPS)[number], string>> }) {
  const ended = stage === 'done' || stage === 'failed' || stage === 'unknown';
  const now = ended ? 2 : STOPS.indexOf(stage);
  const endIcon: IconName = stage === 'done' ? 'ok' : stage === 'failed' ? 'fail' : 'unknown';
  return (
    <ol className={c.track} aria-label={t.label}>
      {STOPS.map((s, i) => {
        const passed = i < now;
        const icon = passed ? s : ended && i === 2 ? endIcon : null;
        const I = icon && icons[icon];
        return (
          <li key={s} data-state={passed ? 'passed' : i === now ? (ended ? stage : 'now') : 'next'} aria-current={i === now ? 'step' : undefined}>
            <span className={c.dot} aria-hidden>{I ? <I size={15} stroke={2.2} /> : i + 1}</span>
            <strong>{t.stops[s]}</strong>
            <span>{note[s] ?? t.notes[s][passed ? 'passed' : i === now ? 'now' : 'next']}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** Панель действий с черновиком: внизу экрана, видна всегда. save: своё сохранение экрана. */
export function DraftBar({ d, save }: { d: ReturnType<typeof useDraft>; save?: () => Promise<boolean> }) {
  const top = d.topology;
  if (!top) return null;
  const run = save ?? (() => d.save(top, text.saved, text.saveRejected));
  return (
    <div className={c.bar}>
      <div className={c.state}>
        {d.status ? <span role={d.status === text.saved ? 'status' : 'alert'}><Status kind={d.status === text.saved ? 'ok' : 'fail'}>{d.status}</Status></span>
          : d.dirty ? <Status kind="draft">{t.dirty}</Status> : <Status kind="draft">{t.clean}</Status>}
      </div>
      <Row>
        <Button leftSection={<Ic name="check" />} onClick={() => void d.validate(top)}>{text.validate}</Button>
        <Button leftSection={<Ic name="save" />} onClick={() => void run()}>{text.save}</Button>
        <Button variant="filled" leftSection={<Ic name="plan" />} onClick={() => void run().then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</Button>
      </Row>
    </div>
  );
}
