import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { countUpdates, exportProblem, needsDecision, orbitReleaseView, r8Issues, type OrbitState, type ExportView, type ImportView, type Incident, type ServerDrift, type Issue, type UpdateModule } from './lib.ts';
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
  const [drift, setDrift] = useState<ServerDrift[]>([]);
  const [exp, setExp] = useState<ExportView | null>(null);
  const [importing, setImporting] = useState(false);
  const [orbit, setOrbit] = useState<OrbitState | null>(null);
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
    api<{ servers: ServerDrift[] }>('/api/adoption/drift').then((d) => setDrift(d.servers), bad('drift'));
    api<{ orbit: OrbitState }>('/api/updates/controller').then((c) => setOrbit(c.orbit), bad('orbit'));
    api<ExportView>('/api/export').then(setExp, bad('export'));
    api<ImportView>('/api/import').then((i) => setImporting(i.active), bad('import'));
  }, []);
  const exportLine = exp && exportProblem(exp, importing);
  const avail = countUpdates(mods);
  const release = orbit && orbitReleaseView(orbit);
  const w = text.overviewWarn;
  return (
    <>
      <h2>{text.nav.overview}</h2>
      {err && <p role="alert">{err}</p>}
      <p>{open === null ? (err ? '—' : text.loading) : t.openIncidents(open)} <Link href="/incidents">{t.toIncidents}</Link></p>
      {importing && <p role="alert">{text.import.overview} <Link href="/import">{text.export.toImport}</Link></p>}
      {exportLine && <p role="alert">{text.export.title}: {exportLine} <Link href="/settings">{text.overviewWarn.toSettings}</Link></p>}
      {failed.export && <p role="alert">{text.export.title}: {t.notLoaded}</p>}
      {failed.import && <p role="alert">{text.import.title}: {t.notLoaded}</p>}
      <h3>{t.split}</h3>
      {failed.split ? <p role="alert">{t.notLoaded}</p> : split.length ? <ul>{split.map((c) => <li key={c.id}>{t.splitItem(c.title, c.signals.filter((x) => x.state === 'fail').map((x) => x.point))}</li>)}</ul> : <p>{t.noSplit}</p>}
      <h3>{t.adopted}</h3>
      {failed.drift ? <p role="alert">{t.notLoaded}</p> : drift.length ? <ul>{drift.map((d) => (
        <li key={d.server}>{d.server}: {d.error ? <strong role="alert">{text.drift.failed(new Date(d.error.at).toLocaleString('ru-RU'), d.error.message)}</strong> : !d.at ? text.drift.never : null}{' '}
          {d.at && <>{d.items.length ? <strong>{text.drift.count(d.items.length)}</strong> : !d.error && text.drift.none} <small>({text.drift.asOf(new Date(d.at).toLocaleString('ru-RU'))})</small></>}
          {d.risks.length > 0 && <ul>{d.risks.map((r) => <li key={r}>{r}</li>)}</ul>}
        </li>))}</ul> : <p>{text.drift.noAdopted}</p>} <Link href="/servers">{text.drift.toServers}</Link>
      <h3>{w.backups}</h3>
      {failed.warns ? <p role="alert">{t.notLoaded}</p> : warns.length ? <ul>{warns.map((x, n) => <li key={n}>{x.message}{(x.code === 'no_key' || x.code === 'no_telegram') && <> <Link href="/settings">{w.toSettings}</Link></>}</li>)}</ul> : <p>{w.none}</p>} <Link href="/backups">{w.toBackups}</Link>
      <h3>{w.updates}</h3>
      {mods.filter(needsDecision).flatMap((m) => m.pending.map((u) => <p key={`${m.module}${u.id}`} role="alert"><strong>{m.module} (#{u.id}): {w.needsDecision}</strong></p>))}
      <p>{failed.mods ? t.notLoaded : avail ? w.updatesAvail(avail) : w.noUpdates} <Link href="/updates">{w.toUpdates}</Link></p>
      {failed.orbit ? <p role="alert">{text.updates.ctl.release.title}: {t.notLoaded}</p> : release && release.kind !== 'current' && <p>{release.text} <Link href="/updates">{w.toUpdates}</Link></p>}
      <h3>{t.r8}</h3>
      {failed.r8 ? <p role="alert">{t.notLoaded}</p> : r8.length ? <ul>{r8.map((i, n) => <IssueItem key={n} i={i} />)}</ul> : <p>{t.noR8}</p>}
    </>
  );
}
