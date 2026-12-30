// Общие части Бэкапов и Обновлений: блок операции с планом, опасное подтверждение, загрузка файла.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, FileButton, Progress } from '@mantine/core';
import { pct } from './lib.ts';
import { text } from './text.ts';
import { Hint, Ic, Loading, Notice } from './ui/ui.tsx';
import c from './Operation.module.css';

/** Операция поверх списка: открывается из строки таблицы, поэтому забирает фокус. */
export function Panel({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <section ref={box} tabIndex={-1} aria-label={title} className={c.panel}>
      <div className={c.head}><h2>{title}</h2>{actions}</div>
      {children}
    </section>
  );
}

/** Последний шаг опасного плана: что будет и красная кнопка. */
export const Danger = ({ title, children, actions }: { title: string; children?: ReactNode; actions: ReactNode }) => (
  <div role="group" aria-label={title} className={c.danger}>
    <div className={c.dangerHead}><Ic name="danger" />{title}</div>
    {children}
    <div>{actions}</div>
  </div>
);

interface UploadMessage { kind: 'ok' | 'fail' | 'unknown' | 'info'; text: string }

/** Выбор файла, ход загрузки и итог. Связь пропала после передачи файла: сервер мог его принять, исход неизвестен. */
export function Upload({ label, hint, accept, method, url, check, texts, onDone }: {
  label: string; hint?: string; accept?: string; method: 'POST' | 'PUT'; url: (f: File) => string; check?: (f: File) => string | null;
  texts: { progress: (pct: number) => string; processing: string; done: string; unknown: string }; onDone: () => void;
}) {
  const [progress, setProgress] = useState<number | null>(null);
  const [sent, setSent] = useState(false);
  const [message, setMessage] = useState<UploadMessage | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);
  const reset = useRef<() => void>(null);
  const send = (f: File) => {
    const bad = check?.(f);
    if (bad) { setMessage({ kind: 'fail', text: bad }); return; }
    setMessage(null);
    setProgress(0);
    setSent(false);
    let transferred = false;
    const x = new XMLHttpRequest();
    xhr.current = x;
    x.open(method, url(f));
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = (e) => setProgress(pct(e.loaded, e.total));
    x.upload.onload = () => { transferred = true; setSent(true); };
    const lost = (m: UploadMessage) => { setProgress(null); setMessage(transferred ? { kind: 'unknown', text: texts.unknown } : m); if (transferred) onDone(); };
    x.onload = () => {
      setProgress(null);
      if (x.status === 201) { setMessage({ kind: 'ok', text: texts.done }); onDone(); return; }
      let m = `HTTP ${x.status}`;
      try { m = (JSON.parse(x.responseText) as { message?: string }).message ?? m; } catch { /* тело не JSON */ }
      setMessage({ kind: 'fail', text: m });
    };
    x.onerror = () => lost({ kind: 'fail', text: text.offline });
    x.onabort = () => lost({ kind: 'info', text: text.backups.uploadCancelled });
    x.send(f);
  };
  return (
    <div className={c.upload}>
      {progress === null ? (
        <div className={c.progress}>
          {/* сброс: тот же файл можно выбрать ещё раз */}
          <FileButton accept={accept} resetRef={reset} onChange={(f) => { if (f) send(f); reset.current?.(); }}>{(p) => <Button {...p} leftSection={<Ic name="upload" />}>{label}</Button>}</FileButton>
          {hint && <Hint>{hint}</Hint>}
        </div>
      ) : (
        <div className={c.progress}>
          {sent ? <Loading>{texts.processing}</Loading> : <><Progress className={c.bar} value={progress} aria-label={label} />{texts.progress(progress)}</>}
          <Button onClick={() => xhr.current?.abort()}>{sent ? text.updates.ctl.stopWaiting : text.updates.cancel}</Button>
        </div>
      )}
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
    </div>
  );
}

/** Панель черновика появляется от первой же правки: поле с фокусом не должно под ней спрятаться. */
export function useBarRoom(bar: boolean): void {
  useEffect(() => { if (bar) document.activeElement?.scrollIntoView({ block: 'nearest' }); }, [bar]);
}
