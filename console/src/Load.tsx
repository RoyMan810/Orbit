import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, SegmentedControl, Table, Tooltip } from '@mantine/core';
import { api, ApiError, usePollVisible } from './api.ts';
import { Chart } from './Chart.tsx';
import { marks, PERIODS, spanOf, type Period, type Point } from './chart.ts';
import { loadState, METRICS, overLimit, type LoadServer, type Metric } from './monitoring.ts';
import { Panel } from './server/Panel.tsx';
import { text } from './text.ts';
import { Hint, LoadError, Notice, Status } from './ui/ui.tsx';
import c from './Load.module.css';

const t = text.monitoring;
const HISTORY_MS = 60_000;
/** Вниз: 74,9 % рядом с порогом 75 % не должны выглядеть как достигнутый порог. */
const percent = (v: number | null) => (v === null ? '—' : `${Math.floor(v)}%`);

const clock = (at: number, period: Period) => new Date(at).toLocaleString('ru-RU', { ...(period === 'hour' ? { second: '2-digit' } : { day: 'numeric', month: 'short' }), hour: '2-digit', minute: '2-digit' });

function Meter({ s, k }: { s: LoadServer; k: Metric }) {
  const v = s[k];
  const limit = s.limits?.[k].warning;
  return (
    <span className={c.meter} data-over={overLimit(s, k) || undefined} data-old={s.state !== 'fresh' || undefined}>
      <i aria-hidden>{v !== null && <b style={{ width: `${Math.min(100, v)}%` }} />}{limit !== undefined && <u style={{ left: `${limit}%` }} />}</i>
      <em>{percent(v)}</em>
    </span>
  );
}

/** Высота .below. */
const BELOW = 24;

/** Сколько строк таблицы ниже видимой части. */
function useBelow(ready: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [below, setBelow] = useState(0);
  const count = useCallback(() => {
    const at = box.current!.getBoundingClientRect().bottom;
    const ends = [...box.current!.querySelectorAll('tbody tr')].map((r) => r.getBoundingClientRect().bottom);
    const under = (edge: number) => ends.filter((y) => y > edge + 1).length;
    setBelow(under(at) && under(at - BELOW)); // надпись сама закрывает низ списка
  }, []);
  useEffect(() => {
    const seen = new ResizeObserver(count);
    seen.observe(box.current!);
    if (box.current!.firstElementChild) seen.observe(box.current!.firstElementChild);
    return () => seen.disconnect();
  }, [count, ready]);
  return { box, below, count };
}

/** Нагрузка всех серверов; выбранный показан на графиках. rows null: на месте таблицы instead. */
export function Loads({ rows, instead, picked, onPick }: { rows: LoadServer[] | null; instead: ReactNode; picked: string; onPick: (name: string) => void }) {
  const ready = !!rows;
  const { box, below, count } = useBelow(ready);
  // выбранный самим экраном сервер мог оказаться ниже видимой части
  useEffect(() => { box.current?.querySelector('[data-picked]')?.scrollIntoView({ block: 'nearest' }); }, [box, picked, ready]);
  return (
    <div className={c.loads}>
      <Panel title={t.load}>
        <div ref={box} className={c.list} onScroll={count}>{!rows ? instead : (
          <Table className={c.table} verticalSpacing={5} horizontalSpacing={8}>
            <Table.Thead><Table.Tr><Table.Th>{t.server}</Table.Th>{METRICS.map((k) => <Table.Th key={k}>{t.resource[k]}</Table.Th>)}<Table.Th>{t.condition}</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {rows.map((s) => {
                const st = loadState(s);
                return (
                  <Table.Tr key={s.name} data-picked={s.name === picked || undefined}>
                    <Table.Td><button type="button" className={c.pick} aria-pressed={s.name === picked} title={s.name} onClick={() => onPick(s.name)}>{s.name}</button></Table.Td>
                    {METRICS.map((k) => (
                      <Table.Td key={k}>
                        {k === 'disk' && s.disks.length > 1 ? <Tooltip label={s.disks.map((d) => `${d.mount}: ${percent(d.percent)}`).join(', ')}><span tabIndex={0} className={c.disks}><Meter s={s} k={k} /></span></Tooltip> : <Meter s={s} k={k} />}
                      </Table.Td>
                    ))}
                    <Table.Td><Status kind={st.kind}>{st.label}</Status>{s.state === 'stale' && s.at && <div><Hint>{clock(Date.parse(s.at), 'day')}</Hint></div>}</Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        )}{below > 0 && <div className={c.below} aria-hidden>{t.below(below)}</div>}</div>
      </Panel>
    </div>
  );
}

const mark = (at: number, period: Period) => new Date(at).toLocaleString('ru-RU', period === 'fortnight' ? { day: 'numeric', month: 'short' } : { hour: '2-digit', minute: '2-digit' });

/** Последнее значение рядом с названием графика. */
function Current({ s, k }: { s: LoadServer; k: Metric }) {
  const limit = s.limits ? `, ${t.threshold(s.limits[k].warning)}` : '';
  const v = s[k];
  if (v === null) return <Status kind="unknown">{t.unknown}</Status>;
  if (s.state === 'stale') return <Status kind="stale">{`${t.stale}, ${percent(v)}`}</Status>;
  return overLimit(s, k) ? <Status kind="warn">{percent(v) + limit}</Status> : <span><strong>{percent(v)}</strong>{limit}</span>;
}

/** Замеры одного сервера за один период: другой сервер или период это новый экземпляр (key), чужой ответ в него не попадёт. */
function Measures({ name, period, now, asTable }: { name: string; period: Period; now: LoadServer | null; asTable: boolean }) {
  const [got, setGot] = useState<{ step_ms: number; points: Point[]; to: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const load = useCallback(() => api<{ step_ms: number; points: Point[] }>(`/api/monitoring/load/${encodeURIComponent(name)}?period=${period}`).then(
    // часы сервера могут спешить: последний замер не должен выпасть за край
    (h) => { setGot({ ...h, to: Math.max(Date.now(), ...h.points.map((p) => Date.parse(p.at))) }); setErr(null); },
    (e: Error) => { setGot(null); setErr(e instanceof ApiError && e.status === 404 ? '' : e.message); },
  ), [name, period]);
  usePollVisible(load, HISTORY_MS);
  if (err !== null) return err ? <LoadError onRetry={() => void load()}>{err}</LoadError> : <Notice kind="unknown">{t.noServer}</Notice>;
  const points = got?.points ?? [];
  const empty = got ? t.noData : text.loading;
  const title = (k: Metric) => (k === 'disk' && now && now.disks.length > 1 ? t.fullestDisk : t.resource[k]);
  const limit = (k: Metric) => now?.limits?.[k].warning;
  if (asTable) return (
    <div className={c.scroll} tabIndex={0} role="group" aria-label={t.history(name)}>
      <Table className={c.table} verticalSpacing={4} horizontalSpacing={8}>
        <Table.Thead><Table.Tr><Table.Th>{t.time}</Table.Th>{METRICS.map((k) => <Table.Th key={k}>{title(k)}{limit(k) !== undefined && `, ${t.threshold(limit(k)!)}`}</Table.Th>)}</Table.Tr></Table.Thead>
        <Table.Tbody>
          {points.toReversed().map((p) => <Table.Tr key={p.at}><Table.Td>{clock(Date.parse(p.at), period)}</Table.Td>{METRICS.map((k) => <Table.Td key={k}>{percent(p[k])}</Table.Td>)}</Table.Tr>)}
        </Table.Tbody>
      </Table>
      {points.length === 0 && <Hint>{empty}</Hint>}
    </div>
  );
  const to = got?.to ?? Date.now();
  const from = to - spanOf(period);
  // часы браузера спешат: старые замеры вышли бы за левый край
  const shown = points.filter((p) => Date.parse(p.at) >= from);
  const times = shown.map((p) => Date.parse(p.at));
  return (
    <div className={c.charts} aria-busy={!got}>
      {METRICS.map((k) => (
        <figure key={k}>
          <figcaption><strong>{title(k)}</strong>{now && <Current s={now} k={k} />}</figcaption>
          <Chart name={`${title(k)}, ${name}`} times={times} values={shown.map((p) => p[k])} step={got?.step_ms ?? 0} from={from} to={to} limit={limit(k)} at={at} onAt={setAt}
            say={(moment, v) => `${clock(moment, period)}: ${v === null ? t.day.none : percent(v)}`} empty={empty} />
        </figure>
      ))}
      <div className={c.marks} aria-hidden>{marks(period, to).map((m, n, all) => <span key={n}>{n === all.length - 1 ? t.now : mark(m, period)}</span>)}</div>
    </div>
  );
}

export function LoadHistory({ name, now }: { name: string; now: LoadServer | null }) {
  const [period, setPeriod] = useState<Period>('day');
  const [asTable, setAsTable] = useState(false);
  return (
    <div className={c.history}>
      <Panel title={t.history(name)} actions={(
        <div className={c.tools}>
          <SegmentedControl classNames={{ root: c.period, indicator: c.periodNow }} size="xs" aria-label={t.period} value={period} onChange={(v) => setPeriod(v as Period)} data={PERIODS.map((value) => ({ value, label: t.periods[value] }))} />
          <Button size="xs" onClick={() => setAsTable(!asTable)}>{asTable ? t.asChart : t.asTable}</Button>
        </div>
      )}>
        <Measures key={`${name} ${period}`} name={name} period={period} now={now} asTable={asTable} />
      </Panel>
    </div>
  );
}
