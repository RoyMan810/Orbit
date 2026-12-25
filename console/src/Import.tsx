import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, saveDraft, useAction } from './api.ts';
import { CandidateView } from './Candidate.tsx';
import { IssueList } from './Issues.tsx';
import { certFileBlocked, importBody, markMultiline, optionItems, roleChoices, shortDigest, withHint, type Choices, type ImportCandidate, type ImportSource, type ImportView, type Issue, type ModuleInfo, type SettingsDiff, type Topology } from './lib.ts';
import { Link, navigate } from './nav.tsx';
import { text } from './text.ts';

const t = text.import;
const code = (e: Error) => (e instanceof ApiError ? e.body.error : undefined);
const explain = (e: Error) => withHint(e.message, code(e));
const when = (iso: string) => new Date(iso).toLocaleString('ru-RU');
/** Предел сервера на файл YAML; JSON экспорта содержит четыре файла. */
const MAX_FILE = 512 * 1024;

/** Экран импорта конфигурации (CR-44): /import. Незавершённый импорт хранит сервер, поэтому переживает перезагрузку. */
export function Import() {
  const [view, setView] = useState<ImportView | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const { busy, message, run } = useAction();
  const load = useCallback(async () => setView(await api<ImportView>('/api/import')), []);
  useEffect(() => void run(load), [run, load]);

  /** После отказа состояние перечитывается: импорт мог начаться или кончиться в другой вкладке. */
  const fail = async (e: Error) => {
    if (e instanceof ApiError && Array.isArray(e.body.issues)) setIssues(e.body.issues as Issue[]);
    if (code(e) === 'import_active' || code(e) === 'no_import') await load().catch(() => undefined);
    return explain(e);
  };
  const act = (fn: () => Promise<string | void>) => {
    setIssues([]);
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
          {view.has_settings && <Settings key={`s${view.started_at}`} onGone={load} />}
          <Candidate key={`c${view.started_at}`} saved={view.choices} onGone={load} />
        </>
      )}
    </>
  );
}

function Start({ busy, act, onStarted }: { busy: boolean; act: (fn: () => Promise<string | void>) => void; onStarted: (v: ImportView) => void }) {
  const [source, setSource] = useState<ImportSource>('files');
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

interface Computed { candidate: ImportCandidate; modules: ModuleInfo[]; users: unknown; n: number }

/** Что получится из импорта: тот же CandidateView, что у отката, плюс отложенное и выбор. */
function Candidate({ saved, onGone }: { saved: Choices; onGone: () => Promise<void> }) {
  const [data, setData] = useState<Computed | null>(null);
  const [certChoice, setCertChoice] = useState(saved.cert_mode);
  // после выбора «current» развилки в ответе уже нет, поэтому запрет запоминается
  const [blocked, setBlocked] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, message, run } = useAction();

  // draftReplaced: черновик уже заменён этим экраном, предупреждение о потере его правок больше не к месту
  const load = useCallback((pick: Choices = {}, draftReplaced = false) => run(async () => {
    const [c, modules] = await Promise.all([api<ImportCandidate>('/api/import/candidate', 'POST', pick), api<ModuleInfo[]>('/api/modules')]);
    // списка пользователей может не быть (панель не работает): тогда причину объясняет сам отложенный пункт
    const users = c.deferred.some((d) => d.link) ? await api<{ service_user?: unknown }>('/api/links/service-user-options').then((r) => r.service_user, () => undefined) : undefined;
    const warnings = draftReplaced ? c.warnings.filter((w) => !w.includes('правки будут потеряны')) : c.warnings;
    if (certFileBlocked(c)) setBlocked(true);
    // n пересоздаёт форму: введённые значения не переживают новый расчёт
    setData((old) => ({ candidate: { ...c, warnings, secrets: markMultiline(c.secrets, modules) }, modules, users, n: (old?.n ?? 0) + 1 }));
  }, async (e) => {
    setData(null);
    if (code(e) === 'no_import') await onGone().catch(() => undefined);
    return explain(e);
  }), [run, onGone]);
  useEffect(() => void load(), [load]);

  const save = async (topology: Topology) => {
    setNotice(null);
    try {
      await saveDraft(topology);
      // пока шёл ответ, пользователь мог уйти: его не уводим
      if (location.pathname === '/import') navigate('/plan', true);
    } catch (e) {
      if (!(e instanceof ApiError && e.body.topology)) throw e;
      setNotice(text.rollback.partial);
      await load({}, true);
    }
  };

  const c = data?.candidate;
  const links = c?.deferred.flatMap((d) => (d.link ? [d.link] : [])) ?? [];
  const users = optionItems(data?.users);
  const cert = c?.choose.cert_mode;
  return (
    <>
      <p><button disabled={busy} onClick={() => void load()}>{t.resume}</button> {busy && <span role="status">{t.computing}</span>}</p>
      {message && <p role="alert">{message.text}</p>}
      {notice && <p role="alert">{notice}</p>}
      {c && (
        <>
          {(cert || certChoice) && (
            <p>
              <label>{t.certMode}{' '}
                <select disabled={busy} value={certChoice ?? ''} onChange={(e) => { const v = e.target.value as 'file' | 'current'; setCertChoice(v); void load({ cert_mode: v }); }}>
                  {!certChoice && <option value="">{t.choose}</option>}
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
              <p>{t.deferredHint}</p>
              {roleChoices(c.deferred, data.modules).map((r) => <RoleChoice key={`${data.n}/${r.server}/${r.role}`} {...r} busy={busy} onPick={(values) => void load({ roles: { [`${r.server}/${r.role}`]: values } })} />)}
              {users.length > 0 && links.map((link) => (
                <p key={link}>
                  <label>{t.serviceUser(link)}{' '}
                    <select disabled={busy} value="" onChange={(e) => void load({ service_users: { [link]: e.target.value } })}>
                      <option value="">{t.choose}</option>
                      {users.map((u) => <option key={String(u.value)} value={String(u.value)}>{u.title}</option>)}
                    </select>
                  </label>
                </p>
              ))}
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
          <CandidateView key={data.n} data={c} onSave={save} />
        </>
      )}
    </>
  );
}

/** Обязательные значения отложенной роли из списков работающей панели; отправляются, когда выбраны все. */
function RoleChoice({ server, role, module, fields, busy, onPick }: { server: string; role: string; module: string; fields: string[]; busy: boolean; onPick: (v: Record<string, string | number | boolean>) => void }) {
  const [options, setOptions] = useState<Record<string, unknown>>({});
  const [picked, setPicked] = useState<Record<string, string | number | boolean>>({});
  useEffect(() => {
    // панель ещё не работает: списка нет, причина уже названа в отложенном пункте
    api<{ options: Record<string, unknown> }>(`/api/modules/${encodeURIComponent(module)}/options?role=${encodeURIComponent(role)}&server=${encodeURIComponent(server)}`).then((d) => setOptions(d.options), () => undefined);
  }, [module, role, server]);
  return (
    <>
      {fields.map((field) => {
        const items = optionItems(options[field]);
        if (!items.length) return null;
        return (
          <p key={field}>
            <label>{t.field(field, role, server)}{' '}
              <select disabled={busy} value={items.findIndex((x) => x.value === picked[field])} onChange={(e) => {
                const next = { ...picked, [field]: items[Number(e.target.value)].value };
                setPicked(next);
                if (fields.every((f) => f in next)) onPick(next);
              }}>
                <option value={-1} disabled>{t.choose}</option>
                {items.map((x, i) => <option key={i} value={i}>{x.title}</option>)}
              </select>
            </label>
          </p>
        );
      })}
    </>
  );
}

const shown = (v: unknown) => (v === null || v === undefined || v === '' ? t.empty : String(v));
const version = (v: SettingsDiff['versions'][number]['from']) => (v ? `${v.tag} (${shortDigest(v.digest)})` : t.empty);

/** Настройки из settings.yaml: различия и отдельное подтверждение с hash. */
function Settings({ onGone }: { onGone: () => Promise<void> }) {
  const [diff, setDiff] = useState<SettingsDiff | null>(null);
  const [risk, setRisk] = useState(false);
  const { busy, message, run } = useAction();
  const load = useCallback(async () => {
    setRisk(false);
    setDiff(await api<SettingsDiff>('/api/import/settings'));
  }, []);
  const fail = useCallback(async (e: Error) => {
    if (code(e) === 'plan_stale') await load().catch(() => undefined);
    if (code(e) === 'no_import') await onGone().catch(() => undefined);
    return explain(e);
  }, [load, onGone]);
  useEffect(() => void run(load, fail), [run, load, fail]);

  const unverified = diff?.versions.some((v) => v.apply && !v.verified) ?? false;
  const anything = !!diff && (diff.changes.length > 0 || diff.windows.length > 0 || diff.versions.some((v) => v.apply));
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
              <tbody>{diff.changes.map((c) => <tr key={c.key}><td>{c.key}</td><td>{shown(c.from)}</td><td>{shown(c.to)}</td></tr>)}</tbody>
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
          {!anything && <p>{t.nothing}</p>}
          {unverified && <p><label><input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> {t.confirmUnverified}</label></p>}
          {anything && <p><button disabled={busy || (unverified && !risk)} onClick={apply}>{t.applySettings}</button></p>}
        </>
      )}
    </>
  );
}
