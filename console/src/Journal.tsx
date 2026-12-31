import { useCallback, useEffect, useState } from 'react';
import { Button, Table, VisuallyHidden } from '@mantine/core';
import { api } from './api.ts';
import { useSharedDraft } from './draft.tsx';
import { draftDiffers, revisionDiff, when } from './lib.ts';
import { LinkButton } from './nav.tsx';
import { Diff } from './Diff.tsx';
import { text } from './text.ts';
import { Empty, Hint, Ic, Loading, LoadError, Page, Section, Status, type StatusKind } from './ui/ui.tsx';
import c from './Journal.module.css';

interface Revision { id: number; created_at: string; author: string; summary: string; diff: string; can_rollback: boolean }
interface Procedure { id: number; kind: string; status: string; started_at: string; finished_at: string | null; author: string; error: string | null }

const t = text.journal;
const STATUS: Record<string, StatusKind> = { succeeded: 'ok', failed: 'fail', running: 'running' };
// незнакомые значения показываются как есть
const word = (dict: Record<string, string>, key: string) => dict[key] ?? key;

function Changes({ source }: { source: string }) {
  const { diffs, rows, raw } = revisionDiff(source);
  if (!diffs.length && !rows.length && raw === undefined) return null;
  return (
    <details className={c.changes}>
      <summary>{t.changes}</summary>
      {diffs.map((d, i) => <Diff key={i} diff={d} />)}
      {rows.length > 0 && <ul>{rows.map((r) => <li key={r.key}>{word(t.keys, r.key)}: {Array.isArray(r.value) ? <ul>{r.value.map((v, i) => <li key={i}>{v}</li>)}</ul> : r.value}</li>)}</ul>}
      {raw !== undefined && <pre>{raw}</pre>}
    </details>
  );
}

export function Journal() {
  const [data, setData] = useState<{ revisions: Revision[]; procedures: Procedure[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const d = useSharedDraft();
  // план бывает и без правок (после восстановления, смены секрета, сбоя); пока видна полоса, его открывает она
  const canCheck = d.topology && d.applied && !draftDiffers(d.topology, d.applied) && !d.changed && !d.dirty && !d.run.state && !d.status;

  const load = useCallback(() => {
    setError(null);
    api<{ revisions: Revision[]; procedures: Procedure[] }>('/api/journal').then(setData, (e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load, d.applied]);

  return (
    <Page title={text.nav.journal} intro={t.intro}>
      {error ? <LoadError onRetry={load}>{t.loadFailed}: {error}</LoadError> : !data ? <Loading /> : (
        <>
          <Section title={t.revisions} hint={t.revisionsHint} actions={canCheck && <><Hint>{t.checkHint}</Hint><Button leftSection={<Ic name="plan" />} onClick={() => d.openPlan()}>{t.check}</Button></>}>
            {data.revisions.length === 0 ? <Empty>{t.noRevisions}</Empty> : (
              <Table>
                <Table.Thead><Table.Tr><Table.Th w={56}>{t.cols.id}</Table.Th><Table.Th w={170}>{t.cols.time}</Table.Th><Table.Th w={120}>{t.cols.author}</Table.Th><Table.Th>{t.cols.summary}</Table.Th><Table.Th w={220}>{t.rollbackColumn}</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>
                  {data.revisions.map((r) => (
                    <Table.Tr key={r.id}>
                      <Table.Td>{r.id}</Table.Td><Table.Td>{when(r.created_at)}</Table.Td><Table.Td>{r.author}</Table.Td><Table.Td>{r.summary}<Changes source={r.diff} /></Table.Td>
                      <Table.Td>{r.can_rollback ? <LinkButton href={`/rollback/${r.id}`}>{t.rollback}<VisuallyHidden>&nbsp;{t.toRevision(r.id)}</VisuallyHidden></LinkButton> : <Hint>{t.noRollback}</Hint>}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
          <Section title={t.procedures} hint={t.proceduresHint}>
            {data.procedures.length === 0 ? <Empty>{t.noProcedures}</Empty> : (
              <Table>
                <Table.Thead><Table.Tr><Table.Th w={56}>{t.cols.id}</Table.Th><Table.Th>{t.cols.kind}</Table.Th><Table.Th w={180}>{t.cols.status}</Table.Th><Table.Th w={110}>{t.cols.started}</Table.Th><Table.Th w={110}>{t.cols.ended}</Table.Th><Table.Th w={120}>{t.cols.author}</Table.Th><Table.Th w="30%">{t.cols.error}</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>
                  {data.procedures.map((p) => (
                    <Table.Tr key={p.id}>
                      <Table.Td>{p.id}</Table.Td><Table.Td>{word(t.kinds, p.kind)}</Table.Td><Table.Td><Status kind={STATUS[p.status] ?? 'unknown'}>{word(t.status, p.status)}</Status></Table.Td>
                      <Table.Td>{when(p.started_at)}</Table.Td><Table.Td>{p.finished_at ? when(p.finished_at) : '—'}</Table.Td><Table.Td>{p.author}</Table.Td><Table.Td>{p.error || '—'}</Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
        </>
      )}
    </Page>
  );
}
