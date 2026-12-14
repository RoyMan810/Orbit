import { useEffect, useState } from 'react';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { domainKeys, setRole, type TLink, type Topology as T } from './lib.ts';
import { navigate, Link } from './nav.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import { text } from './text.ts';

interface KServer { id: string; name: string; status: string }

const BUILTIN = ['controller', 'monitoring'];
const emptyLink = (n: number): TLink => ({ id: `link-${n}`, kind: 'cascade', from: '', to: '', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '' });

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
  const allRoles = [...BUILTIN, ...d.modules.flatMap((m) => m.roles.map((r) => r.name))];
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
            </select>
          </label>
          <FieldIssues issues={d.issues} path={`servers[${i}].ingress`} />
          <div>
            {text.topology.roles}:{' '}
            {s.roles.map((r, n) => (
              <span key={r} style={{ marginRight: 8 }}>
                <strong>{r}</strong> <button onClick={() => edit(setRole(t, s.id, r, false))}>{text.topology.removeRole}</button>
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
          <p><button onClick={() => edit({ ...t, servers: t.servers.filter((_, n) => n !== i) })}>{text.topology.removeServer}</button></p>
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
          <label>{k} <input value={t.domains[k] ?? ''} onChange={(e) => edit({ ...t, domains: { ...t.domains, [k]: e.target.value } })} /></label>
          <FieldIssues issues={d.issues} path={`domains.${k}`} />
        </div>
      ))}

      <h3>{text.topology.links}</h3>
      {t.links.map((l, i) => {
        const set = (p: Partial<TLink>) => edit({ ...t, links: t.links.map((x, n) => (n === i ? { ...x, ...p } : x)) });
        const srv = (v: string, k: 'from' | 'to') => (
          <select value={v} onChange={(e) => set({ [k]: e.target.value })}>
            <option value="">—</option>
            {t.servers.map((s) => <option key={s.id}>{s.id}</option>)}
          </select>
        );
        return (
          <div key={i}>
            <input value={l.id} onChange={(e) => set({ id: e.target.value })} size={10} /> {srv(l.from, 'from')} → {srv(l.to, 'to')}{' '}
            <select value={l.outbound} onChange={(e) => set({ outbound: e.target.value as TLink['outbound'] })}><option>vless</option><option>hysteria2</option></select>{' '}
            <input type="number" value={l.bridge_port} onChange={(e) => set({ bridge_port: Number(e.target.value) })} style={{ width: 80 }} />{' '}
            <input value={l.expected_exit_ip} placeholder="ожидаемый выходной IP" onChange={(e) => set({ expected_exit_ip: e.target.value })} />{' '}
            <button onClick={() => edit({ ...t, links: t.links.filter((_, n) => n !== i) })}>{text.topology.removeRole}</button>
            <FieldIssues issues={d.issues} path={`links[${i}]`} deep />
          </div>
        );
      })}
      <button onClick={() => edit({ ...t, links: [...t.links, emptyLink(t.links.length + 1)] })}>{text.topology.addLink}</button>

      <h3>{text.topology.admin}</h3>
      <textarea rows={3} value={t.firewall.admin_allow_from.join('\n')}
        onChange={(e) => edit({ ...t, firewall: { ...t.firewall, admin_allow_from: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) } })} />
      <FieldIssues issues={d.issues} path="firewall.admin_allow_from" deep />
    </>
  );
}
