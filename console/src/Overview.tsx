import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { r8Issues, type Incident, type Issue } from './lib.ts';
import { IssueItem } from './Issues.tsx';
import { Link } from './nav.tsx';
import { text } from './text.ts';

const t = text.overview;

/** Проверка, отказ которой видят не все точки: инцидента нет, нужна проверка самой точки. */
interface SplitCheck { id: string; title: string; observation_warning: boolean; signals: { point: string; state: string }[] }

/** Главная: открытые инциденты, расхождения точек наблюдения (CR-28 п. 2) и предупреждения R8 из валидации черновика. */
export function Overview() {
  const [open, setOpen] = useState<number | null>(null);
  const [r8, setR8] = useState<Issue[]>([]);
  const [split, setSplit] = useState<SplitCheck[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    api<Incident[]>('/api/incidents?state=open').then((l) => setOpen(l.filter((i) => i.state === 'open').length), (e: Error) => setErr(e.message));
    api<{ checks: SplitCheck[] }>('/api/monitoring/state').then((m) => setSplit(m.checks.filter((c) => c.observation_warning)), (e: Error) => setErr(e.message));
    api<{ issues: Issue[] }>('/api/draft').then((d) => setR8(r8Issues(d.issues)), (e: Error) => setErr(e.message));
  }, []);
  return (
    <>
      <h2>{text.nav.overview}</h2>
      {err && <p role="alert">{err}</p>}
      <p>{open === null ? (err ? '—' : text.loading) : t.openIncidents(open)} <Link href="/incidents">{t.toIncidents}</Link></p>
      <h3>{t.split}</h3>
      {split.length ? <ul>{split.map((c) => <li key={c.id}>{t.splitItem(c.title, c.signals.filter((x) => x.state === 'fail').map((x) => x.point))}</li>)}</ul> : <p>{t.noSplit}</p>}
      <h3>{t.r8}</h3>
      {r8.length ? <ul>{r8.map((i, n) => <IssueItem key={n} i={i} />)}</ul> : <p>{t.noR8}</p>}
    </>
  );
}
