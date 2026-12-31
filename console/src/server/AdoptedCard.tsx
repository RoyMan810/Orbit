// Принятые установки одного сервера: поиск и принятие, уровень, снятие с управления, расхождения.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Checkbox, Fieldset, PasswordInput } from '@mantine/core';
import { AdoptedEnv } from '../AdoptedEnv.tsx';
import { api } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { Drift } from '../Drift.tsx';
import { adoptRoles, manageRefusal, ownerOf, roleTaken, roleTitles, setLevel, type AdoptedEntry, type DiscoveredProject, type FirewallState, type Topology } from '../lib.ts';
import { Link } from '../nav.tsx';
import { readoptDiffers, removeService, restoreAdopted } from '../services.ts';
import { text } from '../text.ts';
import { ask, type Question } from '../ui/dialog.tsx';
import { LongTask } from '../ui/LongTask.tsx';
import { ErrorText, Facts, Hint, Ic, Loading, LoadError, Notice, Row, Status, type StatusKind } from '../ui/ui.tsx';
import { Panel } from './Panel.tsx';
import { RemovalDetails } from './ServiceCard.tsx';
import c from '../Adopt.module.css';
import side from './server.module.css';

const t = text.adopt;

interface Secret { module: string; title: string; description: string; set: boolean }
interface Adoption { applied: Topology | null; secrets: Secret[]; servers: Record<string, { at: string; projects: DiscoveredProject[] }> }
interface Candidate {
  project: string | null; run_directory: string | null; status: DiscoveredProject['status']; reasons: string[]; containers: string[];
  roles: { role: string; version: string | null; differences: string[] }[];
  state: 'new' | 'adopted' | 'orbit'; entry: AdoptedEntry | null; refusal: string | null; domains: Record<string, string[]>;
}
interface StaticInstall { role: string; root: string; domains: string[]; state: 'new' | 'adopted'; refusal: string | null }
export interface Found {
  server: string; error?: string; projects: Candidate[]; static_installs: StaticInstall[];
  published: { container: string; port: number; proto: string }[];
  ingress: { listeners: { port: number; process: string; container: string | null }[]; sites: { file: string; server_names: string[]; proxy: string[]; root: string | null }[] };
  firewall: { state: FirewallState | null; error: string | null };
}
/** Читает сервер: что на нём уже стоит. */
export async function discoverServer(id: string): Promise<Found> {
  const [found] = (await api<{ servers: Found[] }>('/api/adoption/discover', 'POST', { servers: [id] })).servers;
  if (found.error !== undefined) throw new Error(found.error);
  return found;
}
interface Check { server: string; role: string; status: 'ok' | 'degraded' | 'fail'; message: string }

const foundKind: Record<DiscoveredProject['status'], StatusKind> = { recognized: 'ok', partial: 'warn', unrecognized: 'unknown' };
const checkKind: Record<Check['status'], StatusKind> = { ok: 'ok', degraded: 'warn', fail: 'fail' };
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
        [t.ufw, error || !state ? <span role="alert"><Status kind="unknown">{t.ufwUnknown}</Status>{error && <div><ErrorText>{error}</ErrorText></div>}</span>
          : state.enabled ? <details><summary>{t.ufwOn(state.rules.length)}</summary>{state.rules.map((r, i) => <div key={i}><code>{r.raw}</code></div>)}</details> : t.ufwOff],
        ...(f.ingress.sites.length > 0 ? [[t.sites, <details><summary>{f.ingress.sites.length}</summary>{f.ingress.sites.map((s, i) => <div key={i}>{s.server_names.join(', ') || '—'} → {s.proxy.join(', ') || s.root || '—'}</div>)}</details>] as [string, ReactNode]] : []),
      ]} />
    </div>
  );
}

/** Принятие на этом сервере: сразу читает его и показывает найденное. Отметка правит черновик; адрес и домены правят на самой странице, план открывает полоса изменений. */
export function AdoptPanel({ id, found, withServer, onRead, onClose }: { id: string; /** Только что прочитано мастером: второй раз не читается */ found?: Found; withServer: (t: Topology) => Topology; onRead: () => void; onClose: () => void }) {
  const d = useSharedDraft();
  const [info, setInfo] = useState<Adoption | null>(null);
  const [infoErr, setInfoErr] = useState<string | null>(null);
  const [f, setFound] = useState<Found | null>(found ?? null);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [task, setTask] = useState<{ title: string; at: number } | null>(null);
  const [err, setErr] = useState<{ title: string; text: string } | null>(null);
  const loadInfo = useCallback(() => { setInfoErr(null); api<Adoption>('/api/adoption').then(setInfo, (e: Error) => setInfoErr(e.message)); }, []);
  const during = useCallback(async (title: string, failed: string, run: () => Promise<void>) => {
    setTask({ title, at: Date.now() });
    setErr(null);
    try {
      await run();
    } catch (e) {
      setErr({ title: failed, text: (e as Error).message });
    }
    setTask(null);
  }, []);
  const discover = useCallback(() => during(t.discovering(id), t.notRead, async () => {
    setFound(await discoverServer(id));
    read.current();
  }), [during, id]);
  const read = useRef(onRead);
  const ready = useRef(!!found);
  useEffect(() => { loadInfo(); if (!ready.current) void discover(); }, [loadInfo, discover]);

  const top = d.topology!;
  const draft = top.servers.find((s) => s.id === id);
  const title = roleTitles(d.modules);
  const edit = (next: Topology) => { setChecks(null); d.setTopology(next); };
  // пока вопрос открыт, черновик может измениться: например, подставится прочитанный адрес
  const now = useRef(top);
  useEffect(() => { now.current = top; });
  const drop = async (name: string, what: Parameters<typeof adoptRoles>[3], domains: Record<string, string[]>) => {
    const roles = 'entry' in what ? Object.keys(what.entry.roles) : [what.static.role];
    const without = (x: Topology) => roles.reduce((acc, r) => removeService(acc, d.modules, id, r), x);
    const next = without(top);
    const q = t.askRelease;
    // отметка вернёт всё как было: спрашивать не о чем
    if (readoptDiffers(top, adoptRoles(next, d.modules, id, what, domains), id)
      && !(await ask({ title: q.title(name), what: <><RemovalDetails modules={d.modules} before={top} after={next} id={id} roles={roles} /><p>{q.what}</p></>, undo: q.undoNew, ok: q.drop }))) return;
    edit(without(now.current));
  };
  const saveAndCheck = () => during(t.checking, t.checkFailed, async () => {
    // проверка доступа идёт по сохранённому черновику; чужую правку и сбой записи показывает полоса
    const saved = await d.save();
    if (saved === 'rejected') throw new Error(text.saveRejected);
    if (saved === 'saved') setChecks((await api<{ checks: Check[] }>('/api/adoption/check', 'POST')).checks.filter((x) => x.server === id));
  });
  const adopting = !!(draft?.adopted?.length || draft?.adopted_static?.length);
  // токен нужен только модулям того, что здесь нашли или уже приняли
  const wanted = new Set([...(f?.projects ?? []).filter((p) => p.entry).flatMap((p) => p.roles.map((r) => r.role)), ...(draft?.adopted ?? []).flatMap((a) => Object.keys(a.roles))].map((r) => ownerOf(d.modules, r)?.id));
  const secrets = info?.secrets.filter((s) => wanted.has(s.module)) ?? [];
  return (
    <Panel title={t.title} actions={<div className={side.right}><Row><Button leftSection={<Ic name="refresh" />} disabled={task !== null} onClick={() => void discover()}>{t.discover}</Button><Button onClick={onClose}>{t.close}</Button></Row></div>}>
      <Hint>{t.intro}</Hint>
      {task && <LongTask key={task.at} title={task.title} startedAt={task.at} stays="screen" />}
      {err && <Notice kind="fail" title={err.title}><ErrorText>{err.text}</ErrorText></Notice>}
      {f && <>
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
                  {p.roles.length > 0 && <div>{p.roles.map((r) => `${title(r.role)}, ${t.version} ${r.version ?? t.unknownVersion}`).join('; ')}</div>}
                  {notes.length > 0 && <Hint>{notes.join('; ')}</Hint>}
                  {(p.refusal || taken) && <Notice kind="warn" title={t.refused}>{p.refusal ?? t.taken(title(taken!))}</Notice>}
                </div>
                {p.state === 'new' && entry && !taken && (
                  <Checkbox label={t.take} aria-label={`${t.take} ${name}`} checked={!!draft?.adopted?.some((a) => a.project === entry.project)}
                    onChange={(e) => (e.target.checked ? edit(adoptRoles(withServer(top), d.modules, id, { entry }, p.domains)) : void drop(name, { entry }, p.domains))} />
                )}
              </li>
            );
          })}
          {f.static_installs.map((x) => {
            const taken = x.state === 'new' ? roleTaken(draft, x.root, [x.role]) : undefined;
            return (
              <li key={x.root}>
                <div>
                  <strong>{title(x.role)}</strong>
                  {x.state === 'adopted' ? <Status kind="ok">{t.state.adopted}</Status> : <div>{t.staticFiles(x.root)}</div>}
                  {(x.refusal || taken) && <Notice kind="warn" title={t.refused}>{x.refusal ?? t.taken(title(taken!))}</Notice>}
                </div>
                {x.state === 'new' && !x.refusal && !taken && (
                  <Checkbox label={t.take} aria-label={`${t.take} ${title(x.role)}`} checked={!!draft?.adopted_static?.some((a) => a.role === x.role && a.root === x.root)}
                    onChange={(e) => (e.target.checked ? edit(adoptRoles(withServer(top), d.modules, id, { static: { role: x.role, root: x.root } }, { [x.role]: x.domains })) : void drop(title(x.role), { static: { role: x.role, root: x.root } }, { [x.role]: x.domains }))} />
                )}
              </li>
            );
          })}
        </ul>
        <ServerFacts f={f} />
      </>}
      {infoErr && <LoadError onRetry={loadInfo}>{infoErr}</LoadError>}
      {secrets.length > 0 && <div className={c.stack}>{secrets.map((s) => <SecretForm key={s.module} s={s} onSaved={() => { setChecks(null); loadInfo(); }} />)}</div>}
      {adopting && <>
        <Hint>{t.before}</Hint>
        <Hint>{t.beforeLinks} <Link href="/cascades">{text.nav.cascades}</Link></Hint>
        <Row><Button leftSection={<Ic name="check" />} disabled={task !== null} onClick={() => void saveAndCheck()}>{t.save}</Button></Row>
      </>}
      {checks?.length === 0 && <p>{t.noChecks}</p>}
      {!!checks?.length && <ul className={c.checks}>{checks.map((x) => <li key={x.role}><Status kind={checkKind[x.status]}>{t.check[x.status]}</Status><div><strong>{title(x.role)}</strong>{x.message && `: ${x.message}`}</div></li>)}</ul>}
      {checks?.some((x) => x.status === 'fail') && <Notice kind="fail" title={t.noAccess}>{t.fixFirst}</Notice>}
    </Panel>
  );
}

/** Имя стека Komodo принятого проекта, как adoptedStackName на сервере. */
const stackOf = (server: string, project: string) => `${server}-adopted-${project}`;

/** Вопрос перед записью в черновик: у всех действий с установкой одно продолжение. */
const planQuestion = (q: { title: (p: string) => string; what: string }, project: string, undo: string, details?: ReactNode): Question => ({ title: q.title(project), what: <>{details}<p>{q.what} {t.askPlan}</p></>, undo, ok: t.askOk });

/** Принятые установки сервера. Каждое действие правит черновик и открывает план. */
export function AdoptedCard({ id: server, reads }: { id: string; /** Сколько раз сервер прочитали на этой странице: прочитанное записано и меняет строки */ reads: number }) {
  const [env, setEnv] = useState<string | null>(null);
  const d = useSharedDraft();
  const [info, setInfo] = useState<Adoption | null>(null);
  const [infoErr, setInfoErr] = useState<string | null>(null);
  const load = useCallback(() => {
    setInfoErr(null);
    api<Adoption>('/api/adoption').then(setInfo, (e: Error) => setInfoErr(e.message));
  }, []);
  useEffect(load, [load, d.applied, reads]);
  const topology = d.topology!;
  const { modules } = d;
  const title = roleTitles(modules);
  const change = async (next: Topology, question: Question) => {
    if (!(await ask(question))) return;
    d.setTopology(next);
    d.openPlan();
  };
  const release = (a: AdoptedEntry, applied: boolean) => {
    const roles = Object.keys(a.roles);
    const next = roles.reduce((x, r) => removeService(x, modules, server, r), topology);
    return change(next, planQuestion(t.askRelease, a.project, applied ? t.askRelease.undo : t.askRelease.undoNew, <RemovalDetails modules={modules} before={topology} after={next} id={server} roles={roles} />));
  };
  const keep = (a: AdoptedEntry) => {
    const next = restoreAdopted(topology, d.applied!, modules, server, a);
    const web = (x: Topology) => x.servers.find((s) => s.id === server)?.ingress;
    return change(next, planQuestion(t.askKeep, a.project, t.askKeep.undo, web(topology) && web(topology) !== web(next) && <p>{t.askKeep.web(modules.find((m) => m.id === `ingress-${web(next)}`)?.title)}</p>));
  };
  // действует то, что применено; черновик показывается рядом как ожидающее изменение
  const list = (x: Topology | null) => x?.servers.find((s) => s.id === server)?.adopted ?? [];
  const live = list(d.applied);
  const drafts = list(topology);
  const seen = info?.servers[server];
  const rows = [...live, ...drafts.filter((x) => !live.some((y) => y.project === x.project))].map((a) => ({ a, applied: live.includes(a), draft: drafts.find((x) => x.project === a.project), found: seen?.projects.find((p) => p.name === a.project) }));
  if (!rows.length) return null;
  return (
    <Panel id="adopted" title={t.list}>
      {infoErr && <LoadError onRetry={load}>{infoErr}</LoadError>}
      {!info && !infoErr && <Loading />}
      {rows.map(({ a, applied, draft, found }) => {
        const refusal = manageRefusal(a, found);
        const pending = !applied ? t.pendingNew : !draft ? t.pendingRelease : draft.level !== a.level ? t.pendingLevel(t.level[draft.level]) : null;
        const stack = stackOf(server, a.project);
        return (
          <Fieldset key={a.project} legend={a.project} className={c.fieldset}>
            <Facts items={[
              [t.cols.roles, Object.keys(a.roles).map((r) => title(r)).join(', ')],
              [t.cols.level, <div className={c.level}>{t.level[a.level]}{pending && <><Status kind="draft">{t.inDraft}</Status><Hint>{pending}</Hint></>}</div>],
              [t.cols.notes, found ? <>{found.notes.length ? <ul className={c.bullets}>{found.notes.map((n) => <li key={n}>{n}</li>)}</ul> : '—'}<Hint>{t.asOf(seen!.at)}</Hint></> : <Status kind="unknown">{t.notChecked}</Status>],
            ]} />
            <Row>
              {!draft ? <Button leftSection={<Ic name="undo" />} onClick={() => void keep(a)}>{t.undo}</Button> : <>
                {applied && a.level === 'manage' && <Button leftSection={<Ic name="settings" />} aria-expanded={env === stack} onClick={() => setEnv(env === stack ? null : stack)}>{text.env.open}</Button>}
                {draft.level === 'observe'
                  ? <Button disabled={!!refusal} onClick={() => void change(setLevel(topology, server, a.project, 'manage'), planQuestion(t.askManage, a.project, t.askManage.undo))}>{t.manage}</Button>
                  : <Button onClick={() => void change(setLevel(topology, server, a.project, 'observe'), planQuestion(t.askObserve, a.project, t.askObserve.undo))}>{t.observe}</Button>}
                <Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} onClick={() => void release(a, applied)}>{t.release}</Button>
                {draft.level === 'observe' && refusal && <Hint>{refusal}</Hint>}
              </>}
            </Row>
            {env === stack && <AdoptedEnv key={env} stack={env} onClose={() => setEnv(null)} />}
          </Fieldset>
        );
      })}
      {live.length > 0 && <Drift server={server} draft={topology} change={change} />}
    </Panel>
  );
}
