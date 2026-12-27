import { useCallback, useEffect, useState } from 'react';
import { Button, Table, TextInput } from '@mantine/core';
import { AdoptedList } from './Adopt.tsx';
import { api } from './api.ts';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { CopyBlock, Empty, Ic, Loading, LoadError, Notice, Page, Section, Status, type StatusKind } from './ui/ui.tsx';
import c from './Servers.module.css';

const t = text.servers;

interface Server { id: string; name: string; status: 'online' | 'offline' | 'disabled' | 'unknown'; version: string | null; err: string | null }

const serverKind: Record<Server['status'], StatusKind> = { online: 'ok', offline: 'fail', disabled: 'disabled', unknown: 'unknown' };

export function Servers() {
  const [servers, setServers] = useState<Server[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [added, setAdded] = useState<{ command: string; expiresAt: number } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<{ name: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api<Server[]>('/api/servers').then((r) => { setServers(r); setError(null); }, (e: Error) => setError(e.message)), []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const add = async () => {
    setFormError(null);
    setBusy(true);
    try {
      setAdded(await api<{ command: string; expiresAt: number }>('/api/servers', 'POST', { name }));
      setName('');
    } catch (e) {
      setFormError((e as Error).message);
    }
    setBusy(false);
  };

  const remove = async (s: Server) => {
    setRemoveError(null);
    if (!(await ask({ title: t.removeTitle(s.name), what: t.removeWhat, undo: t.removeUndo, ok: t.removeOk, danger: true, typed: { label: t.removeTyped(s.name), value: s.name } }))) return;
    // диалог пропускает только точно введённое имя, поэтому оно же и уходит на сервер
    await api(`/api/servers/${encodeURIComponent(s.id)}`, 'DELETE', { confirm: s.name }).catch((e: Error) => setRemoveError({ name: s.name, text: e.message }));
    void load();
  };

  return (
    <Page title={text.nav.servers} intro={t.intro}>
      <Section title={t.connected}>
        {error && <LoadError onRetry={() => void load()}>{error}</LoadError>}
        {removeError && <Notice kind="fail" title={t.removeFailed(removeError.name)}>{removeError.text}</Notice>}
        {!servers && !error && <Loading />}
        {servers?.length === 0 && !error && <Empty>{t.empty}</Empty>}
        {!!servers?.length && (
          <Table className={c.table}>
            <Table.Thead><Table.Tr><Table.Th>{t.cols.name}</Table.Th><Table.Th>{t.cols.status}</Table.Th><Table.Th>{t.cols.version}</Table.Th><Table.Th>{t.cols.error}</Table.Th><Table.Th /></Table.Tr></Table.Thead>
            <Table.Tbody>
              {servers.map((s) => (
                <Table.Tr key={s.id}>
                  <Table.Td className={c.name}>{s.name}</Table.Td>
                  {/* список не обновился: прежний статус не выдаётся за нынешний */}
                  <Table.Td>{error ? <Status kind="stale">{t.stale(t.status[s.status])}</Status> : <Status kind={serverKind[s.status]}>{t.status[s.status]}</Status>}</Table.Td>
                  <Table.Td>{s.version ?? '—'}</Table.Td>
                  <Table.Td>{s.err ?? '—'}</Table.Td>
                  <Table.Td className={c.act}><Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} aria-label={`${t.remove} ${s.name}`} onClick={() => void remove(s)}>{t.remove}</Button></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Section>

      <Section title={t.add} hint={t.addHint}>
        <form className={c.form} onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <TextInput label={t.name} description={t.nameHint} value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?" title={t.nameHint} autoComplete="off" required />
          <Button type="submit" variant="filled" leftSection={<Ic name="add" />} loading={busy}>{t.getCommand}</Button>
        </form>
        {formError && <Notice kind="fail" title={t.addFailed}>{formError}</Notice>}
        {added && (
          <Notice kind="info" title={t.commandTitle(new Date(added.expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }))}>
            <strong>{t.commandSecret}</strong> {t.commandAppears}
            <CopyBlock value={added.command} copyLabel={t.copyCommand} />
            {t.commandOther} <code>/etc/komodo/*.orbit-old</code>.
          </Notice>
        )}
      </Section>
      <AdoptedList />
    </Page>
  );
}
