import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, saveDraft, useAction } from './api.ts';
import { CandidateView } from './Candidate.tsx';
import { IssueList } from './Issues.tsx';
import { candidateLock, certFileBlocked, choiceTargets, dropLostEdits, importBody, markMultiline, optionItems, roleValues, settingsNothing, shortDigest, when, withHint, type Choices, type ImportCandidate, type ImportSource, type ImportView, type Issue, type ModuleInfo, type SettingsDiff, type Topology } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { text } from './text.ts';

const t = text.import;
const code = (e: Error) => (e instanceof ApiError ? e.body.error : undefined);
const explain = (e: Error) => withHint(e.message, code(e));
/** Предел сервера на файл YAML; JSON экспорта содержит четыре файла. */
const MAX_FILE = 512 * 1024;

type Values = Record<string, string | number | boolean>;
let startSource: ImportSource = 'files';
/** Открывает экран импорта с уже выбранным источником Git. */
export function openGitImport() {
  startSource = 'git';
  navigate('/import');
}

/** Экран импорта конфигурации (CR-44): /import. Незавершённый импорт хранит сервер, поэтому переживает перезагрузку. */
export function Import() {
  const [view, setView] = useState<ImportView | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const { busy, message, run } = useAction();
  const [gone, setGone] = useState<string | null>(null);
  const [gitFailed, setGitFailed] = useState(false);
  const load = useCallback(async () => setView(await api<ImportView>('/api/import')), []);
  useEffect(() => void run(load), [run, load]);
  /** Импорт кончился под разделом: объяснение показывает экран, раздел исчезнет вместе с ним. */
  const onGone = useCallback(async (why: string) => {
    setGone(why);
    await load();
  }, [load]);

  /** После отказа состояние перечитывается: импорт мог начаться или кончиться в другой вкладке. */
  const fail = async (e: Error) => {
    setGitFailed(code(e) === 'git_failed');
    if (e instanceof ApiError && Array.isArray(e.body.issues)) setIssues(e.body.issues as Issue[]);
    if (code(e) === 'import_active' || code(e) === 'no_import') await load().catch(() => undefined);
    return explain(e);
  };
  const act = (fn: () => Promise<string | void>) => {
    setIssues([]);
    setGone(null);
    setGitFailed(false);
    void run(fn, fail);
  };
  const finish = (cancel: boolean) => window.confirm(cancel ? t.cancelConfirm : t.doneConfirm) && act(async () => {
    setView(await api<ImportView>(cancel ? '/api/import' : '/api/import/done', cancel ? 'DELETE' : 'POST'));
    return cancel ? t.cancelled : t.finished;
  });

  return (
    <>
      <h2>{t.title}</h2>
      <p>{t.intro} <Link href="/backups">{t.toBackups}</Link></p>
      {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
      {gitFailed && <p><Link href="/settings">{text.overviewWarn.toSettings}</Link></p>}
      {gone && <p role="alert">{gone}</p>}
      {issues.length > 0 && <IssueList issues={issues} />}
      {!view && !message && <p role="status">{text.loading}</p>}
      {view && !view.active && <Start busy={busy} act={act} onStarted={setView} />}
      {view?.active && (
        <>
          <p>{t.active(t.sources[view.source], when(view.started_at))}</p>
          <p>
            <button disabled={busy} onClick={() => finish(false)}>{t.done}</button>{' '}
            <button disabled={busy} onClick={() => finish(true)}>{t.cancel}</button>
          </p>
          {view.has_settings ? <Settings key={`s${view.started_at}`} onGone={onGone} /> : <p>{t.noSettings}</p>}
          <Candidate key={`c${view.started_at}`} saved={view.choices} onGone={onGone} />
        </>
      )}
    </>
  );
}

function Start({ busy, act, onStarted }: { busy: boolean; act: (fn: () => Promise<string | void>) => void; onStarted: (v: ImportView) => void }) {
  const [source, setSource] = useState<ImportSource>(startSource);
  useEffect(() => { startSource = 'files'; }, []);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    act(async () => {
      const read = async (name: string, max = MAX_FILE) => {
        const file = form.get(name);
        if (!(file instanceof File) || !file.name) return undefined;
        if (file.size > max) throw new Error(t.tooLarge);
        return file.text();
      };
      const body = importBody(source, { topology: await read('topology'), settings: await read('settings'), exported: await read('exported', 8 * MAX_FILE) });
      if (typeof body === 'string') throw new Error(body);
      onStarted(await api<ImportView>('/api/import', 'POST', body));
    });
  };
  const sources: [ImportSource, string][] = [['files', t.sourceFiles], ['export', t.sourceExport], ['git', t.sourceGit]];
  return (
    <form onSubmit={submit}>
      <fieldset>
        <legend>{t.source}</legend>
        {sources.map(([value, label]) => (
          <p key={value}><label><input type="radio" name="source" checked={source === value} onChange={() => setSource(value)} /> {label}</label></p>
        ))}
        {source === 'files' && (
          <>
            <p><label>{t.topologyFile} <input type="file" name="topology" accept=".yaml,.yml" /></label></p>
            <p><label>{t.settingsFile} <input type="file" name="settings" accept=".yaml,.yml" /></label></p>
          </>
        )}
        {source === 'export' && <p><label>{t.exportFile} <input type="file" name="exported" accept=".json" /></label></p>}
      </fieldset>
      <p><button type="submit" disabled={busy}>{busy ? t.starting : t.start}</button></p>
    </form>
  );
}

interface Users { service_user?: unknown; message?: string; failed?: string }
/** n: номер расчёта, списки роли перечитываются с каждым. */
interface Computed { candidate: ImportCandidate; modules: ModuleInfo[]; users: Users; n: number }

/** Что получится из импорта: тот же CandidateView, что у отката, плюс отложенное и выбор. */
function Candidate({ saved, onGone }: { saved: Choices; onGone: (why: string) => Promise<void> }) {
  const [data, setData] = useState<Computed | null>(null);
  const [choices, setChoices] = useState(saved);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  // после выбора «current» развилки в ответе уже нет, поэтому запрет запоминается
  const [blocked, setBlocked] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, message, run } = useAction();

  const load = useCallback((pick: Choices = {}, draftReplaced = false) => run(async () => {
    setStale(true);
    const [c, modules] = await Promise.all([api<ImportCandidate>('/api/import/candidate', 'POST', pick), api<ModuleInfo[]>('/api/modules')]);
    // списка пользователей может не быть (панель не работает): тогда причину объясняет сам отложенный пункт
    // выбор берётся с сервера: он хранит его вместе с импортом
    const view = await api<ImportView>('/api/import');
    const now = view.active ? view.choices : {};
    const linked = c.deferred.some((d) => d.link) || Object.keys(now.service_users ?? {}).length > 0;
    const users: Users = linked ? await api<Users>('/api/links/service-user-options').catch((e: Error) => ({ failed: e.message })) : {};
    const warnings = draftReplaced ? dropLostEdits(c.warnings) : c.warnings;
    if (certFileBlocked(c)) setBlocked(true);
    setData((old) => ({ candidate: { ...c, warnings, secrets: markMultiline(c.secrets, modules) }, modules, users, n: (old?.n ?? 0) + 1 }));
    setChoices(now);
    setStale(false);
  }, async (e) => {
    // прежний кандидат остаётся на экране вместе с введёнными секретами, но в черновик не уходит
    if (code(e) === 'no_import') await onGone(explain(e)).catch(() => undefined);
    return explain(e);
  }), [run, onGone]);
  useEffect(() => void load(), [load]);

  const save = async (topology: Topology) => {
    setNotice(null);
    setSaving(true);
    try {
      await saveDraft(topology);
      // пока шёл ответ, пользователь мог уйти: его не уводим
      if (location.pathname === '/import') navigate('/plan', true);
    } catch (e) {
      if (!(e instanceof ApiError && e.body.topology)) throw e;
      setNotice(text.rollback.partial);
      await load({}, true);
    } finally {
      setSaving(false);
    }
  };

  const c = data?.candidate;
  const targets = data && c ? choiceTargets(c.deferred, choices, data.modules) : null;
  const users = optionItems(data?.users.service_user);
  const lock = candidateLock({ calculating: busy, stale, saving });
  const cert = c?.choose.cert_mode;
  return (
    <>
      <p><button disabled={lock.choose} onClick={() => void load()}>{t.resume}</button> {busy && <span role="status">{t.computing}</span>}</p>
      {message && <p role="alert">{message.text}</p>}
      {notice && <p role="alert">{notice}</p>}
      {c && (
        <>
          {(cert || choices.cert_mode) && (
            <p>
              <label>{t.certMode}{' '}
                <select disabled={lock.choose} value={choices.cert_mode ?? ''} onChange={(e) => void load({ cert_mode: e.target.value as 'file' | 'current' })}>
                  {!choices.cert_mode && <option value="">{t.choose}</option>}
                  <option value="file" disabled={blocked}>{cert ? t.certFile(cert.file) : t.certChosen.file}</option>
                  <option value="current">{cert ? t.certCurrent(cert.current) : t.certChosen.current}</option>
                </select>
              </label>
              {blocked && <><br /><small>{t.certFileBlocked}</small></>}
            </p>
          )}
          {c.deferred.length > 0 && (
            <>
              <h3>{t.deferred}</h3>
              <ul>{c.deferred.map((d, i) => <li key={i}>{d.link ? t.link(d.link) : t.role(d.role!, d.server!)}: {d.reason}{d.kept && ` (${t.kept})`}</li>)}</ul>
              {/* остальное отложенное следует из выбора ниже или из принятия установок */}
              {c.deferred.some((d) => d.reason.includes('ещё не применена')) && <p>{t.deferredHint}</p>}
            </>
          )}
          {targets?.roles.map((r) => <RoleChoice key={`${r.server}/${r.role}`} {...r} run={data.n} busy={lock.choose} onPick={(values) => void load({ roles: { [`${r.server}/${r.role}`]: values } })} />)}
          {!!targets?.links.length && (
            <>
              {data.users.failed && <p role="alert">{t.listFailed}: {data.users.failed}</p>}
              {data.users.message && <p role="alert">{data.users.message}</p>}
              {!data.users.failed && !users.length && <p>{t.listEmpty(t.userList)}</p>}
              {users.length > 0 && targets.links.map((l) => <UserChoice key={l.link} {...l} users={users} busy={lock.choose} onPick={(user) => void load({ service_users: { [l.link]: user } })} />)}
            </>
          )}
          {c.adopted.length > 0 && (
            <>
              <h3>{t.adopted}</h3>
              <ul>{c.adopted.map((a, i) => <li key={i}>{t.adoptedItem(a.server, a.roles.join(', '), a.project)}</li>)}</ul>
              <p><Link href="/adopt">{t.toAdopt}</Link></p>
            </>
          )}
          <p>{t.orbitSecrets}</p>
          <p><strong>{t.replacesDraft}</strong></p>
          <CandidateView data={c} onSave={save} disabled={lock.place} />
        </>
      )}
    </>
  );
}

function UserChoice({ link, saved, users, busy, onPick }: { link: string; saved?: string; users: ReturnType<typeof optionItems>; busy: boolean; onPick: (user: string) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const value = picked ?? saved ?? '';
  return (
    <p>
      <label>{t.serviceUser(link)}{' '}
        <select disabled={busy} value={value} onChange={(e) => setPicked(e.target.value)}>
          <option value="" disabled>{t.choose}</option>
          {users.map((u) => <option key={String(u.value)} value={String(u.value)}>{u.title}</option>)}
        </select>
      </label>{' '}
      <button disabled={busy || !value || value === saved} onClick={() => onPick(value)}>{t.pickButton}</button>
    </p>
  );
}

/** Обязательные значения роли из списков работающей панели; сделанный выбор можно сменить. */
function RoleChoice({ server, role, module, fields, saved, run, busy, onPick }: { server: string; role: string; module: string; fields: string[]; saved?: Values; run: number; busy: boolean; onPick: (v: Values) => void }) {
  const [list, setList] = useState<{ options: Record<string, unknown>; message?: string; failed?: string } | null>(null);
  const [picked, setPicked] = useState<Values>({});
  useEffect(() => {
    api<{ options: Record<string, unknown>; message?: string }>(`/api/modules/${encodeURIComponent(module)}/options?role=${encodeURIComponent(role)}&server=${encodeURIComponent(server)}`).then(setList, (e: Error) => setList({ options: {}, failed: e.message }));
  }, [module, role, server, run]);
  if (!list) return <p role="status">{text.loading}</p>;
  const next = roleValues(fields, saved, picked);
  return (
    <>
      {list.failed && <p role="alert">{t.listFailed} ({t.role(role, server)}): {list.failed}</p>}
      {list.message && <p role="alert">{list.message}</p>}
      {fields.map((field) => {
        const items = optionItems(list.options[field]);
        if (!items.length) return list.failed ? null : <p key={field}>{t.listEmpty(t.field(field, role, server))}</p>;
        return (
          <p key={field}>
            <label>{t.field(field, role, server)}{' '}
              <select disabled={busy} value={items.findIndex((x) => x.value === (picked[field] ?? saved?.[field]))} onChange={(e) => setPicked({ ...picked, [field]: items[Number(e.target.value)].value })}>
                <option value={-1} disabled>{t.choose}</option>
                {items.map((x, i) => <option key={i} value={i}>{x.title}</option>)}
              </select>
            </label>
          </p>
        );
      })}
      <p><button disabled={busy || !next} onClick={() => next && onPick(next)}>{t.pickButton}: {t.role(role, server)}</button></p>
    </>
  );
}

const shown = (v: unknown) => (typeof v === 'boolean' ? (v ? t.yes : t.no) : v === null || v === undefined || v === '' ? t.empty : String(v));
const settingName = (key: string) => (t.keys as Record<string, string>)[key] ?? key;
const version = (v: SettingsDiff['versions'][number]['from']) => (v ? `${v.tag} (${shortDigest(v.digest)})` : t.empty);

/** Настройки из settings.yaml: различия и отдельное подтверждение с hash. */
function Settings({ onGone }: { onGone: (why: string) => Promise<void> }) {
  const [diff, setDiff] = useState<SettingsDiff | null>(null);
  const [risk, setRisk] = useState(false);
  const { busy, message, run } = useAction();
  const load = useCallback(async () => {
    setRisk(false);
    setDiff(await api<SettingsDiff>('/api/import/settings'));
  }, []);
  const fail = useCallback(async (e: Error) => {
    // «показаны заново» только если перечитать удалось
    if (code(e) === 'plan_stale') return load().then(() => explain(e), (again: Error) => `${e.message} ${again.message}`);
    if (code(e) === 'no_import') await onGone(explain(e)).catch(() => undefined);
    return explain(e);
  }, [load, onGone]);
  useEffect(() => void run(load, fail), [run, load, fail]);

  const unverified = diff?.versions.some((v) => v.apply && !v.verified) ?? false;
  const nothing = diff && settingsNothing(diff);
  const apply = () => void run(async () => {
    setDiff(await api<SettingsDiff>('/api/import/settings', 'POST', { hash: diff!.hash, confirm: true, ...(unverified ? { confirm_unverified: risk } : {}) }));
    setRisk(false);
    return t.applied;
  }, fail);

  return (
    <>
      <h3>{t.settings}</h3>
      <p>{t.settingsHint}</p>
      {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
      {!diff && !message && <p role="status">{text.loading}</p>}
      {diff && (
        <>
          {diff.changes.length > 0 && (
            <table>
              <thead><tr><th>{t.setting}</th><th>{t.from}</th><th>{t.to}</th></tr></thead>
              <tbody>{diff.changes.map((c) => <tr key={c.key}><td>{settingName(c.key)}</td><td>{shown(c.from)}</td><td>{shown(c.to)}</td></tr>)}</tbody>
            </table>
          )}
          {diff.versions.length > 0 && (
            <>
              <h4>{t.versions}</h4>
              <table>
                <thead><tr><th>{t.image}</th><th>{t.from}</th><th>{t.to}</th><th>{t.verdict}</th></tr></thead>
                <tbody>
                  {diff.versions.map((v) => (
                    <tr key={`${v.module}/${v.image}`}>
                      <td>{v.module}: {v.image}</td><td>{version(v.from)}</td><td>{version(v.to)}</td>
                      <td>{v.apply ? `${t.willApply}${v.verified ? '' : `, ${t.unverified}`}` : v.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p><Link href="/updates">{text.nav.updates}</Link></p>
            </>
          )}
          {diff.windows.length > 0 && (
            <>
              <h4>{t.windows}</h4>
              <ul>{diff.windows.map((w, i) => <li key={i}>{w.title}: {when(w.starts_at)}, {w.duration_minutes} мин, {text.incidents.repeat[w.repeat]}, {w.scope.join(', ') || text.incidents.wAll}</li>)}</ul>
            </>
          )}
          {diff.windows_skipped.length > 0 && (
            <>
              <h4>{t.skipped}</h4>
              <ul>{diff.windows_skipped.map((w, i) => <li key={i}>{w.title}: {w.reason}</li>)}</ul>
            </>
          )}
          <p><small>{t.shown}. {t.adminAllow}: {diff.shown.admin_allow.join(', ') || t.empty}. {t.agePublic}: {diff.shown.age_public ?? t.empty}.</small></p>
          {nothing && <p>{nothing}</p>}
          {diff.changes.some((c) => c.key.startsWith('telegram.')) && <p role="alert">{t.chatWarning}</p>}
          {unverified && <p><label><input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> {t.confirmUnverified}</label></p>}
          {!nothing && <p><button disabled={busy || (unverified && !risk)} onClick={apply}>{t.applySettings}</button></p>}
        </>
      )}
    </>
  );
}
