import { useEffect, useState } from 'react';
import { api, saveDraft, useDraft, ApiError } from './api.ts';
import { AdoptedEnv } from './AdoptedEnv.tsx';
import { Drift } from './Drift.tsx';
import { FieldIssues, IssueList } from './Issues.tsx';
import { adoptRoles, domainKeys, manageRefusal, removeRole, restoreAdopted, roleTaken, setDomain, setLevel, type AdoptedEntry, type DiscoveredProject, type FirewallState, type Issue, type ModuleInfo, type Topology } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { text } from './text.ts';

const t = text.adopt;

interface Secret { module: string; title: string; description: string; set: boolean }
interface Adoption { applied: Topology | null; secrets: Secret[]; servers: Record<string, { at: string; projects: DiscoveredProject[] }> }
interface Candidate {
  project: string | null; run_directory: string | null; status: DiscoveredProject['status']; reasons: string[]; containers: string[];
  roles: { role: string; version: string | null; differences: string[] }[];
  state: 'new' | 'adopted' | 'orbit'; entry: AdoptedEntry | null; refusal: string | null; domains: Record<string, string[]>;
}
interface StaticInstall { role: string; root: string; domains: string[]; state: 'new' | 'adopted'; refusal: string | null }
interface Found {
  server: string; error?: string; projects: Candidate[]; static_installs: StaticInstall[];
  published: { container: string; port: number; proto: string }[];
  ingress: { listeners: { port: number; process: string; container: string | null }[]; sites: { file: string; server_names: string[]; proxy: string[]; root: string | null }[] };
  firewall: { state: FirewallState | null; error: string | null };
}
interface Check { server: string; role: string; status: 'ok' | 'degraded' | 'fail'; message: string }

function SecretForm({ s, onSaved }: { s: Secret; onSaved: () => void }) {
  const [value, setValue] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api('/api/adoption/secret', 'PUT', { module: s.module, value: value.trim() });
      setValue('');
      setMsg({ ok: true, text: t.secretSaved });
      onSaved();
    } catch (x) {
      setMsg({ ok: false, text: (x as Error).message });
    }
  };
  return (
    <form onSubmit={(e) => void save(e)}>
      <label>{s.title} ({s.set ? t.isSet : t.notSet}) <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} /></label>{' '}
      <button disabled={!value.trim()}>{t.saveSecret}</button> {msg && <span role={msg.ok ? 'status' : 'alert'}>{msg.text}</span>}
      <div><small>{s.description}</small></div>
    </form>
  );
}

function ServerFacts({ f }: { f: Found }) {
  const { state, error } = f.firewall;
  return (
    <ul>
      <li>{t.web}: {f.ingress.listeners.map((l) => `${l.port} ${l.container ?? l.process}`).join(', ') || t.nothing}</li>
      <li>{t.published}: {f.published.map((p) => `${p.port}/${p.proto} (${p.container})`).join(', ') || t.nothing}</li>
      <li>{t.ufw}: {error || !state ? <span role="alert">{t.ufwUnknown}{error && `: ${error}`}</span> : state.enabled ? <details style={{ display: 'inline-block' }}><summary>{t.ufwOn(state.rules.length)}</summary>{state.rules.map((r, i) => <div key={i}><code>{r.raw}</code></div>)}</details> : t.ufwOff}</li>
      {f.ingress.sites.length > 0 && <li><details><summary>{t.sites}: {f.ingress.sites.length}</summary>{f.ingress.sites.map((s, i) => <div key={i}>{s.server_names.join(', ') || '—'} → {s.proxy.join(', ') || s.root || '—'}</div>)}</details></li>}
    </ul>
  );
}

/** Мастер принятия (ТЗ 15). Отметка сразу правит черновик, поэтому отдельного состояния выбора нет; план и подтверждение на экране План. */
export function Adopt() {
  const d = useDraft();
  const [servers, setServers] = useState<{ name: string; status: string }[] | null>(null);
  const [info, setInfo] = useState<Adoption | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [found, setFound] = useState<Found[] | null>(null);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const fail = (e: Error) => setErr(e.message);
  const loadInfo = () => void api<Adoption>('/api/adoption').then(setInfo, fail);
  useEffect(() => {
    api<{ name: string; status: string }[]>('/api/servers').then(setServers, fail);
    loadInfo();
  }, []);

  const top = d.topology;
  if (d.error) return <p role="alert">{d.error}</p>;
  if (!top) return <p>{text.loading}</p>;
  const edit = (next: Topology) => { setChecks(null); d.setTopology(next); };
  const during = async (label: string, run: () => Promise<void>) => {
    setBusy(label);
    setErr(null);
    try {
      await run();
    } catch (e) {
      fail(e as Error);
    } finally {
      setBusy(null);
    }
  };
  const discover = () => during(t.discovering, async () => setFound((await api<{ servers: Found[] }>('/api/adoption/discover', 'POST', { servers: picked })).servers));
  const saveAndCheck = () => during(t.checking, async () => {
    if (await d.save(top, text.saved, text.saveRejected)) setChecks((await api<{ checks: Check[] }>('/api/adoption/check', 'POST')).checks);
  });
  const adopting = top.servers.map((s, i) => ({ s, i })).filter(({ s }) => s.adopted?.length || s.adopted_static?.length);
  const drop = (server: string, roles: string[]) => edit(roles.reduce((x, r) => removeRole(x, d.modules, server, r), top));

  return (
    <>
      <h2>{t.title}</h2>
      <p>{t.intro}</p>
      {err && <p role="alert">{err}</p>}

      <h3>{t.s1}</h3>
      <p>{t.s1hint} <Link href="/servers">{t.toServers}</Link></p>
      {servers?.length === 0 && <p>{t.noServers}</p>}
      {servers?.map((s) => (
        <label key={s.name} style={{ marginRight: 12 }}>
          <input type="checkbox" disabled={s.status !== 'online'} checked={picked.includes(s.name)} onChange={(e) => setPicked(e.target.checked ? [...picked, s.name] : picked.filter((x) => x !== s.name))} /> {s.name}{s.status !== 'online' && ' (недоступен)'}
        </label>
      ))}

      <h3>{t.s2}</h3>
      {info?.secrets.map((s) => <SecretForm key={s.module} s={s} onSaved={loadInfo} />)}

      <h3>{t.s3}</h3>
      <button disabled={!picked.length || !!busy} onClick={() => void discover()}>{t.discover}</button> {busy && <span role="status">{busy}</span>}

      {found && <h3>{t.s4}</h3>}
      {found?.map((f) => {
        const draft = top.servers.find((s) => s.id === f.server);
        if (f.error !== undefined) return <fieldset key={f.server}><legend>{f.server}</legend><p role="alert">{f.error}</p></fieldset>;
        return (
          <fieldset key={f.server}>
            <legend>{f.server}</legend>
            {f.projects.map((p) => {
              const { entry } = p;
              const notes = [...new Set([...p.reasons, ...p.roles.flatMap((r) => r.differences)])];
              const taken = p.state === 'new' && entry ? roleTaken(draft, entry.project, Object.keys(entry.roles)) : undefined;
              return (
                <div key={p.project ?? p.containers[0]} style={{ marginBottom: 8 }}>
                  {p.state === 'new' && entry && !taken && (
                    <label><input type="checkbox" checked={!!draft?.adopted?.some((a) => a.project === entry.project)}
                      onChange={(e) => (e.target.checked ? edit(adoptRoles(top, d.modules, f.server, { entry }, p.domains)) : drop(f.server, Object.keys(entry.roles)))} /> {t.take}</label>
                  )}{' '}
                  <strong>{p.project ?? p.containers.join(', ')}</strong> {p.run_directory && <code>{p.run_directory}</code>}: {p.state === 'new' ? t.status[p.status] : t.state[p.state]}
                  {p.roles.length > 0 && <div>{p.roles.map((r) => `${r.role}, ${t.version} ${r.version ?? t.unknownVersion}`).join('; ')}</div>}
                  {notes.length > 0 && <div><small>{notes.join('; ')}</small></div>}
                  {(p.refusal || taken) && <div role="alert">{t.refused}: {p.refusal ?? t.taken(taken!)}</div>}
                </div>
              );
            })}
            {f.static_installs.map((x) => {
              const taken = x.state === 'new' ? roleTaken(draft, x.root, [x.role]) : undefined;
              return <div key={x.root}>
                {x.state === 'new' && !x.refusal && !taken && (
                  <label><input type="checkbox" checked={!!draft?.adopted_static?.some((a) => a.role === x.role && a.root === x.root)}
                    onChange={(e) => (e.target.checked ? edit(adoptRoles(top, d.modules, f.server, { static: { role: x.role, root: x.root } }, { [x.role]: x.domains })) : drop(f.server, [x.role]))} /> {t.take}</label>
                )}{' '}
                <strong>{x.role}</strong>: {x.state === 'adopted' ? t.state.adopted : t.staticFiles(x.root)}
                {(x.refusal || taken) && <div role="alert">{t.refused}: {x.refusal ?? t.taken(taken!)}</div>}
              </div>;
            })}
            <ServerFacts f={f} />
          </fieldset>
        );
      })}

      <h3>{t.s5}</h3>
      <p>{adopting.length === 0 ? t.nothingPicked : <>{t.s5hint} <Link href="/cascades">{text.nav.cascades}</Link></>}</p>
          {adopting.map(({ s, i }) => (
            <div key={s.id}>
              <label>{s.id}: {text.topology.address} <input value={s.address ?? ''} onChange={(e) => edit({ ...top, servers: top.servers.map((x, n) => (n === i ? { ...x, address: e.target.value } : x)) })} /></label>
              <FieldIssues issues={d.issues} path={`servers[${i}].address`} />
            </div>
          ))}
          {adopting.length > 0 && domainKeys(top, d.modules).map((k) => (
            <div key={k}>
              <label>{k} <input value={top.domains[k] ?? ''} onChange={(e) => edit(setDomain(top, k, e.target.value))} /></label>{!top.domains[k] && <small> {t.noDomain}</small>}
              <FieldIssues issues={d.issues} path={`domains.${k}`} />
            </div>
          ))}
          {d.issues.length > 0 && <IssueList issues={d.issues} />}
          <p><button disabled={!!busy} onClick={() => void saveAndCheck()}>{t.save}</button> {d.status}</p>
          {checks && <ul>{checks.map((c) => <li key={`${c.server}/${c.role}`} role={c.status === 'fail' ? 'alert' : undefined}><strong>{t.check[c.status]}</strong> {c.server} / {c.role}: {c.message}</li>)}</ul>}
          <h3>{t.s6}</h3>
          <p>{t.s6hint}</p>
          <button disabled={!checks || checks.some((c) => c.status === 'fail')} onClick={() => navigate('/plan')}>{t.toPlan}</button>
    </>
  );
}

/** Имя стека Komodo принятого проекта, как adoptedStackName на сервере. */
const stackOf = (server: string, project: string) => `${server}-adopted-${project}`;

/** Принятые установки на экране Серверы: уровень и снятие с управления. Каждое действие сохраняет черновик и открывает план. */
export function AdoptedList() {
  const [env, setEnv] = useState<string | null>(null);
  const [data, setData] = useState<{ topology: Topology; applied: Topology | null; modules: ModuleInfo[]; servers: Adoption['servers'] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  useEffect(() => {
    Promise.all([api<{ topology: Topology }>('/api/draft'), api<ModuleInfo[]>('/api/modules'), api<Adoption>('/api/adoption')])
      .then(([x, modules, a]) => setData({ topology: x.topology, modules, applied: a.applied, servers: a.servers }), (e: Error) => setErr(e.message));
  }, []);
  const change = async (next: Topology, question: string) => {
    if (!confirm(question)) return;
    setErr(null);
    setIssues([]);
    try {
      await saveDraft(next);
      navigate('/plan');
    } catch (e) {
      setErr(`${t.rejected}: ${(e as Error).message}`);
      if (e instanceof ApiError && Array.isArray(e.body.issues)) { setErr(t.rejected); setIssues(e.body.issues as Issue[]); }
    }
  };
  // действует то, что применено; черновик показывается рядом как ожидающее изменение
  const list = (x: Topology | null | undefined) => x?.servers.flatMap((s) => (s.adopted ?? []).map((a) => ({ server: s.id, a }))) ?? [];
  const live = list(data?.applied);
  const drafts = list(data?.topology);
  const same = (x: { server: string; a: AdoptedEntry }) => (y: { server: string; a: AdoptedEntry }) => x.server === y.server && x.a.project === y.a.project;
  const rows = [...live, ...drafts.filter((x) => !live.some(same(x)))].map((x) => ({ ...x, applied: live.includes(x), draft: drafts.find(same(x))?.a, seen: data?.servers[x.server], found: data?.servers[x.server]?.projects.find((p) => p.name === x.a.project) }));
  return (
    <>
      <h3>{t.list}</h3>
      <p><Link href="/adopt">{t.open}</Link></p>
      {err && <p role="alert">{err}</p>}
      {issues.length > 0 && <IssueList issues={issues} />}
      {data && (rows.length === 0 ? <p>{t.none}</p> : (
        <table>
          <thead><tr>{Object.values(t.cols).map((c) => <th key={c}>{c}</th>)}<th /></tr></thead>
          <tbody>
            {rows.map(({ server, a, applied, draft, seen, found }) => {
              const refusal = manageRefusal(a, found);
              const { topology, modules } = data;
              const pending = !applied ? t.pendingNew : !draft ? t.pendingRelease : draft.level !== a.level ? t.pendingLevel(t.level[draft.level]) : null;
              return (
                <tr key={`${server}/${a.project}`}>
                  <td>{server}</td><td>{a.project}</td><td>{Object.keys(a.roles).join(', ')}</td><td>{applied ? t.level[a.level] : '—'}{pending && <div><small>{pending}</small></div>}</td>
                  <td>{found ? <>{found.notes.join('; ') || '—'} <small>({t.asOf(seen!.at)})</small></> : t.notChecked}</td>
                  <td>
                    {!draft ? <button onClick={() => void change(restoreAdopted(topology, data.applied!, modules, server, a), t.undoConfirm(a.project))}>{t.undo}</button> : <>
                    {applied && a.level === 'manage' && <button onClick={() => setEnv(env === stackOf(server, a.project) ? null : stackOf(server, a.project))}>{text.env.open}</button>}{' '}
                    {draft.level === 'observe'
                      ? <><button disabled={!!refusal} onClick={() => void change(setLevel(topology, server, a.project, 'manage'), t.manageConfirm(a.project))}>{t.manage}</button>{refusal && <small> {refusal}</small>}</>
                      : <button onClick={() => void change(setLevel(topology, server, a.project, 'observe'), `${t.observe}: ${a.project}?`)}>{t.observe}</button>}{' '}
                    <button onClick={() => void change(Object.keys(a.roles).reduce((x, r) => removeRole(x, modules, server, r), topology), t.releaseConfirm(a.project))}>{t.release}</button></>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ))}
      {data && live.length > 0 && <Drift draft={data.topology} change={change} />}
      {env && <AdoptedEnv key={env} stack={env} onClose={() => setEnv(null)} />}
    </>
  );
}
