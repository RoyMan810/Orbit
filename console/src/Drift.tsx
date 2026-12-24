import { useEffect, useState } from 'react';
import { AdoptedEnv } from './AdoptedEnv.tsx';
import { api } from './api.ts';
import { replaceAdopted, type DriftItem, type ServerDrift, type Topology } from './lib.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';
import { Flow } from './Updates.tsx';

const t = text.drift;
type Data = { servers: ServerDrift[] };
const when = (d: string) => new Date(d).toLocaleString('ru-RU');

/** Расхождения принятых установок (ТЗ 15): «Принять» меняет запись Orbit, «Вернуть» идёт через план и подтверждение. */
export function Drift({ draft, change }: { draft: Topology; change: (next: Topology, question: string) => Promise<void> }) {
  const [servers, setServers] = useState<ServerDrift[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [job, setJob] = useState<{ item: DriftItem; restore: boolean } | null>(null);
  const load = () => api<Data>('/api/adoption/drift').then((r) => setServers(r.servers), (e: Error) => setErr(e.message));
  useEffect(() => void load(), []);
  const post = async (path: string, body?: object) => {
    setErr(null);
    setBusy(true);
    try {
      setServers((await api<Data>(path, 'POST', body)).servers);
    } catch (e) {
      setErr((e as Error).message);
      void load();
    }
    setBusy(false);
  };
  const accept = (s: ServerDrift, i: DriftItem) => {
    if (i.accept === 'record') return void post('/api/adoption/drift/accept', { server: s.server, project: i.project, id: i.id, at: s.at });
    if (i.accept === 'repin') return setJob({ item: i, restore: false });
    if (!draft.servers.find((x) => x.id === s.server)?.adopted?.some((a) => a.project === i.project)) return setErr(t.notInDraft);
    void change(replaceAdopted(draft, s.server, i.entry!), t.draftConfirm(i.project!));
  };
  const close = () => { setJob(null); void post('/api/adoption/drift/check'); };
  return (
    <section>
      <h4>{t.title}</h4>
      <p><small>{t.intro}</small></p>
      <p><button disabled={busy || job !== null} onClick={() => void post('/api/adoption/drift/check')}>{busy ? t.checking : t.check}</button></p>
      {err && <p role="alert">{err}</p>}
      {job && (job.item.id.startsWith('env:')
        ? <AdoptedEnv key={job.item.id} stack={job.item.stack!} restore={[job.item.id.slice(4)]} onClose={close} />
        : <Flow key={`${job.item.stack}${job.restore}`} job={{ kind: 'pin', ...job.item.pin!, stack: job.item.stack!, restore: job.restore }} onClose={close} />)}
      {servers?.map((s) => (
        <div key={s.server}>
          <strong>{s.server}</strong> <small>{s.at ? `(${t.asOf(when(s.at))})` : t.never}</small>
          {s.error && <p role="alert">{t.failed(when(s.error.at), s.error.message)}</p>}
          {s.items.length > 0 ? (
            <ul>
              {s.items.map((i) => (
                <li key={`${i.project}/${i.id}`}>{i.project && `${i.project}: `}{i.text}{' '}
                  {i.accept && <button disabled={busy || job !== null} onClick={() => accept(s, i)}>{t.accept}</button>}{' '}
                  {i.restore === 'plan' ? <Link href="/plan">{t.toPlan}</Link> : i.restore && <button disabled={busy || job !== null} onClick={() => setJob({ item: i, restore: true })}>{t.restore}</button>}
                  {!i.accept && !i.restore && <small>({t.noAction})</small>}
                </li>
              ))}
            </ul>
          ) : s.at && !s.error && <p>{t.none}</p>}
          {s.risks.length > 0 && <><small>{t.risks}:</small><ul>{s.risks.map((r) => <li key={r}>{r}</li>)}</ul></>}
        </div>
      ))}
    </section>
  );
}
