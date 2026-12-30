import { useEffect, useState, type ReactNode } from 'react';
import { Button, Checkbox, Fieldset, PasswordInput, TextInput, Timeline, Title } from '@mantine/core';
import { api, saveDraft, useDraft, ApiError } from './api.ts';
import { AdoptedEnv } from './AdoptedEnv.tsx';
import { Drift } from './Drift.tsx';
import { FieldIssues, IssueList } from './Issues.tsx';
import { adoptRoles, domainKeys, manageRefusal, removeRole, restoreAdopted, roleTaken, setDomain, setLevel, type AdoptedEntry, type DiscoveredProject, type FirewallState, type Issue, type ModuleInfo, type Topology } from './lib.ts';
import { Link, LinkButton, navigate } from './nav.tsx';
import { text } from './text.ts';
import { ask, type Question } from './ui/dialog.tsx';
import { Process } from './ui/Process.tsx';
import { Empty, Facts, Hint, Ic, Loading, LoadError, Notice, Page, Row, Section, Status, type StatusKind } from './ui/ui.tsx';
import c from './Adopt.module.css';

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

const foundKind: Record<DiscoveredProject['status'], StatusKind> = { recognized: 'ok', partial: 'warn', unrecognized: 'unknown' };
const checkKind: Record<Check['status'], StatusKind> = { ok: 'ok', degraded: 'warn', fail: 'fail' };
/** Шаги мастера: вид Timeline из темы Orbit, тот же у импорта. */
export const steps = { bulletSize: 30, lineWidth: 2, classNames: { root: c.steps, item: c.item, itemBullet: c.bullet, itemTitle: c.title, itemContent: c.content } } as const;

function SecretForm({ s, onSaved }: { s: Secret; onSaved: () => void }) {
  const [value, setValue] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const save = async () => {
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
    <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className={c.secret}>
        <PasswordInput label={s.title} description={s.description} autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} />
        <Button type="submit" disabled={!value.trim()} leftSection={<Ic name="save" />}>{t.saveSecret}</Button>
      </div>
      {msg && !msg.ok ? <Notice kind="fail">{msg.text}</Notice> : <span role={msg ? 'status' : undefined}><Status kind={s.set ? 'ok' : 'disabled'}>{`${msg ? `${msg.text}: ` : ''}${s.set ? t.isSet : t.notSet}`}</Status></span>}
    </form>
  );
}

function ServerFacts({ f }: { f: Found }) {
  const { state, error } = f.firewall;
  return (
    <div className={c.facts}>
      <Facts items={[
        [t.web, f.ingress.listeners.map((l) => `${l.port} ${l.container ?? l.process}`).join(', ') || t.nothing],
        [t.published, f.published.map((p) => `${p.port}/${p.proto} (${p.container})`).join(', ') || t.nothing],
        [t.ufw, error || !state ? <span role="alert"><Status kind="unknown">{t.ufwUnknown}</Status>{error && <div>{error}</div>}</span>
          : state.enabled ? <details><summary>{t.ufwOn(state.rules.length)}</summary>{state.rules.map((r, i) => <div key={i}><code>{r.raw}</code></div>)}</details> : t.ufwOff],
        ...(f.ingress.sites.length > 0 ? [[t.sites, <details><summary>{f.ingress.sites.length}</summary>{f.ingress.sites.map((s, i) => <div key={i}>{s.server_names.join(', ') || '—'} → {s.proxy.join(', ') || s.root || '—'}</div>)}</details>] as [string, ReactNode]] : []),
      ]} />
    </div>
  );
}

/** Мастер принятия. Отметка сразу правит черновик, поэтому отдельного состояния выбора нет; план и подтверждение на экране План. */
export function Adopt() {
  const d = useDraft();
  const [servers, setServers] = useState<{ name: string; status: keyof typeof text.servers.status }[] | null>(null);
  const [info, setInfo] = useState<Adoption | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [found, setFound] = useState<Found[] | null>(null);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<{ at: string; text: string } | null>(null);
  const [serversErr, setServersErr] = useState<string | null>(null);
  const [infoErr, setInfoErr] = useState<string | null>(null);
  const loadServers = () => { setServersErr(null); api<{ name: string; status: keyof typeof text.servers.status }[]>('/api/servers').then(setServers, (e: Error) => setServersErr(e.message)); };
  const loadInfo = () => { setInfoErr(null); api<Adoption>('/api/adoption').then(setInfo, (e: Error) => setInfoErr(e.message)); };
  useEffect(() => {
    loadServers();
    loadInfo();
  }, []);

  const top = d.topology;
  if (d.error) return <Page title={t.title}><LoadError onRetry={() => location.reload()}>{d.error}</LoadError></Page>;
  if (!top) return <Page title={t.title}><Loading /></Page>;
  const edit = (next: Topology) => { setChecks(null); d.setTopology(next); };
  const during = async (label: string, run: () => Promise<void>) => {
    setBusy(label);
    setErr(null);
    try {
      await run();
    } catch (e) {
      setErr({ at: label, text: (e as Error).message });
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
  const canPlan = !!checks && !checks.some((x) => x.status === 'fail');
  // докуда дошли: подсвечены пройденные шаги и текущий, главная кнопка у текущего
  const now = canPlan ? 6 : found ? (adopting.length ? 5 : 4) : picked.length ? 3 : 1;
  const title = (s: string) => <Title order={2}>{s}</Title>;

  return (
    <Page title={t.title} intro={t.intro}>
      <Process stage="draft" />
      <Timeline {...steps} active={now - 1}>
        <Timeline.Item bullet={1} title={title(t.s1)}>
          <p>{t.s1hint} <Link href="/servers">{t.toServers}</Link></p>
          {serversErr && <LoadError onRetry={loadServers}>{serversErr}</LoadError>}
          {!servers && !serversErr && <Loading />}
          {servers?.length === 0 && <Empty action={<LinkButton href="/servers">{t.toServers}</LinkButton>}>{t.noServers}</Empty>}
          <div className={`${c.pick} ${c.servers}`}>
            {servers?.map((s) => (
              <Checkbox key={s.name} label={s.name} description={s.status === 'online' ? undefined : text.servers.status[s.status] ?? s.status} disabled={s.status !== 'online'} checked={picked.includes(s.name)}
                onChange={(e) => setPicked(e.target.checked ? [...picked, s.name] : picked.filter((x) => x !== s.name))} />
            ))}
          </div>
        </Timeline.Item>

        <Timeline.Item bullet={2} title={title(t.s2)}>
          {infoErr && <LoadError onRetry={loadInfo}>{infoErr}</LoadError>}
          {!info && !infoErr && <Loading />}
          {info?.secrets.length === 0 && <p>{t.noSecrets}</p>}
          {!!info?.secrets.length && <div className={c.stack}>{info.secrets.map((s) => <SecretForm key={s.module} s={s} onSaved={loadInfo} />)}</div>}
        </Timeline.Item>

        <Timeline.Item bullet={3} title={title(t.s3)}>
          <p>{t.s3hint}{!picked.length && ` ${t.s3pick}`}</p>
          <div className={c.pick}><Button variant={now === 3 ? 'filled' : 'default'} disabled={!picked.length || !!busy} onClick={() => void discover()}>{t.discover}</Button></div>
          {busy === t.discovering && <Loading>{busy}</Loading>}
          {err?.at === t.discovering && <Notice kind="fail" title={t.notRead}>{err.text}</Notice>}
        </Timeline.Item>

        <Timeline.Item bullet={4} title={title(t.s4)}>
          {!found && <Hint>{t.s4wait}</Hint>}
          {found?.map((f) => {
            const draft = top.servers.find((s) => s.id === f.server);
            if (f.error !== undefined) return <Fieldset key={f.server} legend={f.server} className={c.fieldset}><Notice kind="unknown" title={t.notRead}>{f.error}</Notice></Fieldset>;
            return (
              <Fieldset key={f.server} legend={f.server} className={c.fieldset}>
                {!f.projects.length && !f.static_installs.length && <p>{t.nothingFound}</p>}
                <ul className={c.found}>
                  {f.projects.map((p) => {
                    const { entry } = p;
                    const name = p.project ?? p.containers.join(', ');
                    const notes = [...new Set([...p.reasons, ...p.roles.flatMap((r) => r.differences)])];
                    const taken = p.state === 'new' && entry ? roleTaken(draft, entry.project, Object.keys(entry.roles)) : undefined;
                    return (
                      <li key={p.project ?? p.containers[0]}>
                        <div>
                          <div><strong>{name}</strong> {p.run_directory && <code>{p.run_directory}</code>}</div>
                          <Status kind={p.state === 'new' ? foundKind[p.status] : 'ok'}>{p.state === 'new' ? t.status[p.status] : t.state[p.state]}</Status>
                          {p.roles.length > 0 && <div>{p.roles.map((r) => `${r.role}, ${t.version} ${r.version ?? t.unknownVersion}`).join('; ')}</div>}
                          {notes.length > 0 && <Hint>{notes.join('; ')}</Hint>}
                          {(p.refusal || taken) && <Notice kind="warn" title={t.refused}>{p.refusal ?? t.taken(taken!)}</Notice>}
                        </div>
                        {p.state === 'new' && entry && !taken && (
                          <Checkbox label={t.take} aria-label={`${t.take} ${name}`} checked={!!draft?.adopted?.some((a) => a.project === entry.project)}
                            onChange={(e) => (e.target.checked ? edit(adoptRoles(top, d.modules, f.server, { entry }, p.domains)) : drop(f.server, Object.keys(entry.roles)))} />
                        )}
                      </li>
                    );
                  })}
                  {f.static_installs.map((x) => {
                    const taken = x.state === 'new' ? roleTaken(draft, x.root, [x.role]) : undefined;
                    return (
                      <li key={x.root}>
                        <div>
                          <strong>{x.role}</strong>
                          {x.state === 'adopted' ? <Status kind="ok">{t.state.adopted}</Status> : <div>{t.staticFiles(x.root)}</div>}
                          {(x.refusal || taken) && <Notice kind="warn" title={t.refused}>{x.refusal ?? t.taken(taken!)}</Notice>}
                        </div>
                        {x.state === 'new' && !x.refusal && !taken && (
                          <Checkbox label={t.take} aria-label={`${t.take} ${x.role}`} checked={!!draft?.adopted_static?.some((a) => a.role === x.role && a.root === x.root)}
                            onChange={(e) => (e.target.checked ? edit(adoptRoles(top, d.modules, f.server, { static: { role: x.role, root: x.root } }, { [x.role]: x.domains })) : drop(f.server, [x.role]))} />
                        )}
                      </li>
                    );
                  })}
                </ul>
                <ServerFacts f={f} />
              </Fieldset>
            );
          })}
        </Timeline.Item>

        <Timeline.Item bullet={5} title={title(t.s5)}>
          <p>{adopting.length === 0 ? t.nothingPicked : <>{t.s5hint} <Link href="/cascades">{text.nav.cascades}</Link></>}</p>
          {adopting.length > 0 && (
            <div className={c.fields}>
              {adopting.map(({ s, i }) => (
                <div key={s.id}>
                  <TextInput label={t.addressOf(s.id)} value={s.address ?? ''} onChange={(e) => edit({ ...top, servers: top.servers.map((x, n) => (n === i ? { ...x, address: e.target.value } : x)) })} />
                  <FieldIssues issues={d.issues} path={`servers[${i}].address`} d={d} />
                </div>
              ))}
              {domainKeys(top, d.modules).map((k) => (
                <div key={k}>
                  <TextInput label={t.domainOf(k)} description={top.domains[k] ? undefined : t.noDomain} inputWrapperOrder={['label', 'input', 'description', 'error']} value={top.domains[k] ?? ''} onChange={(e) => edit(setDomain(top, k, e.target.value))} />
                  <FieldIssues issues={d.issues} path={`domains.${k}`} />
                </div>
              ))}
            </div>
          )}
          {d.issues.length > 0 && <IssueList issues={d.issues} stale={d.stale} />}
          <div className={c.pick}>
            <Button variant={now === 5 ? 'filled' : 'default'} leftSection={<Ic name="check" />} disabled={!!busy} onClick={() => void saveAndCheck()}>{t.save}</Button>
            {d.status && <span role={d.status === text.saved ? 'status' : 'alert'}><Status kind={d.status === text.saved ? 'ok' : 'fail'}>{d.status}</Status></span>}
          </div>
          {busy === t.checking && <Loading>{busy}</Loading>}
          {err?.at === t.checking && <Notice kind="fail">{err.text}</Notice>}
          {checks?.length === 0 && <p>{t.noChecks}</p>}
          {!!checks?.length && <ul className={c.checks}>{checks.map((x) => <li key={`${x.server}/${x.role}`} role={x.status === 'fail' ? 'alert' : undefined}><Status kind={checkKind[x.status]}>{t.check[x.status]}</Status><div><strong>{x.server} / {x.role}</strong>{x.message && `: ${x.message}`}</div></li>)}</ul>}
        </Timeline.Item>

        <Timeline.Item bullet={6} title={title(t.s6)}>
          <p>{t.s6hint}{!canPlan && ` ${t.s6wait}`}</p>
          <div className={c.pick}><Button variant={now === 6 ? 'filled' : 'default'} leftSection={<Ic name="plan" />} disabled={!canPlan} onClick={() => navigate('/plan')}>{t.toPlan}</Button></div>
        </Timeline.Item>
      </Timeline>
    </Page>
  );
}

/** Имя стека Komodo принятого проекта, как adoptedStackName на сервере. */
const stackOf = (server: string, project: string) => `${server}-adopted-${project}`;

/** Вопрос перед записью в черновик: у всех действий с установкой одно продолжение. */
const planQuestion = (q: { title: (p: string) => string; what: string }, project: string, undo: string): Question => ({ title: q.title(project), what: <>{q.what} {t.askPlan}</>, undo, ok: t.askOk });

/** Принятые установки на экране Серверы: уровень и снятие с управления. Каждое действие сохраняет черновик и открывает план. */
export function AdoptedList() {
  const [env, setEnv] = useState<string | null>(null);
  const [data, setData] = useState<{ topology: Topology; applied: Topology | null; modules: ModuleInfo[]; servers: Adoption['servers'] } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const load = () => {
    setLoadErr(null);
    Promise.all([api<{ topology: Topology }>('/api/draft'), api<ModuleInfo[]>('/api/modules'), api<Adoption>('/api/adoption')])
      .then(([x, modules, a]) => setData({ topology: x.topology, modules, applied: a.applied, servers: a.servers }), (e: Error) => setLoadErr(e.message));
  };
  useEffect(load, []);
  const change = async (next: Topology, question: Question) => {
    if (!(await ask(question))) return;
    setErr(null);
    setIssues([]);
    try {
      await saveDraft(next);
      navigate('/plan');
    } catch (e) {
      if (e instanceof ApiError && Array.isArray(e.body.issues)) { setErr(''); setIssues(e.body.issues as Issue[]); } else setErr((e as Error).message);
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
      <Section title={t.list} hint={t.listHint} actions={<LinkButton href="/adopt" leftSection={<Ic name="add" />}>{t.open}</LinkButton>}>
        {loadErr && <LoadError onRetry={load}>{loadErr}</LoadError>}
        {!data && !loadErr && <Loading />}
        {err !== null && <Notice kind="fail" title={t.rejected}>{err}</Notice>}
        {issues.length > 0 && <IssueList issues={issues} />}
        {data && rows.length === 0 && <Empty>{t.none}</Empty>}
        {data && rows.map(({ server, a, applied, draft, seen, found }) => {
          const refusal = manageRefusal(a, found);
          const { topology, modules } = data;
          const pending = !applied ? t.pendingNew : !draft ? t.pendingRelease : draft.level !== a.level ? t.pendingLevel(t.level[draft.level]) : null;
          const stack = stackOf(server, a.project);
          return (
            <Fieldset key={`${server}/${a.project}`} legend={`${server} / ${a.project}`} className={c.fieldset}>
              <Facts items={[
                [t.cols.roles, Object.keys(a.roles).join(', ')],
                [t.cols.level, <div className={c.level}>{applied ? t.level[a.level] : t.notLive}{pending && <><Status kind="draft">{t.inDraft}</Status><Hint>{pending}</Hint></>}</div>],
                [t.cols.notes, found ? <>{found.notes.length ? <ul className={c.bullets}>{found.notes.map((n) => <li key={n}>{n}</li>)}</ul> : '—'}<Hint>{t.asOf(seen!.at)}</Hint></> : <Status kind="unknown">{t.notChecked}</Status>],
              ]} />
              <Row>
                {!draft ? <Button leftSection={<Ic name="undo" />} onClick={() => void change(restoreAdopted(topology, data.applied!, modules, server, a), planQuestion(t.askKeep, a.project, t.askKeep.undo))}>{t.undo}</Button> : <>
                  {applied && a.level === 'manage' && <Button leftSection={<Ic name="settings" />} aria-expanded={env === stack} onClick={() => setEnv(env === stack ? null : stack)}>{text.env.open}</Button>}
                  {draft.level === 'observe'
                    ? <Button disabled={!!refusal} onClick={() => void change(setLevel(topology, server, a.project, 'manage'), planQuestion(t.askManage, a.project, t.askManage.undo))}>{t.manage}</Button>
                    : <Button onClick={() => void change(setLevel(topology, server, a.project, 'observe'), planQuestion(t.askObserve, a.project, t.askObserve.undo))}>{t.observe}</Button>}
                  <Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} onClick={() => void change(Object.keys(a.roles).reduce((x, r) => removeRole(x, modules, server, r), topology), planQuestion(t.askRelease, a.project, applied ? t.askRelease.undo : t.askRelease.undoNew))}>{t.release}</Button>
                  {draft.level === 'observe' && refusal && <Hint>{refusal}</Hint>}
                </>}
              </Row>
              {env === stack && <AdoptedEnv key={env} stack={env} onClose={() => setEnv(null)} />}
            </Fieldset>
          );
        })}
      </Section>
      {data && live.length > 0 && <Drift draft={data.topology} change={change} />}
    </>
  );
}
