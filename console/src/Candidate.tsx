import { useCallback, useEffect, useState } from 'react';
import { Button, Fieldset, PasswordInput, Table, Textarea } from '@mantine/core';
import { api, ApiError, saveDraft } from './api.ts';
import { useSharedDraft } from './draft.tsx';
import { IssueList } from './Issues.tsx';
import { dropLostEdits, markMultiline, shortDigest, withSecrets, type Candidate, type Issue, type ModuleInfo, type Topology } from './lib.ts';
import { Link, LinkButton } from './nav.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Hint, Ic, Loading, LoadError, Notice, Page, Section } from './ui/ui.tsx';
import c from './Candidate.module.css';

const t = text.rollback;
const version = (v: Candidate['versions'][number]['current'], none: string) => (v ? `${v.tag} (${shortDigest(v.digest)})` : none);
const masked = () => typeof CSS !== 'undefined' && CSS.supports('-webkit-text-security', 'disc');

/** Что получится и что ввести; onSave бросает ошибку, если черновик не сохранён. */
export function CandidateView({ data, onSave, disabled }: { disabled?: boolean; data: Omit<Candidate, 'versions'> & Partial<Pick<Candidate, 'versions'>>; onSave: (topology: Topology) => Promise<void> }) {
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { dirty } = useSharedDraft();
  // новый расчёт: прежние ошибки сохранения к нему не относятся (поля с секретами не трогаются)
  useEffect(() => {
    setIssues([]);
    setError(null);
  }, [data]);

  // поля неуправляемые: значения читаются из формы и стираются до отправки при любом её исходе
  const save = async (form: HTMLFormElement) => {
    // запись заменит черновик целиком вместе с тем, что начато на других экранах
    if (dirty && !(await ask({ ...text.bar.replaceAsk, danger: true }))) return;
    const entered = new FormData(form);
    const topology = withSecrets(data.topology, data.secrets, data.secrets.map((_, i) => String(entered.get(String(i)))));
    form.reset();
    setBusy(true);
    setError(null);
    setIssues([]);
    try {
      await onSave(topology);
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        setIssues(e.body.issues as Issue[]);
        setError(text.saveRejected);
      } else setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void save(e.currentTarget); }}>
      {data.warnings.length > 0 && <Notice kind="warn" title={text.warning}><ul>{data.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></Notice>}
      {data.errors.length > 0 && (
        <>
          <Notice kind="fail">{t.blocked}</Notice>
          <IssueList issues={data.errors} />
        </>
      )}
      {/* различия версий есть только у отката: у импорта версии идут с настройками */}
      {data.versions && data.versions.length > 0 && (
        <Section title={t.versions} hint={<>{t.versionsHint} <Link href="/updates">{text.nav.updates}</Link></>}>
          <Table>
            <Table.Thead><Table.Tr><Table.Th>{t.what}</Table.Th><Table.Th>{t.image}</Table.Th><Table.Th>{t.then}</Table.Th><Table.Th>{t.now}</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {data.versions.map((v) => (
                <Table.Tr key={`${v.module ?? v.stack}/${v.image}`}><Table.Td>{v.module ?? v.stack}</Table.Td><Table.Td>{v.image}</Table.Td><Table.Td>{version(v.revision, t.noVersion)}</Table.Td><Table.Td>{version(v.current, t.noCurrent)}</Table.Td></Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Section>
      )}
      {data.secrets.length > 0 && (
        <Fieldset legend={t.secrets} className={c.fieldset}>
          <Hint>{t.secretsHint}</Hint>
          <div className={c.fields}>
            {data.secrets.map((s, i) => {
              const props = { name: String(i), label: t.secretLabel(s.module, s.path.join('.')), required: true, autoComplete: 'new-password', spellCheck: false };
              return s.multiline
                ? <div key={s.name}><Textarea {...props} rows={6} classNames={{ input: c.masked }} />{!masked() && <Notice kind="warn">{t.visible}</Notice>}</div>
                : <PasswordInput key={s.name} {...props} />;
            })}
          </div>
        </Fieldset>
      )}
      {error && <Notice kind="fail" title={t.notSaved}>{error}</Notice>}
      {issues.length > 0 && <IssueList issues={issues} />}
      <div className={c.submit}><Button type="submit" variant="filled" leftSection={<Ic name="draft" />} loading={busy} disabled={disabled || data.errors.length > 0}>{t.save}</Button></div>
    </form>
  );
}

/** Экран отката к ревизии: /rollback/<id>. */
export function Rollback({ id }: { id: string }) {
  if (/^\d+$/.test(id)) return <RollbackTo id={id} />;
  return <Page title={t.notFound}><Empty action={<LinkButton href="/journal">{t.back}</LinkButton>}>{t.notFoundHint}</Empty></Page>;
}

function RollbackTo({ id }: { id: string }) {
  const d = useSharedDraft();
  const [data, setData] = useState<{ candidate: Candidate; n: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // saved: черновик уже заменён этим экраном, предупреждение о потере его правок больше не к месту
  const load = useCallback(async (saved = false) => {
    setError(null);
    try {
      const [c, modules] = await Promise.all([api<Candidate>(`/api/revisions/${id}/candidate`, 'POST'), api<ModuleInfo[]>('/api/modules')]);
      // n пересоздаёт форму: введённые значения не переживают новый расчёт
      const warnings = saved ? dropLostEdits(c.warnings) : c.warnings;
      setData((old) => ({ candidate: { ...c, warnings, secrets: markMultiline(c.secrets, modules) }, n: (old?.n ?? 0) + 1 }));
    } catch (e) {
      setData(null);
      setError(e instanceof ApiError && e.status === 502 ? t.unavailable : (e as Error).message);
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  const save = async (topology: Topology) => {
    setNotice(null);
    try {
      await saveDraft(topology);
      await d.reload();
      // пока шёл ответ, пользователь мог уйти: его не уводим, иначе пропадут правки другого экрана
      if (location.pathname === `/rollback/${id}`) d.openPlan();
    } catch (e) {
      // часть секретов не записана, но черновик сохранён: пересчитываем, чтобы спросить только недостающие
      if (!(e instanceof ApiError && e.body.topology)) throw e;
      setNotice(t.partial);
      await d.reload();
      await load(true);
    }
  };

  return (
    <Page title={t.title(id)} intro={t.intro} actions={<LinkButton href="/journal" leftSection={<Ic name="journal" />}>{t.back}</LinkButton>}>
      <Notice kind="info" quiet>{t.keeps}</Notice>
      {notice && <Notice kind="warn">{notice}</Notice>}
      {error && <LoadError onRetry={() => void load()}>{error}</LoadError>}
      {!data && !error && <Loading />}
      {data && <CandidateView key={data.n} data={data.candidate} onSave={save} />}
    </Page>
  );
}
