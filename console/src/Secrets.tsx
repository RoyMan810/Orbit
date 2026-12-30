import { useEffect, useState } from 'react';
import { Button, Table } from '@mantine/core';
import { api, ApiError } from './api.ts';
import { labelled, rotateFailure, rotateSuccess, when, type RotateOutcome, type SecretItem } from './lib.ts';
import { LinkButton } from './nav.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Hint, Ic, Loading, LoadError, Notice, Section, Status } from './ui/ui.tsx';
import c from './Secrets.module.css';

const t = text.secrets;
const DOC = 'https://github.com/RoyMan810/Orbit/blob/main/docs/secrets.md';
// planned это ещё не смена ключа: показываем как черновик, а не как успех
const KIND = { done: 'ok', planned: 'draft', incomplete: 'warn', unknown: 'unknown', error: 'fail' } as const;

/**
 * Раздел «Секреты»: значений секретов здесь нет, только состояние и перевыпуск.
 * revision растёт, когда ключ меняют в соседнем разделе: список перечитывается.
 */
export function Secrets({ revision }: { revision: number }) {
  const [items, setItems] = useState<SecretItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [result, setResult] = useState<(RotateOutcome & { title: string }) | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = () => api<{ secrets: SecretItem[] }>('/api/secrets').then(
    (r) => { setItems(r.secrets); setLoadError(null); },
    (e: Error) => setLoadError(e.message),
  );
  useEffect(() => void load(), [revision]);

  const rotate = async (s: SecretItem) => {
    // первая строка текста это сам вопрос, остальные говорят, что произойдёт
    const [title, ...what] = t.confirm(s.title, s.used_by, s.apply!).split('\n').filter(Boolean);
    if (!(await ask({ title, what: what.map((x) => <p key={x}>{x}</p>), undo: t.undo[s.apply!], ok: t.rotate, danger: true }))) return;
    setBusy(s.id);
    setResult(null);
    try {
      setResult({ ...rotateSuccess(await api(s.action!.path, s.action!.method, s.action!.body), t.lost(s.apply!)), title: s.title });
    } catch (e) {
      const status = e instanceof ApiError ? e.status : undefined;
      const code = e instanceof ApiError ? e.body.error : undefined;
      setResult({ ...rotateFailure(status, code, (e as Error).message, t.lost(s.apply!)), title: s.title });
    }
    await load();
    setBusy(null);
  };

  return (
    <Section title={t.title} hint={t.intro}>
      {loadError && <LoadError onRetry={() => void load()}>{t.loadFailed}: {loadError}</LoadError>}
      {busy && <Loading>{t.working}</Loading>}
      {result && (
        <Notice kind={KIND[result.kind]} title={result.title}
          action={result.kind === 'unknown' ? <Button leftSection={<Ic name="refresh" />} onClick={() => void load()}>{t.refresh}</Button> : result.kind === 'planned' && <LinkButton href="/plan" leftSection={<Ic name="plan" />}>{t.toPlan}</LinkButton>}>
          {labelled(t.result[result.kind], result.text)}
        </Notice>
      )}
      {!items && !loadError && <Loading />}
      {items?.length === 0 && <Empty>{t.empty}</Empty>}
      {items && items.length > 0 && (
        <Table className={c.table}>
          <Table.Thead><Table.Tr>{t.columns.map((x) => <Table.Th key={x} scope="col">{x}</Table.Th>)}</Table.Tr></Table.Thead>
          <Table.Tbody>
            {items.map((s) => (
              <Table.Tr key={s.id}>
                <Table.Td className={c.name}><strong>{s.title}</strong><Hint>{s.what}</Hint></Table.Td>
                <Table.Td>{s.used_by}</Table.Td>
                <Table.Td>{s.rotated_at ? when(s.rotated_at) : <Hint>{t.never}</Hint>}</Table.Td>
                <Table.Td>
                  {s.pending && <div><Status kind="warn">{t.waiting}</Status><div>{s.pending}</div></div>}
                  {s.reason && <div><Status kind="disabled">{s.method === 'procedure' ? t.manualState : t.blocked}</Status><div><Hint>{s.reason}</Hint></div></div>}
                  {!s.reason && !s.pending && t.ready}
                </Table.Td>
                <Table.Td>
                  {s.method === 'procedure' ? <>{t.manual} <a href={DOC} target="_blank" rel="noreferrer" aria-label={`${t.doc}: ${s.title}`}>{t.doc}</a></>
                    // ключ экспорта меняется в своём разделе: там предупреждения и новая открытая часть
                    : s.action?.path === '/api/export/key' ? <a href="#export-git">{t.toExport}</a>
                      : <Button disabled={!s.available || busy !== null} aria-label={`${t.rotate}: ${s.title}`} onClick={() => void rotate(s)}>{t.rotate}</Button>}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Section>
  );
}
