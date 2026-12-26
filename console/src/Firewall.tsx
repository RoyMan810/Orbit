import { useEffect, useState } from 'react';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { checkVerdict, dockerPortRows, toggleClose, fmtFrom, fmtPort, fwPerServer, isPlannedAdd, setCloseAllow, setFwPerServer, setSshAllow, sshChoice, toggleForeign, type FirewallServer, type Topology } from './lib.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';
import { Lines } from './Topology.tsx';

const t = text.firewall;
const red = { color: '#b00020' } as const;
const warn = { color: '#8a6d00' } as const;
/** boolean | null словами: null это «неизвестно», не «нет». */
const yn = (v: boolean | null) => (v === null ? t.unknown : v ? t.yes : t.no);

function Card({ s, top, edit, issues }: { s: FirewallServer; top: Topology; edit: (n: Topology) => void; issues: import('./lib.ts').Issue[] }) {
  const o = s.observed;
  const per = fwPerServer(top, s.id);
  const manage = per.manage ?? false;
  const marked = per.delete_foreign ?? [];
  const base = `firewall.per_server.${s.id}`;
  const ssh = sshChoice(top, s.id);
  return (
    <fieldset>
      <legend>{s.id}{s.address && ` (${s.address})`}</legend>
      <label><input type="checkbox" checked={manage} onChange={(e) => edit(setFwPerServer(top, s.id, { manage: e.target.checked }))} /> {t.manage}</label>
      {manage && s.observed?.enabled !== true && <p style={warn}>{t.manageWarn}</p>}
      <FieldIssues issues={issues} path={base} deep />
      {manage && (
        <fieldset>
          <legend>{t.sshTitle}</legend>
          <label><input type="radio" name={`ssh-${s.id}`} checked={ssh.mode === 'list'} onChange={() => edit(setSshAllow(top, s.id, ssh.mode === 'any' ? [] : ssh.list))} /> {t.sshList}</label>{' '}
          <label><input type="radio" name={`ssh-${s.id}`} checked={ssh.mode === 'any'} onChange={() => edit(setSshAllow(top, s.id, ['0.0.0.0/0']))} /> {t.sshAny}</label>
          {ssh.mode === 'list' && <div><label>{t.sshAddresses}<br /><Lines value={ssh.list} onChange={(v) => edit(setSshAllow(top, s.id, v))} /></label></div>}
          {ssh.mode === 'any' && <p style={warn}>{t.sshAnyWarn}</p>}
          {ssh.inherited && <p>{t.sshInherited(ssh.list.join(', '))}</p>}
          {ssh.mode === null && <p style={warn}>{t.sshNone}</p>}
        </fieldset>
      )}
      {s.observed_error && <p role="alert" style={red}>{t.readError}: {s.observed_error}</p>}
      {o && (
        <p>
          {!o.installed ? t.notInstalled : o.enabled ? t.enabled : t.disabled}
          {o.defaults && <>; {t.defaults}: {o.defaults.incoming}/{o.defaults.outgoing}/{o.defaults.routed}</>}
          {o.ipv6 !== null && <>; {t.ipv6}: {yn(o.ipv6)}</>}
          {o.rollback_armed && <strong style={red}> {t.rollbackArmed}</strong>}
        </p>
      )}
      {(s.warnings.length > 0 || s.drift.length > 0) && <ul style={warn}>{[...s.warnings, ...s.drift].map((w, n) => <li key={n}>{w}</li>)}</ul>}

      {manage && (
        <>
          <h4>{t.desired}</h4>
          <table><tbody>
            {s.desired.map((r, n) => (
              <tr key={n}><td>{fmtPort(r.port)}/{r.proto}</td><td>{fmtFrom(r.from, t.all)}</td><td>{r.tag}</td><td>{!s.diff ? t.unknown : isPlannedAdd(s.diff, r) ? t.willAdd : t.present}</td></tr>
            ))}
          </tbody></table>
          {s.diff && s.diff.remove.length > 0 && (
            <><h4>{t.willRemove}</h4><ul>{s.diff.remove.map((r, n) => <li key={n}><code>{r.raw}</code></li>)}</ul></>
          )}
        </>
      )}

      {s.foreign.length > 0 && (
        <>
          <h4>{t.foreign}</h4>
          <p>{t.foreignHint}</p>
          <table><tbody>
            {s.foreign.map((r) => (
              <tr key={r.raw}>
                <td><code>{r.raw}</code></td>
                <td><label><input type="checkbox" checked={marked.includes(r.raw)} onChange={(e) => edit(setFwPerServer(top, s.id, { delete_foreign: toggleForeign(per.delete_foreign, r.raw, e.target.checked) }))} /> {t.deleteForeign}</label></td>
              </tr>
            ))}
          </tbody></table>
        </>
      )}

      {o?.docker && (
        <>
          <h4>{t.docker}</h4>
          <p>{t.backend}: {o.docker.backend ?? '—'}; ip_forward: {yn(o.docker.ip_forward)}</p>
          {o.docker.backend?.startsWith('nftables') && <p style={warn}>{t.nftables}</p>}
          <ul>
            {dockerPortRows(o, per.close_published).map((p) => {
              const web = p.port === 80 || p.port === 443;
              // уже отмеченный порт всегда можно снять
              const canToggle = manage && (p.entry !== undefined || (!web && o.docker?.backend === 'iptables'));
              return (
                <li key={`${p.port}/${p.proto}`}>
                  {p.publications.length ? p.publications.map((x) => t.published(p.port, p.proto, x.container, x.host_ip)).join('; ') : t.notPublished(p.port, p.proto)}
                  {' '}<strong style={p.state === 'closed' ? undefined : warn}>{t.portState[p.state]}</strong>
                  {canToggle && (
                    <> <label><input type="checkbox" checked={p.entry !== undefined} onChange={(e) => edit(setFwPerServer(top, s.id, { close_published: toggleClose(per.close_published, p.port, p.proto, e.target.checked) }))} /> {p.entry?.allow_from ? t.closeExcept(p.entry.allow_from.join(', ')) : t.close}</label></>
                  )}
                  {manage && p.entry && <div><label>{t.closeAllow}<br /><Lines value={p.entry.allow_from ?? []} onChange={(v) => edit(setFwPerServer(top, s.id, { close_published: setCloseAllow(per.close_published, p.port, p.proto, v) }))} /></label></div>}
                  {web && <> {t.webEntry}</>}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {s.check && (
        <>
          <h4>{t.check} ({t.checkedAt} {s.check.at}{s.check.from_server && `, ${s.check.from_server}`})</h4>
          {s.check.status === 'not-checked' && <p>{t.notChecked}: {s.check.reason}</p>}
          {s.check.status === 'done' && (
            <table>
              <thead><tr><th>{t.cols.address}</th><th>{t.cols.port}</th><th>{t.cols.expect}</th><th>{t.cols.result}</th></tr></thead>
              <tbody>
                {s.check.results.map((c, n) => {
                  const v = checkVerdict(c);
                  return (
                    <tr key={n} style={v === 'mismatch' ? red : v === 'unknown' ? warn : undefined}>
                      <td>{c.address}</td><td>{c.port}/{c.proto}</td><td>{t.expect[c.expect]}</td>
                      <td>{t.result[c.result]} ({t.verdict[v]})</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}
    </fieldset>
  );
}

export function Firewall() {
  const d = useDraft();
  const [servers, setServers] = useState<FirewallServer[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const load = () => api<{ servers: FirewallServer[] }>('/api/firewall').then((r) => { setServers(r.servers); setErr(null); }, (e: Error) => setErr(e.message));
  useEffect(() => void load(), []);
  const runCheck = () => {
    setChecking(true);
    setErr(null);
    api<{ servers: FirewallServer[] }>('/api/firewall/check', 'POST', {}).then((r) => setServers(r.servers), (e: Error) => setErr(e.message)).finally(() => setChecking(false));
  };

  const top = d.topology;
  if (d.error || (err && !servers)) return <p role="alert">{d.error ?? err}</p>;
  if (!top || !servers) return <p>{text.loading}</p>;
  return (
    <>
      <h2>{text.nav.firewall}</h2>
      {err && <p role="alert">{err}</p>}
      <IssueList issues={d.issues} />
      <p>
        <button onClick={() => void d.save(top, text.saved, text.saveRejected).then((ok) => { if (ok) void load(); })}>{text.save}</button>{' '}
        <button disabled={checking} onClick={runCheck}>{checking ? t.checking : t.checkRun}</button>{' '}
        <Link href="/plan">{t.toPlan}</Link> {d.status}
      </p>
      {servers.map((s) => <Card key={s.id} s={s} top={top} edit={d.setTopology} issues={d.issues} />)}
    </>
  );
}
