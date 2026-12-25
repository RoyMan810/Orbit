import { useEffect, useState, type FormEvent } from 'react';
import { api, saveFile, useAction } from './api.ts';
import { openGitImport } from './Import.tsx';
import { pollDelay, extraWarnings, reloadOnError, when, type ExportView, type HostKey } from './lib.ts';
import { Link, useDirty } from './nav.tsx';
import { text } from './text.ts';

const t = text.export;
const fp = (k: HostKey) => `${k.type} ${k.fingerprint}`;

/** Раздел «Экспорт в Git» (CR-43): в «Настройках» и на шаге мастера. */
export function ExportSettings({ onKeyChange }: { onKeyChange?: () => void }) {
  const [view, setView] = useState<ExportView | null>(null);
  const [address, setAddress] = useState('');
  const [branch, setBranch] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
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
  const act = (fn: () => Promise<string | void>) => void run(() => reloadOnError(fn, reload));
  const delay = pollDelay(view);
  useEffect(() => {
    if (delay === null) return;
    const timer = setInterval(() => void api<ExportView>('/api/export').then(setView, () => undefined), delay);
    return () => clearInterval(timer);
  }, [delay]);

  const save = (e: FormEvent) => {
    e.preventDefault();
    act(async () => {
      fill(await api<ExportView>('/api/export', 'PUT', { address, branch, private_confirmed: confirmed }));
      return t.saved;
    });
  };
  const disable = () => window.confirm(t.disableConfirm) && act(async () => fill(await api<ExportView>('/api/export', 'DELETE')));
  const createKey = (replace: boolean) => (!replace || window.confirm(t.keyReplaceConfirm)) && act(async () => {
    setCopied(null);
    await api('/api/export/key', 'POST', { replace });
    onKeyChange?.();
    await reload();
  });
  const fetchHost = () => act(async () => {
    await api('/api/export/host-key', 'POST');
    await reload();
  });
  const confirmHost = (pending: HostKey) => {
    // смена уже подтверждённого ключа сервера сверяется второй раз
    if (view?.host_key && !window.confirm(t.hostChanged(fp(view.host_key), fp(pending)))) return;
    act(async () => {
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
  const check = () => act(runCheck);
  const send = () => act(async () => setView(await api<ExportView>('/api/export/send', 'POST')));
  const replaceRemote = () => window.confirm(t.replaceConfirm) && act(async () => {
    await api('/api/export/occupied', 'POST', { action: 'replace' });
    setView(await api<ExportView>('/api/export/send', 'POST'));
  });
  const importDone = () => window.confirm(t.importDoneConfirm) && act(async () => setView(await api<ExportView>('/api/export/import-done', 'POST')));
  const download = () => act(async () => {
    const data = await api<{ files: Record<string, string> }>('/api/export/download');
    saveFile('orbit-export.json', JSON.stringify(data));
    setExported(data);
  });
  const copy = (key: string) => void navigator.clipboard.writeText(key).then(() => setCopied(t.copied), () => setCopied(t.copyFailed));

  const pending = view?.host_key_pending;
  const bad = view && !['ok', 'pending', 'waiting_apply', 'off'].includes(view.status);
  return (
    <section id="export-git" tabIndex={-1}>
      <h3>{t.title}</h3>
      <p>{t.intro}</p>
      {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
      {busy && <p role="status">{t.working}</p>}
      {view && (
        <>
          <form onSubmit={save}>
            <p>
              {/* подтверждение приватности относится к конкретному репозиторию */}
              <label>{t.address} <input value={address} size={50} required placeholder="git@github.com:owner/repo.git" onChange={(e) => { setAddress(e.target.value); setConfirmed(e.target.value === view.address && view.private_confirmed); }} /></label>{' '}
              <label>{t.branch} <input value={branch} size={12} placeholder="main" onChange={(e) => setBranch(e.target.value)} /></label>
              <br /><small>{t.addressHint}</small>
            </p>
            <p><label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> {t.private}</label></p>
            <p>
              <button type="submit" disabled={busy || !address.trim()}>{t.save}</button>{' '}
              {view.address && <button type="button" disabled={busy} onClick={disable}>{t.disable}</button>}
            </p>
          </form>

          <h4>{t.key}</h4>
          {view.public_key ? (
            <>
              <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{view.public_key}</pre>
              <p><small>{t.keyHint}</small></p>
              <p>
                <button disabled={busy} onClick={() => copy(view.public_key!)}>{t.copy}</button>{' '}
                <button disabled={busy} onClick={() => createKey(true)}>{t.keyReplace}</button> <span role="status">{copied}</span>
              </p>
            </>
          ) : (
            <p>{t.keyNone} <button disabled={busy} onClick={() => createKey(false)}>{t.keyCreate}</button></p>
          )}

          {view.address && (
            <>
              <h4>{t.host}</h4>
              <p>{view.host_key ? <>{t.hostConfirmed}: <code>{fp(view.host_key)}</code></> : t.hostNone} <button disabled={busy} onClick={fetchHost}>{t.hostFetch}</button></p>
              {pending && (
                <p>
                  {t.hostFetched}: <code>{fp(pending)}</code>.{' '}
                  {pending.fingerprint === view.host_key?.fingerprint ? t.hostSame : <>{t.hostCompare} <button disabled={busy} onClick={() => confirmHost(pending)}>{t.hostConfirm}</button></>}
                </p>
              )}

              <h4>{t.state}</h4>
              <p role={bad ? 'alert' : 'status'}>{t.status[view.status]}</p>
              {view.error && <p role="alert">{view.error}</p>}
              {view.failing_since && <p>{t.failing(when(view.failing_since))}{view.next_retry_at && ` ${t.retry(when(view.next_retry_at))}`}</p>}
              {view.visibility === null && <p>{t.unchecked}</p>}
              {extraWarnings(view).length > 0 && <ul>{extraWarnings(view).map((w) => <li key={w.code}>{w.message}</li>)}</ul>}
              <p>{view.sent ? t.sent(view.sent.revision, view.sent.commit.slice(0, 10), when(view.sent.at)) : t.notSent} {t.revision(view.revision)}</p>
              {view.status === 'occupied' && (
                <p><button onClick={openGitImport}>{t.occupiedImport}</button>{' '}<button disabled={busy} onClick={replaceRemote}>{t.occupiedReplace}</button></p>
              )}
              {view.hold && <p><Link href="/import">{t.toImport}</Link>{' '}<button disabled={busy} onClick={importDone}>{t.importDone}</button></p>}
              <p>
                <button disabled={busy} onClick={check}>{t.check}</button>{' '}
                <button disabled={busy} onClick={send}>{t.send}</button>
              </p>
            </>
          )}

          <p><button disabled={busy} onClick={download}>{t.download}</button></p>
          {exported && (
            <p>
              <small>{t.downloadHint}</small><br />
              {Object.entries(exported.files).map(([path, content]) => <span key={path}>{' '}<button onClick={() => saveFile(path.split('/').pop()!, content)}>{path}</button></span>)}
            </p>
          )}
          <p><Link href="/import">{text.import.open}</Link></p>
        </>
      )}
    </section>
  );
}
