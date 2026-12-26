import { useEffect, useState } from 'react';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { adoptedProject, assignableRoles, domainKeys, EXTERNAL_INGRESS, linksOfServer, parseLines, removeRole, removeServer, setDomain, setRole, type Topology as T } from './lib.ts';
import { navigate, Link } from './nav.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import { text } from './text.ts';

interface KServer { id: string; name: string; status: string }

export function Topology() {
  const d = useDraft();
  const [komodo, setKomodo] = useState<KServer[]>([]);
  const [komodoErr, setKomodoErr] = useState<string | null>(null);
  const [pick, setPick] = useState('');
  const [rolePick, setRolePick] = useState<Record<string, string>>({});
  useEffect(() => {
    api<KServer[]>('/api/servers').then(setKomodo, (e: Error) => setKomodoErr(e.message));
  }, []);

  const t = d.topology;
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!t) return <p>{text.loading}</p>;
  const edit = (next: T) => d.setTopology(next);
  const roleOwner = (role: string) => d.modules.find((m) => m.roles.some((r) => r.name === role));
  const allRoles = assignableRoles(d.modules);
  const ingressTypes = d.modules.filter((m) => m.id.startsWith('ingress-')).map((m) => m.id.slice('ingress-'.length));
  const free = komodo.filter((k) => !t.servers.some((s) => s.id === k.name));

  return (
    <>
      <h2>{text.nav.topology}</h2>
      <IssueList issues={d.issues} />
      <p>
        <button onClick={() => void d.validate(t)}>{text.validate}</button>{' '}
        <button onClick={() => void d.save(t, text.saved, text.saveRejected)}>{text.save}</button>{' '}
        <button onClick={() => void d.save(t, text.saved, text.saveRejected).then((ok) => ok && navigate('/plan', true))}>{text.topology.saveToPlan}</button>{' '}
        <Link href="/plan">{text.topology.toPlan}</Link> {d.status}
      </p>

      <h3>{text.topology.servers}</h3>
      {t.servers.map((s, i) => (
        <fieldset key={s.id}>
          <legend>{s.id}</legend>
          <FieldIssues issues={d.issues} path={`servers[${i}]`} />
          <FieldIssues issues={d.issues} path={`servers[${i}].address`} />
          <label>{text.topology.address} <input value={s.address ?? ''} onChange={(e) => edit({ ...t, servers: t.servers.map((x, n) => (n === i ? { ...x, address: e.target.value } : x)) })} /></label>{' '}
          <label>{text.topology.ingress}{' '}
            <select value={s.ingress ?? ''} onChange={(e) => edit({ ...t, servers: t.servers.map((x, n) => (n === i ? { ...x, ingress: e.target.value || undefined } : x)) })}>
              <option value="">{text.topology.noIngress}</option>
              {ingressTypes.map((x) => <option key={x}>{x}</option>)}
              <option value={EXTERNAL_INGRESS}>{text.topology.externalIngress}</option>
            </select>
          </label>
          <FieldIssues issues={d.issues} path={`servers[${i}].ingress`} />
          <div>
            {text.topology.roles}:{' '}
            {s.roles.map((r, n) => (
              <span key={r} style={{ marginRight: 8 }}>
                <strong>{r}</strong>{adoptedProject(s, r) && <small> ({text.adopt.adoptedAs(adoptedProject(s, r)!)})</small>} <button onClick={() => edit(removeRole(t, d.modules, s.id, r))}>{text.topology.removeRole}</button>
                <FieldIssues issues={d.issues} path={`servers[${i}].roles[${n}]`} />
              </span>
            ))}
          </div>
          <select value={rolePick[s.id] ?? ''} onChange={(e) => setRolePick({ ...rolePick, [s.id]: e.target.value })}>
            <option value="">—</option>
            {allRoles.filter((r) => !s.roles.includes(r)).map((r) => <option key={r}>{r}</option>)}
          </select>{' '}
          <button disabled={!rolePick[s.id]} onClick={() => { edit(setRole(t, s.id, rolePick[s.id], true)); setRolePick({ ...rolePick, [s.id]: '' }); }}>{text.topology.addRole}</button>
          {/* форма параметров экземпляра роли: только если модуль отдал схему */}
          {s.roles.map((r) => {
            const m = roleOwner(r);
            const schema = m?.roles.find((x) => x.name === r)?.config_schema;
            if (!m || !schema) return null;
            return (
              <details key={r} open>
                <summary>{text.modules.roleParams}: {r}</summary>
                <SchemaForm schema={schema} module={m.id} role={r} server={s.id} value={s.role_config?.[r]}
                  onChange={(v) => edit({ ...t, servers: t.servers.map((x, n) => (n === i ? { ...x, role_config: { ...x.role_config, [r]: v } } : x)) })} />
              </details>
            );
          })}
          <p><button onClick={() => edit(removeServer(t, s.id))}>{text.topology.removeServer}</button>{linksOfServer(t, s.id).length > 0 && <em role="alert"> {text.topology.removeServerLinks(linksOfServer(t, s.id))}</em>}</p>
        </fieldset>
      ))}
      <p>
        <select value={pick} onChange={(e) => setPick(e.target.value)}>
          <option value="">{text.topology.pickServer}</option>
          {free.map((k) => <option key={k.id} value={k.name}>{k.name} ({k.status})</option>)}
        </select>{' '}
        <button disabled={!pick} onClick={() => { edit({ ...t, servers: [...t.servers, { id: pick, roles: [] }] }); setPick(''); }}>{text.topology.addServer}</button>
        {komodoErr && <span role="alert"> {komodoErr}</span>}
      </p>

      <h3>{text.topology.domains}</h3>
      {domainKeys(t, d.modules).map((k) => (
        <div key={k}>
          <label>{k} <input value={t.domains[k] ?? ''} onChange={(e) => edit(setDomain(t, k, e.target.value))} /></label>
          <FieldIssues issues={d.issues} path={`domains.${k}`} />
        </div>
      ))}

      <h3>{text.topology.links}</h3>
      <p><Link href="/cascades">{text.topology.linksMoved}</Link></p>

      <h3>{text.topology.admin}</h3>
      <p id="admin-allow-hint">{text.topology.adminHint}</p>
      <Lines label={text.topology.admin} describedBy="admin-allow-hint" value={t.firewall.admin_allow_from} onChange={(v) => edit({ ...t, firewall: { ...t.firewall, admin_allow_from: v } })} />
      <FieldIssues issues={d.issues} path="firewall.admin_allow_from" deep />
    </>
  );
}

/** Список по строке на значение. Набранный текст хранится как есть (пустая строка после Enter не пропадает), наружу идёт разобранный список. */
export function Lines({ value, onChange, label, describedBy }: { value: string[]; onChange: (v: string[]) => void; label?: string; describedBy?: string }) {
  const [raw, setRaw] = useState('');
  const shown = parseLines(raw).join('\n') === value.join('\n') ? raw : value.join('\n');
  return <textarea rows={3} aria-label={label} aria-describedby={describedBy} value={shown} onChange={(e) => { setRaw(e.target.value); onChange(parseLines(e.target.value)); }} />;
}
