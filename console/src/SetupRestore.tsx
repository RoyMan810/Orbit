import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Button, Checkbox, FileInput, PasswordInput, Title } from '@mantine/core';
import { text } from './text.ts';
import { CopyBlock, Facts, Hint, Ic, Loading, Notice, Page, Stack, Status } from './ui/ui.tsx';
import c from './Setup.module.css';

const t = text.setupRestore;

interface Plan { file: string; komodoVersion: string; replaced: string[]; warnings: string[]; dangerous: string }
interface Step { step: string; ok: boolean; error?: string }
interface Result { state: 'running' | 'ok' | 'failed' | 'unknown'; steps: Step[]; error: string | null; warnings?: string[]; recovery?: 'installer_restored' | 'installer_broken' | null }
type Json = Record<string, unknown>;

const msg = (d: Json) => (typeof d.message === 'string' ? d.message : typeof d.error === 'string' ? d.error : t.error);

/** Шаг мастера: пройденный, текущий или будущий. note: слово вместо обычного статуса. */
export function Step({ n, title, state, note, children }: { n: number; title: string; state: 'done' | 'now' | 'next'; note?: ReactNode; children?: ReactNode }) {
  return (
    <li className={c.step} data-state={state} aria-current={state === 'now' ? 'step' : undefined}>
      <span className={c.dot} aria-hidden>{n}</span>
      <div className={c.head}><Title order={2}>{title}</Title>{note ?? (state === 'done' ? <Status kind="ok">{text.setup.done}</Status> : state === 'next' && <Hint>{text.setup.next}</Hint>)}</div>
      {children && <div className={c.body}>{children}</div>}
    </li>
  );
}

// Мастер, путь «Восстановить из бэкапа»: файл копии контроллера, ключ age, проверка, план, подтверждение, ход.
export function SetupRestore({ running, onBack }: { running?: boolean; onBack: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState('');
  const [uploaded, setUploaded] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [started, setStarted] = useState(!!running);
  const [done, setDone] = useState(false);
  const [reopened, setReopened] = useState(false);
  const [lost, setLost] = useState(0);

  async function check(e: FormEvent) {
    e.preventDefault();
    if (!file || !key.trim() || busy) return;
    setBusy(true); setMessage(null);
    try {
      let fresh = uploaded !== file.name;
      let r: Response;
      let d: Json;
      for (;;) {
        if (fresh) {
          // тело запроса = сам файл: браузер читает его потоком, в память целиком файл не попадает
          const up = await fetch(`/api/setup/restore/upload?name=${encodeURIComponent(file.name)}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
          const u = (await up.json().catch(() => ({}))) as Json;
          if (up.status !== 201) return setMessage(msg(u));
          setUploaded(file.name);
        }
        r = await fetch('/api/setup/restore/inspect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: file.name, key: key.trim() }) });
        d = (await r.json().catch(() => ({}))) as Json;
        // ранее загруженный файл на сервере пропал: загружаем заново, но один раз
        if (d.error !== 'file_missing' || fresh) break;
        fresh = true;
      }
      if (r.status !== 200) {
        if (d.error !== 'wrong_key' && d.error !== 'bad_key') setUploaded(null); // файл на сервере убран: повтор загрузит его снова
        return setMessage(msg(d));
      }
      setKey(''); // ключ больше не нужен: расшифровка выполнена
      setPlan(d as unknown as Plan);
    } catch {
      setMessage(t.uploadLost);
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    setBusy(true); setMessage(null);
    try {
      const r = await fetch('/api/setup/restore/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm_dangerous: true }) });
      const d = (await r.json().catch(() => ({}))) as Json;
      if (r.status !== 202) return setMessage(msg(d));
      setStarted(true);
    } catch {
      setMessage(t.applyLost);
    } finally {
      setBusy(false);
    }
  }

  // Ход: юнит на хосте работает независимо от Orbit. Пока Orbit и ingress перезапускаются, ответов нет: ждём.
  // 410 = мастер завершён в восстановленной базе: Orbit перезапущен с восстановленными данными; итог шагов 8-9 покажет RestoreNotice после входа.
  useEffect(() => {
    if (!started || done) return;
    const timer = setInterval(() => {
      void fetch('/api/setup/restore/status').then(async (r) => {
        if (r.status === 410) { setReopened(true); return setDone(true); }
        if (r.status === 401) return setLost((n) => n + 1);
        setLost(0);
        if (r.status !== 200) return;
        const d = (await r.json()) as { result: Result | null; last: Result | null };
        const res = d.result ?? d.last;
        if (res) setResult(res);
        if (res?.state === 'ok') setDone(true);
      }, () => undefined);
    }, 3000);
    return () => clearInterval(timer);
  }, [started, done]);

  if (done && result?.state !== 'failed') {
    return (
      <Page title={reopened ? t.reopenedTitle : t.doneTitle}>
        {/* после перезапуска итог последних шагов ещё неизвестен: успехом его не называем */}
        <Notice kind={reopened ? 'info' : 'ok'} title={reopened ? t.reopenedText : t.doneText}>{t.loginHint}</Notice>
        <Button variant="filled" onClick={() => { location.href = '/'; }}>{t.toLogin}</Button>
      </Page>
    );
  }

  const ended = result?.state === 'failed' || result?.state === 'unknown';
  return (
    <Page title={t.title} actions={!started && <Button leftSection={<Ic name="undo" />} onClick={onBack}>{t.back}</Button>}>
      {message && <Notice kind={message === t.applyLost ? 'unknown' : 'fail'}>{message}</Notice>}
      <ol className={c.steps}>
        <Step n={1} title={t.fileStep} state={plan || started ? 'done' : 'now'}>
          {!plan && !started && (
            <form className={c.gap} onSubmit={(e) => void check(e)}>
              <p>{t.needBefore}<code>{t.fileMask}</code>{t.needAfter}</p>
              <details className={c.parts}><summary>{t.partsTitle}</summary><p>{t.partsHint}</p><CopyBlock value={t.partsCommand} /></details>
              <Stack>
                <FileInput label={t.file} placeholder={t.filePick} leftSection={<Ic name="upload" />} accept=".age" value={file} onChange={(f) => { setFile(f); setUploaded(null); }} />
                <PasswordInput label={t.key} description={t.keyHint} autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} />
                <Button type="submit" variant="filled" disabled={!file || !key.trim() || busy}>{busy ? t.checking : t.check}</Button>
              </Stack>
            </form>
          )}
        </Step>
        <Step n={2} title={t.planStep} state={started ? 'done' : plan ? 'now' : 'next'}>
          {plan && !started && (
            <div className={c.gap}>
              <Facts items={[[t.planFile, <code key="file">{plan.file}</code>], [t.planKomodo, plan.komodoVersion]]} />
              {plan.warnings.map((w) => <Notice key={w} kind="warn" title={t.attention}>{w}</Notice>)}
              <div className={c.danger}>
                <Status kind="danger">{t.danger}</Status>
                <p><strong>{plan.dangerous}</strong></p>
                <p>{t.replaced}</p>
                <ul className={c.list}>{plan.replaced.map((r) => <li key={r}>{r}</li>)}</ul>
              </div>
              <p>{t.after}</p>
              <Checkbox label={t.understand} checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
              <div><Button color="fail" leftSection={<Ic name="danger" />} disabled={!confirm || busy} onClick={() => void apply()}>{t.apply}</Button></div>
            </div>
          )}
        </Step>
        <Step n={3} title={t.runStep} state={started ? 'now' : 'next'}>
          {started && (
            <>
              {!ended && <><p>{t.running}</p><Loading>{t.wait}</Loading></>}
              {result?.state === 'unknown' && <Notice kind="unknown" title={t.unknown}>{result.error}</Notice>}
              {result?.state === 'failed' && <Notice kind="fail" title={t.failed}>{result.error}</Notice>}
              {result?.warnings?.map((w) => <Notice key={w} kind="warn" title={t.attention}>{w}</Notice>)}
              <ol className={c.run}>
                {Object.entries(t.steps).map(([id, title]) => {
                  const s = result?.steps.find((x) => x.step === id);
                  return (
                    <li key={id}>
                      <span>{title}</span>
                      {s ? <Status kind={s.ok ? 'ok' : 'fail'}>{s.ok ? t.stepOk : t.stepFailed}</Status> : result?.state === 'failed' ? <Status kind="skipped">{t.stepNotRun}</Status> : result?.state === 'unknown' ? <Status kind="unknown">{t.stepUnknown}</Status> : <Hint>{t.stepWait}</Hint>}
                      {s && !s.ok && s.error && <p>{s.error}</p>}
                    </li>
                  );
                })}
              </ol>
              {result?.state === 'failed' && (result.recovery === 'installer_restored' ? (
                <div className={c.gap}>
                  <p>{t.restored}</p>
                  <div><Button variant="filled" onClick={() => { setStarted(false); setPlan(null); setResult(null); setUploaded(null); setConfirm(false); setFile(null); }}>{t.again}</Button></div>
                </div>
              ) : <p>{result.recovery === 'installer_broken' ? t.broken : t.noWayBack}</p>)}
              {lost >= 5 && <Notice kind="unknown">{t.sessionLost}</Notice>}
            </>
          )}
        </Step>
      </ol>
    </Page>
  );
}
