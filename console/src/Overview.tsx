import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { countUpdates, needsDecision, r8Issues, type Incident, type Issue, type UpdateModule } from './lib.ts';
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
  const [warns, setWarns] = useState<{ code: string; message: string }[]>([]);
  const [mods, setMods] = useState<UpdateModule[]>([]);
  const [err, setErr] = useState<string | null>(null);
  // блок, чей запрос не удался, показывает «не загружено», а не «нет предупреждений»
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const bad = (k: string) => (e: Error) => { setErr(e.message); setFailed((f) => ({ ...f, [k]: true })); };
    api<Incident[]>('/api/incidents?state=open').then((l) => setOpen(l.filter((i) => i.state === 'open').length), bad('open'));
    api<{ checks: SplitCheck[] }>('/api/monitoring/state').then((m) => setSplit(m.checks.filter((c) => c.observation_warning)), bad('split'));
    api<{ issues: Issue[] }>('/api/draft').then((d) => setR8(r8Issues(d.issues)), bad('r8'));
    api<{ warnings: { code: string; message: string }[] }>('/api/backups/warnings').then((w) => setWarns(w.warnings), bad('warns'));
    api<{ modules: UpdateModule[] }>('/api/updates').then((u) => setMods(u.modules), bad('mods'));
  }, []);
  const avail = countUpdates(mods);
  const w = text.overviewWarn;
  return (
    <>
      <h2>{text.nav.overview}</h2>
      {err && <p role="alert">{err}</p>}
      <p>{open === null ? (err ? '—' : text.loading) : t.openIncidents(open)} <Link href="/incidents">{t.toIncidents}</Link></p>
      <h3>{t.split}</h3>
      {failed.split ? <p role="alert">{t.notLoaded}</p> : split.length ? <ul>{split.map((c) => <li key={c.id}>{t.splitItem(c.title, c.signals.filter((x) => x.state === 'fail').map((x) => x.point))}</li>)}</ul> : <p>{t.noSplit}</p>}
      <h3>{w.backups}</h3>
      {failed.warns ? <p role="alert">{t.notLoaded}</p> : warns.length ? <ul>{warns.map((x, n) => <li key={n}>{x.message}{x.code === 'no_key' && <> <Link href="/settings">{w.toSettings}</Link></>}</li>)}</ul> : <p>{w.none}</p>} <Link href="/backups">{w.toBackups}</Link>
      <h3>{w.updates}</h3>
      {mods.filter(needsDecision).flatMap((m) => m.pending.map((u) => <p key={`${m.module}${u.id}`} role="alert"><strong>{m.module} (#{u.id}): {w.needsDecision}</strong></p>))}
      <p>{failed.mods ? t.notLoaded : avail ? w.updatesAvail(avail) : w.noUpdates} <Link href="/updates">{w.toUpdates}</Link></p>
      <h3>{t.r8}</h3>
      {failed.r8 ? <p role="alert">{t.notLoaded}</p> : r8.length ? <ul>{r8.map((i, n) => <IssueItem key={n} i={i} />)}</ul> : <p>{t.noR8}</p>}
    </>
  );
}
