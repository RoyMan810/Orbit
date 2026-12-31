import { useCallback, useEffect, useState } from 'react';
import { Button, Checkbox, FileInput, Radio, Select, Table, Timeline, Title } from '@mantine/core';
import { api, ApiError, useAction } from './api.ts';
import { CandidateView } from './Candidate.tsx';
import { IssueList } from './Issues.tsx';
import { candidateLock, certFileBlocked, choiceTargets, dropLostEdits, importBody, markMultiline, optionItems, roleValues, settingsNothing, shortDigest, when, withHint, type Choices, type ImportCandidate, type ImportSource, type ImportView, type Issue, type ModuleInfo, type SettingsDiff, type Topology } from './lib.ts';
import { useSharedDraft } from './draft.tsx';
import { Link, LinkButton, navigate } from './nav.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Facts, Hint, Ic, Loading, LoadError, Notice, Page, Section, Stack, Status } from './ui/ui.tsx';
import wizard from './Adopt.module.css';
import css from './Candidate.module.css';

const t = text.import;
/** Шаги мастера: вид Timeline из темы Orbit. */
const steps = { bulletSize: 30, lineWidth: 2, classNames: { root: wizard.steps, item: wizard.item, itemBullet: wizard.bullet, itemTitle: wizard.title, itemContent: wizard.content } } as const;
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

/** Экран импорта конфигурации: /import. Незавершённый импорт хранит сервер, поэтому переживает перезагрузку. */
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
  const finish = async (cancel: boolean) => {
    if (await ask({ ...(cancel ? t.askCancel : t.askDone), undo: t.askUndo, ok: cancel ? t.cancel : t.done, cancel: t.keep, danger: cancel })) act(async () => {
      setView(await api<ImportView>(cancel ? '/api/import' : '/api/import/done', cancel ? 'DELETE' : 'POST'));
      return cancel ? t.cancelled : t.finished;
    });
  };
  const title = (s: string) => <Title order={2}>{s}</Title>;
  const later = <Hint>{t.later}</Hint>;

  return (
    <Page title={t.title} intro={<>{t.intro} <Link href="/backups">{t.toBackups}</Link></>}
      actions={view?.active && <Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} disabled={busy} onClick={() => void finish(true)}>{t.cancel}</Button>}>
      {message && (view || !message.error
        ? <Notice kind={message.error ? 'fail' : 'ok'} title={message.error ? t.actionFailed : undefined} action={gitFailed && <LinkButton href="/settings">{text.overviewWarn.toSettings}</LinkButton>}>{message.text}</Notice>
        : <LoadError onRetry={() => act(load)}>{message.text}</LoadError>)}
      {gone && <Notice kind="warn">{gone}</Notice>}
      {issues.length > 0 && <IssueList issues={issues} />}
      {!view && !message && <Loading />}
      {view && (
        <Timeline {...steps} active={view.active ? 3 : 0}>
          <Timeline.Item bullet={1} title={title(t.steps.source)}>
            {view.active ? <p>{t.active(t.sources[view.source], when(view.started_at))}</p> : <Start busy={busy} act={act} onStarted={setView} />}
          </Timeline.Item>
          <Timeline.Item bullet={2} title={title(t.steps.settings)}>
            {!view.active ? later : view.has_settings ? <Settings key={`s${view.started_at}`} onGone={onGone} /> : <p>{t.noSettings}</p>}
          </Timeline.Item>
          <Timeline.Item bullet={3} title={title(t.steps.draft)}>
            {!view.active ? later : <Candidate key={`c${view.started_at}`} saved={view.choices} onGone={onGone} />}
          </Timeline.Item>
          <Timeline.Item bullet={4} title={title(t.steps.finish)}>
            {!view.active ? later : <Stack><p>{t.finishHint}</p><Button leftSection={<Ic name="save" />} disabled={busy} onClick={() => void finish(false)}>{t.done}</Button></Stack>}
          </Timeline.Item>
        </Timeline>
      )}
    </Page>
  );
}

function Start({ busy, act, onStarted }: { busy: boolean; act: (fn: () => Promise<string | void>) => void; onStarted: (v: ImportView) => void }) {
  const [source, setSource] = useState<ImportSource>(startSource);
  const [files, setFiles] = useState<Record<string, File | null>>({});
  useEffect(() => { startSource = 'files'; }, []);
  const submit = () => act(async () => {
    const read = async (name: string, max = MAX_FILE) => {
      const file = files[name];
      if (!file) return undefined;
      if (file.size > max) throw new Error(t.tooLarge);
      return file.text();
    };
    const body = importBody(source, { topology: await read('topology'), settings: await read('settings'), exported: await read('exported', 8 * MAX_FILE) });
    if (typeof body === 'string') throw new Error(body);
    onStarted(await api<ImportView>('/api/import', 'POST', body));
  });
  const sources: [ImportSource, string][] = [['files', t.sourceFiles], ['export', t.sourceExport], ['git', t.sourceGit]];
  const file = (name: string, label: string, accept: string) => (
    <FileInput label={label} accept={accept} placeholder={t.pickFile} clearable clearButtonProps={{ 'aria-label': t.clearFile }} leftSection={<Ic name="file" />} value={files[name] ?? null} onChange={(f) => setFiles({ ...files, [name]: f })} />
  );
  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
      {/* файлы другого источника не остаются выбранными незаметно */}
      <Radio.Group label={t.source} value={source} onChange={(v) => { setSource(v as ImportSource); setFiles({}); }}>
        <div className={css.radios}>{sources.map(([value, label]) => <Radio key={value} value={value} label={label} />)}</div>
      </Radio.Group>
      <Stack>
        {source === 'files' && <>{file('topology', t.topologyFile, '.yaml,.yml')}{file('settings', t.settingsFile, '.yaml,.yml')}</>}
        {source === 'export' && file('exported', t.exportFile, '.json')}
        <Button type="submit" variant="filled" leftSection={<Ic name="upload" />} disabled={busy}>{busy ? t.starting : t.start}</Button>
      </Stack>
    </form>
  );
}

interface Users { service_user?: unknown; message?: string; failed?: string }
/** n: номер расчёта, списки роли перечитываются с каждым. */
interface Computed { candidate: ImportCandidate; modules: ModuleInfo[]; users: Users; n: number }

/** Что получится из импорта: тот же CandidateView, что у отката, плюс отложенное и выбор. */
function Candidate({ saved, onGone }: { saved: Choices; onGone: (why: string) => Promise<void> }) {
  const d = useSharedDraft();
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
      await d.replace(topology);
      // пока шёл ответ, пользователь мог уйти: его не уводим
      if (location.pathname === '/import') d.openPlan();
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
      <p>{t.resumeHint}</p>
      <div className={css.choices}><div className={css.choice}><Button leftSection={<Ic name="refresh" />} disabled={lock.choose} onClick={() => void load()}>{t.resume}</Button></div></div>
      {busy && <Loading>{t.computing}</Loading>}
      {message && (c ? <Notice kind="fail" title={t.actionFailed}>{message.text}</Notice> : <LoadError>{message.text}</LoadError>)}
      {notice && <Notice kind="warn">{notice}</Notice>}
      {c && (
        <>
          {(cert || choices.cert_mode) && (
            <div className={css.choices}>
              <Select maw={560} label={t.certMode} description={blocked ? t.certFileBlocked : undefined} placeholder={t.choose} allowDeselect={false} disabled={lock.choose} value={choices.cert_mode ?? null} onChange={(v) => v && v !== choices.cert_mode && void load({ cert_mode: v as 'file' | 'current' })}
                data={[{ value: 'file', label: cert ? t.certFile(cert.file) : t.certChosen.file, disabled: blocked }, { value: 'current', label: cert ? t.certCurrent(cert.current) : t.certChosen.current }]} />
            </div>
          )}
          {c.deferred.length > 0 && (
            <Section order={3} title={t.deferred}>
              <ul className={css.list}>{c.deferred.map((d, i) => <li key={i}><strong>{d.link ? t.link(d.link) : t.role(d.role!, d.server!)}</strong>: {d.reason}{d.kept && ` (${t.kept})`}</li>)}</ul>
              {/* остальное отложенное следует из выбора ниже или из принятия установок */}
              {c.deferred.some((d) => d.reason.includes('ещё не применена')) && <Notice kind="info" quiet>{t.deferredHint}</Notice>}
            </Section>
          )}
          <div className={css.choices}>
            {targets?.roles.map((r) => <RoleChoice key={`${r.server}/${r.role}`} {...r} run={data.n} busy={lock.choose} onPick={(values) => void load({ roles: { [`${r.server}/${r.role}`]: values } })} />)}
            {!!targets?.links.length && (
              <>
                {data.users.failed && <Notice kind="fail" title={t.listFailed}>{data.users.failed}</Notice>}
                {data.users.message && <Notice kind="warn">{data.users.message}</Notice>}
                {!data.users.failed && !users.length && <p>{t.listEmpty(t.userList)}</p>}
                {users.length > 0 && targets.links.map((l) => <UserChoice key={l.link} {...l} users={users} busy={lock.choose} onPick={(user) => void load({ service_users: { [l.link]: user } })} />)}
              </>
            )}
          </div>
          {c.adopted.length > 0 && (
            <Section order={3} title={t.adopted} actions={<Link href="/servers">{t.toAdopt}</Link>}>
              <ul className={css.list}>{c.adopted.map((a, i) => <li key={i}>{t.adoptedItem(a.server, a.roles.join(', '), a.project)}</li>)}</ul>
            </Section>
          )}
          <Section order={3} title={t.secretsTitle} hint={t.orbitSecrets} />
          <Notice kind="draft" quiet>{t.replacesDraft}</Notice>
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
    <div className={css.choice}>
      <Select w={420} label={t.serviceUser(link)} placeholder={t.choose} allowDeselect={false} disabled={busy} value={value || null} onChange={setPicked} data={users.map((u) => ({ value: String(u.value), label: u.title }))} />
      <Button disabled={busy || !value || value === saved} onClick={() => onPick(value)}>{t.pickButton}</Button>
    </div>
  );
}

/** Обязательные значения роли из списков работающей панели; сделанный выбор можно сменить. */
function RoleChoice({ server, role, module, fields, saved, run, busy, onPick }: { server: string; role: string; module: string; fields: string[]; saved?: Values; run: number; busy: boolean; onPick: (v: Values) => void }) {
  const [list, setList] = useState<{ options: Record<string, unknown>; message?: string; failed?: string } | null>(null);
  const [picked, setPicked] = useState<Values>({});
  useEffect(() => {
    api<{ options: Record<string, unknown>; message?: string }>(`/api/modules/${encodeURIComponent(module)}/options?role=${encodeURIComponent(role)}&server=${encodeURIComponent(server)}`).then(setList, (e: Error) => setList({ options: {}, failed: e.message }));
  }, [module, role, server, run]);
  if (!list) return <Loading />;
  const next = roleValues(fields, saved, picked);
  return (
    <div>
      {list.failed && <Notice kind="fail" title={`${t.listFailed} (${t.role(role, server)})`}>{list.failed}</Notice>}
      {list.message && <Notice kind="warn">{list.message}</Notice>}
      <div className={css.choice}>
        {fields.map((field) => {
          const items = optionItems(list.options[field]);
          if (!items.length) return list.failed ? null : <p key={field}>{t.listEmpty(t.field(field, role, server))}</p>;
          const at = items.findIndex((x) => x.value === (picked[field] ?? saved?.[field]));
          return (
            <Select key={field} w={420} label={t.field(field, role, server)} placeholder={t.choose} allowDeselect={false} disabled={busy} value={at < 0 ? null : String(at)} onChange={(v) => v !== null && setPicked({ ...picked, [field]: items[Number(v)].value })}
              data={items.map((x, i) => ({ value: String(i), label: x.title }))} />
          );
        })}
        <Button disabled={busy || !next} onClick={() => next && onPick(next)}>{t.pickButton}: {t.role(role, server)}</Button>
      </div>
    </div>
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
      <p>{t.settingsHint}</p>
      {message && (diff || !message.error ? <Notice kind={message.error ? 'fail' : 'ok'} title={message.error ? t.actionFailed : undefined}>{message.text}</Notice> : <LoadError onRetry={() => void run(load, fail)}>{message.text}</LoadError>)}
      {!diff && !message && <Loading />}
      {diff && (
        <>
          {diff.changes.length > 0 && (
            <Section order={3} title={t.settings}>
              <Table>
                <Table.Thead><Table.Tr><Table.Th>{t.setting}</Table.Th><Table.Th>{t.from}</Table.Th><Table.Th>{t.to}</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>{diff.changes.map((c) => <Table.Tr key={c.key}><Table.Td>{settingName(c.key)}</Table.Td><Table.Td>{shown(c.from)}</Table.Td><Table.Td>{shown(c.to)}</Table.Td></Table.Tr>)}</Table.Tbody>
              </Table>
            </Section>
          )}
          {diff.versions.length > 0 && (
            <Section order={3} title={t.versions} actions={<Link href="/updates">{text.nav.updates}</Link>}>
              <Table>
                <Table.Thead><Table.Tr><Table.Th>{t.image}</Table.Th><Table.Th>{t.from}</Table.Th><Table.Th>{t.to}</Table.Th><Table.Th>{t.verdict}</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>
                  {diff.versions.map((v) => (
                    <Table.Tr key={`${v.module}/${v.image}`}>
                      <Table.Td>{v.module}: {v.image}</Table.Td><Table.Td>{version(v.from)}</Table.Td><Table.Td>{version(v.to)}</Table.Td>
                      <Table.Td>{v.apply ? <>{t.willApply}{!v.verified && <div><Status kind="warn">{t.unverified}</Status></div>}</> : v.reason}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Section>
          )}
          {diff.windows.length > 0 && (
            <Section order={3} title={t.windows}>
              <ul className={css.list}>{diff.windows.map((w, i) => <li key={i}>{t.window(w.title, when(w.starts_at), w.duration_minutes, text.monitoring.repeat[w.repeat], w.scope.join(', ') || text.monitoring.wAll)}</li>)}</ul>
            </Section>
          )}
          {diff.windows_skipped.length > 0 && (
            <Section order={3} title={t.skipped}>
              <ul className={css.list}>{diff.windows_skipped.map((w, i) => <li key={i}>{w.title}: {w.reason}</li>)}</ul>
            </Section>
          )}
          <Section order={3} title={t.shown}>
            <Facts items={[[t.adminAllow, diff.shown.admin_allow.join(', ') || t.empty], [t.agePublic, diff.shown.age_public ?? t.empty]]} />
          </Section>
          {nothing && <p>{nothing}</p>}
          {diff.changes.some((c) => c.key.startsWith('telegram.')) && <Notice kind="warn">{t.chatWarning}</Notice>}
          <Stack>
            {unverified && <Checkbox checked={risk} onChange={(e) => setRisk(e.target.checked)} label={t.confirmUnverified} />}
            {!nothing && <Button leftSection={<Ic name="save" />} disabled={busy || (unverified && !risk)} onClick={apply}>{t.applySettings}</Button>}
          </Stack>
        </>
      )}
    </>
  );
}
