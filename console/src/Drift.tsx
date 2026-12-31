import { useEffect, useState } from 'react';
import { Button } from '@mantine/core';
import { AdoptedEnv } from './AdoptedEnv.tsx';
import { api } from './api.ts';
import { replaceAdopted, when, type DriftItem, type ServerDrift, type Topology } from './lib.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';
import type { Question } from './ui/dialog.tsx';
import { LongTask } from './ui/LongTask.tsx';
import { ErrorText, Hint, Ic, Loading, LoadError, Notice, Row, Section, Status } from './ui/ui.tsx';
import { Flow } from './Updates.tsx';
import c from './Adopt.module.css';

const t = text.drift;
type Data = { servers: ServerDrift[] };

/** Расхождения принятых установок сервера: «Принять» меняет запись Orbit, «Вернуть» идёт через план и подтверждение. */
export function Drift({ server, draft, change }: { server: string; draft: Topology; change: (next: Topology, question: Question) => Promise<void> }) {
  const [servers, setServers] = useState<ServerDrift[] | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [job, setJob] = useState<{ item: DriftItem; restore: boolean } | null>(null);
  const load = () => api<Data>('/api/adoption/drift').then((r) => setServers(r.servers), (e: Error) => setErr(e.message));
  useEffect(() => void load(), []);
  const post = async (path: string, body?: object) => {
    setErr(null);
    setBusy(Date.now());
    try {
      setServers((await api<Data>(path, 'POST', body)).servers);
    } catch (e) {
      setErr((e as Error).message);
      void load();
    }
    setBusy(null);
  };
  const accept = (s: ServerDrift, i: DriftItem) => {
    if (i.accept === 'record') return void post('/api/adoption/drift/accept', { server: s.server, project: i.project, id: i.id, at: s.at });
    if (i.accept === 'repin') return setJob({ item: i, restore: false });
    if (!draft.servers.find((x) => x.id === s.server)?.adopted?.some((a) => a.project === i.project)) return setErr(t.notInDraft);
    void change(replaceAdopted(draft, s.server, i.entry!), { title: t.askDraft.title(i.project!), what: <>{t.askDraft.what} {text.adopt.askPlan}</>, undo: t.askDraft.undo, ok: text.adopt.askOk });
  };
  const close = () => { setJob(null); void load(); };
  const flow = (item: DriftItem, restore: boolean) => (item.id.startsWith('env:')
    ? <AdoptedEnv stack={item.stack!} restore={[item.id.slice(4)]} onClose={close} />
    : <Flow job={{ kind: 'pin', ...item.pin!, stack: item.stack!, restore }} onClose={close} />);
  const blocked = busy !== null || job !== null;
  const s = servers?.find((x) => x.server === server);
  return (
    <Section order={3} title={t.title} hint={t.intro} actions={<Button leftSection={<Ic name="refresh" />} disabled={blocked} onClick={() => void post('/api/adoption/drift/check')}>{t.check}</Button>}>
      {busy !== null && <LongTask title={t.checking} startedAt={busy} stays="screen" />}
      {err && (servers ? <Notice kind="fail" title={t.actionFailed}>{err}</Notice> : <LoadError onRetry={() => { setErr(null); void load(); }}>{err}</LoadError>)}
      {!servers && !err && busy === null && <Loading />}
      {s && (
        <div className={c.drift}>
          <div className={c.driftHead}>
            <Status kind={!s.at ? 'unknown' : s.error ? 'stale' : s.items.length ? 'warn' : 'ok'}>{!s.at ? t.never : s.error ? t.stale : s.items.length ? t.count(s.items.length) : t.none}</Status>
            {s.at && <Hint>{t.asOf(when(s.at))}</Hint>}
          </div>
          {s.error && <Notice kind="unknown"><ErrorText>{t.failed(when(s.error.at), s.error.message)}</ErrorText></Notice>}
          {s.items.length > 0 && (
            <ul className={c.items}>
              {s.items.map((i) => (
                <li key={`${i.project}/${i.id}`}>
                  <div className={c.line}>
                    <div><strong>{i.project ?? t.whole}</strong>: {i.text}</div>
                    <Row>
                      {i.accept && <Button disabled={blocked} onClick={() => accept(s, i)}>{t.accept}</Button>}
                      {i.restore === 'plan' ? <Link href="/plan">{t.toPlan}</Link> : i.restore && <Button leftSection={<Ic name="undo" />} disabled={blocked} onClick={() => setJob({ item: i, restore: true })}>{t.restore}</Button>}
                      {!i.accept && !i.restore && <Hint>{t.noAction}</Hint>}
                    </Row>
                  </div>
                  {job?.item === i && flow(i, job.restore)}
                </li>
              ))}
            </ul>
          )}
          {s.risks.length > 0 && <Notice kind="warn" quiet title={t.risks}><ul className={c.bullets}>{s.risks.map((r) => <li key={r}>{r}</li>)}</ul></Notice>}
        </div>
      )}
    </Section>
  );
}
