import { useEffect, useState, type FormEvent } from 'react';
import { Button, Checkbox, TextInput } from '@mantine/core';
import { api, saveFile, useAction } from './api.ts';
import { openGitImport } from './Import.tsx';
import { pollDelay, extraWarnings, reloadOnError, when, type ExportStatus, type ExportView, type HostKey } from './lib.ts';
import { LinkButton, useDirty } from './nav.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { CopyBlock, Facts, Hint, Ic, Loading, LoadError, Notice, Row, Section, Status } from './ui/ui.tsx';
import c from './Export.module.css';

const t = text.export;
const fp = (k: HostKey) => `${k.type} ${k.fingerprint}`;
/** Что ещё не отправлено или ждёт, никогда не выглядит как «ок». */
const KIND: Record<ExportStatus, 'ok' | 'fail' | 'warn' | 'info' | 'unknown'> = {
  off: 'info', no_key: 'warn', no_host_key: 'warn', not_confirmed: 'warn', hold: 'warn', occupied: 'warn', public: 'fail', error: 'fail', unknown: 'unknown', waiting_apply: 'info', pending: 'info', ok: 'ok',
};
type Place = 'state' | 'repo' | 'key' | 'host' | 'file';

/** Раздел «Экспорт в Git»: в «Настройках» и на шаге мастера. */
export function ExportSettings({ onKeyChange }: { onKeyChange?: () => void }) {
  const [view, setView] = useState<ExportView | null>(null);
  const [address, setAddress] = useState('');
  const [branch, setBranch] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  // ход и итог действия показываются в том блоке, где его начали: раздел длинный
  const [place, setPlace] = useState<Place>('state');
  const [exported, setExported] = useState<{ files: Record<string, string> } | null>(null);
  const { busy, message, run } = useAction();
  useDirty('export', view !== null && (address !== view.address || branch !== view.branch || confirmed !== view.private_confirmed));

  const fill = (v: ExportView) => {
    setView(v);
    setAddress(v.address);
    setBranch(v.branch);
    setConfirmed(v.private_confirmed);
  };
  const reload = () => api<ExportView>('/api/export').then(setView);
  useEffect(() => void run(async () => fill(await api<ExportView>('/api/export'))), [run]);
  /** Любое действие: после отказа состояние перечитывается. */
  const act = (at: Place, fn: () => Promise<string | void>) => { setPlace(at); void run(() => reloadOnError(fn, reload)); };
  const delay = pollDelay(view);
  useEffect(() => {
    if (delay === null) return;
    const timer = setInterval(() => void api<ExportView>('/api/export').then(setView, () => undefined), delay);
    return () => clearInterval(timer);
  }, [delay]);

  const save = (e: FormEvent) => {
    e.preventDefault();
    act('repo', async () => {
      fill(await api<ExportView>('/api/export', 'PUT', { address, branch, private_confirmed: confirmed }));
      return t.saved;
    });
  };
  const disable = async () => { if (await ask(t.disableAsk)) act('repo', async () => fill(await api<ExportView>('/api/export', 'DELETE'))); };
  const createKey = async (replace: boolean) => {
    if (replace && !(await ask({ ...t.keyReplaceAsk, danger: true }))) return;
    act('key', async () => {
      await api('/api/export/key', 'POST', { replace });
      onKeyChange?.();
      await reload();
    });
  };
  const fetchHost = () => act('host', async () => {
    await api('/api/export/host-key', 'POST');
    await reload();
  });
  const confirmHost = async (pending: HostKey) => {
    // смена уже подтверждённого ключа сервера сверяется второй раз
    if (view?.host_key && !(await ask({ ...t.hostChangedAsk, danger: true, what: <><Facts items={[[t.hostWas, <code key="was">{fp(view.host_key)}</code>], [t.hostNow, <code key="now">{fp(pending)}</code>]]} />{t.hostChanged}</> }))) return;
    act('host', async () => {
      setView(await api<ExportView>('/api/export/host-key/confirm', 'POST', { fingerprint: pending.fingerprint }));
      // сразу обращаемся к репозиторию: без этого приватность и занятость неизвестны
      return runCheck();
    });
  };
  const runCheck = async () => {
    const r = await api<{ ok: boolean; error: string | null; state: ExportView }>('/api/export/check', 'POST');
    setView(r.state);
    if (r.ok) return t.checkOk;
    const known: Record<string, string> = t.status;
    throw new Error(`${t.checkFailed}: ${known[r.error ?? ''] ?? r.error ?? ''}`);
  };
  const check = () => act('state', runCheck);
  const send = () => act('state', async () => setView(await api<ExportView>('/api/export/send', 'POST')));
  const replaceRemote = async () => {
    if (!(await ask({ ...t.replaceAsk, danger: true }))) return;
    act('state', async () => {
      await api('/api/export/occupied', 'POST', { action: 'replace' });
      setView(await api<ExportView>('/api/export/send', 'POST'));
    });
  };
  const importDone = async () => { if (await ask({ ...t.importDoneAsk, danger: true })) act('state', async () => setView(await api<ExportView>('/api/export/import-done', 'POST'))); };
  const download = () => act('file', async () => {
    const data = await api<{ files: Record<string, string> }>('/api/export/download');
    saveFile('orbit-export.json', JSON.stringify(data));
    setExported(data);
  });

  const pending = view?.host_key_pending;
  const feedback = (at: Place) => place === at && (busy ? <Loading>{t.working}</Loading> : message && <Notice kind={message.error ? 'fail' : 'ok'}>{message.text}</Notice>);
  return (
    <div id="export-git" tabIndex={-1} className={c.root}>
      <Section title={t.title} hint={t.intro}>
        {!view ? (message ? <LoadError onRetry={() => void run(async () => fill(await api<ExportView>('/api/export')))}>{message.text}</LoadError> : <Loading />) : (
          <>
            <Notice kind={KIND[view.status]} title={t.status[view.status]}
              action={view.address && <><Button disabled={busy} leftSection={<Ic name="check" />} onClick={check}>{t.check}</Button><Button disabled={busy} leftSection={<Ic name="upload" />} onClick={send}>{t.send}</Button></>}>
              {view.address && (
                <>
                  {view.error && <p>{view.error}</p>}
                  {view.failing_since && <p>{t.failing(when(view.failing_since))}{view.next_retry_at && ` ${t.retry(when(view.next_retry_at))}`}</p>}
                  <p>{view.sent ? t.sent(view.sent.revision, view.sent.commit.slice(0, 10), when(view.sent.at)) : t.notSent} {t.revision(view.revision)}</p>
                </>
              )}
            </Notice>
            {view.address && view.visibility === null && <Notice kind="unknown">{t.unchecked}</Notice>}
            {view.address && extraWarnings(view).length > 0 && <Notice kind="warn" title={text.warning}><ul>{extraWarnings(view).map((w) => <li key={w.code}>{w.message}</li>)}</ul></Notice>}
            {view.address && view.status === 'occupied' && (
              <Row><Button leftSection={<Ic name="download" />} onClick={openGitImport}>{t.occupiedImport}</Button><Button variant="subtle" color="fail" disabled={busy} onClick={() => void replaceRemote()}>{t.occupiedReplace}</Button></Row>
            )}
            {view.address && view.hold && <Row><LinkButton href="/import">{t.toImport}</LinkButton><Button disabled={busy} onClick={() => void importDone()}>{t.importDone}</Button></Row>}
            {feedback('state')}

            <Section order={3} title={t.repo}>
              <form onSubmit={save} className={c.form}>
                <Row end>
                  {/* подтверждение приватности относится к конкретному репозиторию */}
                  <TextInput className={c.address} label={t.address} description={t.addressHint} value={address} required onChange={(e) => { setAddress(e.target.value); setConfirmed(e.target.value === view.address && view.private_confirmed); }} />
                  <TextInput w={180} label={t.branch} description={t.branchHint} value={branch} onChange={(e) => setBranch(e.target.value)} />
                </Row>
                <Checkbox label={t.private} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                <Row>
                  <Button type="submit" variant="filled" disabled={busy || !address.trim()}>{t.save}</Button>
                  {view.address && <Button variant="subtle" color="fail" disabled={busy} onClick={() => void disable()}>{t.disable}</Button>}
                </Row>
              </form>
              {feedback('repo')}
            </Section>

            <Section order={3} title={t.key} hint={view.public_key ? t.keyHint : t.keyNone}>
              {view.public_key && <CopyBlock key={view.public_key} value={view.public_key} />}
              <Button disabled={busy} leftSection={<Ic name={view.public_key ? 'refresh' : 'add'} />} onClick={() => void createKey(!!view.public_key)}>{view.public_key ? t.keyReplace : t.keyCreate}</Button>
              {feedback('key')}
            </Section>

            {view.address && (
              <Section order={3} title={t.host} hint={t.hostHint}>
                <div className={c.print}>{view.host_key ? <><Status kind="ok">{t.hostConfirmed}</Status><code>{fp(view.host_key)}</code></> : <Status kind="warn">{t.hostNone}</Status>}</div>
                <Button disabled={busy} leftSection={<Ic name="download" />} onClick={fetchHost}>{t.hostFetch}</Button>
                {pending && (pending.fingerprint === view.host_key?.fingerprint
                  ? <Notice kind="info" title={<>{t.hostFetched}: <code>{fp(pending)}</code></>}>{t.hostSame}</Notice>
                  : <Notice kind="warn" title={<>{t.hostFetched}: <code>{fp(pending)}</code></>} action={<Button disabled={busy} onClick={() => void confirmHost(pending)}>{t.hostConfirm}</Button>}>{t.hostCompare}</Notice>)}
                {feedback('host')}
              </Section>
            )}

            <Section order={3} title={t.file} hint={t.fileHint}>
              <Row><Button disabled={busy} leftSection={<Ic name="download" />} onClick={download}>{t.download}</Button><LinkButton href="/import" leftSection={<Ic name="upload" />}>{text.import.open}</LinkButton></Row>
              {feedback('file')}
              {exported && (
                <div>
                  <Hint>{t.downloadHint}</Hint>
                  <div className={c.files}>{Object.entries(exported.files).map(([path, content]) => <Button key={path} variant="subtle" leftSection={<Ic name="file" />} onClick={() => saveFile(path.split('/').pop()!, content)}>{path}</Button>)}</div>
                </div>
              )}
            </Section>
          </>
        )}
      </Section>
    </div>
  );
}
