// Общие части Бэкапов и Обновлений: блок операции с планом, опасное подтверждение, загрузка файла.
import { useEffect, useRef, type ReactNode } from 'react';
import { Button, FileButton, Progress } from '@mantine/core';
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

export interface UploadMessage { kind: 'ok' | 'fail' | 'unknown' | 'info'; text: string }

/** Выбор файла и ход загрузки. value null: загрузки нет; processing: файл передан, ждём ответ сервера. */
export function UploadBox({ label, hint, accept, value, status, processing, cancel, message, onFile, onCancel }: {
  label: string; hint?: string; accept?: string; value: number | null; status: string; processing?: boolean; cancel: string; message: UploadMessage | null; onFile: (f: File) => void; onCancel: () => void;
}) {
  const reset = useRef<() => void>(null);
  return (
    <div className={c.upload}>
      {value === null ? (
        <div className={c.progress}>
          {/* сброс: тот же файл можно выбрать ещё раз */}
          <FileButton accept={accept} resetRef={reset} onChange={(f) => { if (f) onFile(f); reset.current?.(); }}>{(p) => <Button {...p} leftSection={<Ic name="upload" />}>{label}</Button>}</FileButton>
          {hint && <Hint>{hint}</Hint>}
        </div>
      ) : (
        <div className={c.progress}>
          {processing ? <Loading>{status}</Loading> : <><Progress className={c.bar} value={value} aria-label={label} />{status}</>}
          <Button onClick={onCancel}>{cancel}</Button>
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
