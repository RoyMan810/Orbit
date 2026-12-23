import { useEffect, useState } from 'react';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { nextLinkId, numOrUndef, patchLink, removeLink, type LinkSummary, type TLink } from './lib.ts';
import { navigate, Link } from './nav.tsx';
import { text } from './text.ts';

const t = text.cascades;
const emptyLink = (id: string): TLink => ({ id, kind: 'cascade', from: '', to: '', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '' });
const color = { ok: '#1b5e20', fail: '#b00020', skipped: '#555', unknown: '#8a6d00' } as const;

interface ServiceUserOptions { service_user?: { const: string; title?: string }[]; message?: string }

/** Итоги C1/C2/C3 по точкам; unknown и skipped показываются как есть, а не как ок. */
function Results({ summary }: { summary?: LinkSummary }) {
  if (!summary?.checks.length) return <p>{t.noResults}</p>;
  return (
    <table>
      <tbody>
        {summary.checks.map((c) => (
          <tr key={c.check_id}>
            <td>{t.kind[c.kind]}</td><td>{c.title}</td>
            {c.points.map((p) => (
              <td key={p.point} style={{ color: color[p.state] }} title={p.message}>
                {p.point && `${p.point}: `}<strong>{t.state[p.state]}</strong>{p.message && ` (${p.message})`}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Cascades() {
  const d = useDraft();
  const [options, setOptions] = useState<{ const: string; title?: string }[]>([]);
  const [optionsErr, setOptionsErr] = useState<string | null>(null);
  const [state, setState] = useState<LinkSummary[]>([]);
  const [stateErr, setStateErr] = useState<string | null>(null);
  useEffect(() => {
    api<ServiceUserOptions>('/api/links/service-user-options').then(
      (r) => { setOptions(r.service_user ?? []); setOptionsErr(r.message ?? null); },
      () => setOptionsErr(t.optionsFailed), // маршрута может не быть или он недоступен: ввод вручную
    );
    api<{ links?: LinkSummary[] }>('/api/monitoring/state').then((r) => setState(r.links ?? []), (e: Error) => setStateErr(e.message));
  }, []);

  const top = d.topology;
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!top) return <p>{text.loading}</p>;
  const edit = d.setTopology;
  return (
    <>
      <h2>{text.nav.cascades}</h2>
      <p>{t.intro}</p>
      <IssueList issues={d.issues} />
      <p>
        <button onClick={() => void d.validate(top)}>{text.validate}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected)}>{text.save}</button>{' '}
        <button onClick={() => void d.save(top, text.saved, text.saveRejected).then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button>{' '}
        <Link href="/plan">{text.topology.toPlan}</Link> {d.status}
      </p>
      {stateErr && <p role="alert">{stateErr}</p>}
      <datalist id="service-users">{options.map((o) => <option key={o.const} value={o.const}>{o.title}</option>)}</datalist>
      {top.links.map((l, i) => {
        const set = (p: Partial<TLink>) => edit({ ...top, links: top.links.map((x, n) => (n === i ? patchLink(x, p) : x)) });
        const srv = (v: string, k: 'from' | 'to') => (
          <select value={v} onChange={(e) => set({ [k]: e.target.value })}>
            <option value="">—</option>
            {top.servers.map((s) => <option key={s.id}>{s.id}</option>)}
          </select>
        );
        const th = (k: 'failure' | 'success', label: string) => (
          <label>{label} <input type="number" min={1} max={10} style={{ width: 60 }} value={l.thresholds?.[k] ?? ''}
            onChange={(e) => set({ thresholds: { ...l.thresholds, [k]: numOrUndef(e.target.value) } })} /></label>
        );
        return (
          <fieldset key={i}>
            <legend>{l.id}</legend>
            <input value={l.id} onChange={(e) => set({ id: e.target.value })} size={12} /> {srv(l.from, 'from')} → {srv(l.to, 'to')}{' '}
            <label>{t.outbound} <select value={l.outbound} onChange={(e) => set({ outbound: e.target.value as TLink['outbound'] })}><option>vless</option><option>hysteria2</option></select></label>{' '}
            <label>{t.port} <input type="number" value={l.bridge_port || ''} onChange={(e) => set({ bridge_port: Number(e.target.value) })} style={{ width: 80 }} /></label>{' '}
            <label>{t.exitIp} <input value={l.expected_exit_ip} onChange={(e) => set({ expected_exit_ip: e.target.value })} /></label>
            <div>{t.thresholds}: {th('failure', t.failure)} {th('success', t.success)}</div>
            <div>
              <label>{t.serviceUser} <input list="service-users" value={l.service_user ?? ''} onChange={(e) => set({ service_user: e.target.value })} /></label>{' '}
              <button onClick={() => set({ service_user: '' })}>{t.clear}</button>
              {optionsErr && <em> {optionsErr}</em>}
            </div>
            <FieldIssues issues={d.issues} path={`links[${i}]`} deep />
            <h4>{t.results}</h4>
            {stateErr ? <p>{text.overview.notLoaded}</p> : <Results summary={state.find((s) => s.link === l.id)} />}
            <p><button onClick={() => edit(removeLink(top, i))}>{t.remove}</button> <em>{t.removeHint}</em></p>
          </fieldset>
        );
      })}
      <button onClick={() => edit({ ...top, links: [...top.links, emptyLink(nextLinkId(top.links))] })}>{t.add}</button>
    </>
  );
}
