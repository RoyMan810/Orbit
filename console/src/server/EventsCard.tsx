// События одного сервера или всех: инциденты, копии и записи журнала, где он назван.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { roleTitles, when, type BackupsData, type Incident } from '../lib.ts';
import { Link } from '../nav.tsx';
import { text } from '../text.ts';
import { Hint, Loading, LoadError, Status } from '../ui/ui.tsx';
import { Panel } from './Panel.tsx';
import { serverEvents, type EventSources } from './state.ts';
import c from './server.module.css';

const t = text.server.events;
const SHOWN = 10;

/** Без id: события всех серверов. at: когда экран перечитал своё: события перечитываются вместе с ним и только тогда. open: открытые инциденты, их страница уже опрашивает. Остальное перечитывается, когда их список или применённое сменились. */
export function EventsCard({ id, open, at }: { id?: string; open: Incident[] | undefined; at?: Date }) {
  const { modules, applied } = useSharedDraft();
  const [data, setData] = useState<EventSources>();
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(async () => {
    const [closed, backups, journal] = await Promise.allSettled([
      api<Incident[]>('/api/incidents?state=closed&limit=500'), api<BackupsData>('/api/backups'), api<{ revisions: EventSources['revisions'] }>('/api/journal'),
    ]);
    const failed = [closed, backups, journal].find((r) => r.status === 'rejected');
    setErr(failed ? (failed.reason as Error).message : null);
    setData((old) => ({
      incidents: closed.status === 'fulfilled' ? closed.value : old?.incidents ?? [],
      backups: backups.status === 'fulfilled' ? backups.value.servers.filter((x) => id === undefined || x.server === id).flatMap((x) => x.backups) : old?.backups ?? [],
      revisions: journal.status === 'fulfilled' ? journal.value.revisions : old?.revisions ?? [],
    }));
  }, [id]);
  const opened = at ? undefined : open?.map((i) => i.id).join();
  const live = at ? undefined : applied;
  useEffect(() => void load(), [load, opened, live, at]);
  const events = data && serverEvents(id, { ...data, incidents: [...(open ?? []), ...data.incidents] }, roleTitles(modules)).slice(0, SHOWN);
  return (
    <Panel title={t.title}>
      {err && <LoadError onRetry={() => void load()}>{t.partial}: {err}</LoadError>}
      {!events ? <Loading /> : events.length === 0 ? !err && <Hint>{t.none}</Hint> : (
        <ul className={c.list}>
          {events.map((e) => <li key={e.key}><span>{e.href ? <Link href={e.href}>{e.text}</Link> : e.text}<br /><Hint>{when(e.at)}</Hint></span><Status kind={e.status.kind}>{e.status.label}</Status></li>)}
        </ul>
      )}
    </Panel>
  );
}
