// Серверы: полоса со всеми серверами сверху, под ней страница открытого. Настройки берутся из черновика и видны, даже если Komodo не ответил.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@mantine/core';
import { api } from './api.ts';
import { useSharedDraft } from './draft.tsx';
import { roleTitles, serverHref, type Incident } from './lib.ts';
import { dropForms, Link, mayLeave, navigate, PLAN } from './nav.tsx';
import { mapServers, type Check } from './overview.ts';
import { AddServerWizard, type WizardEnd } from './server/AddServerWizard.tsx';
import { ServerPage } from './server/ServerPage.tsx';
import { mergeServers, pickServer, serverState, unreachable, type ServerRow } from './server/state.ts';
import { text } from './text.ts';
import { Empty, Ic, Loading, LoadError, Notice, Page, Status } from './ui/ui.tsx';
import c from './server/server.module.css';

const t = text.server;
interface Live { checks: Check[] | null; incidents: Incident[]; error: string | null }

export function Servers({ name }: { name?: string }) {
  const d = useSharedDraft();
  // undefined: ещё читаю, null: Komodo не ответил ни разу
  const [rows, setRows] = useState<ServerRow[] | null>();
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Live>();
  // мастер открыт; waiting: команда выдана, ждём сервер; id: он подключился, выбираются сервисы
  const [wizard, setWizard] = useState<{ waiting?: boolean; id?: string } | null>(null);
  const [ended, setEnded] = useState<WizardEnd | null>(null);
  const waiting = !!wizard?.waiting;
  const reading = useRef(0);
  /** null: список не прочитан. */
  const load = useCallback(async () => {
    reading.current++;
    try {
      const r = await api<ServerRow[]>('/api/servers');
      setRows(r);
      setError(null);
      return r;
    } catch (e) {
      setRows(unreachable);
      setError((e as Error).message);
      return null;
    } finally {
      reading.current--;
    }
  }, []);
  const loadLive = useCallback(() => Promise.all([api<{ checks: Check[] }>('/api/monitoring/state'), api<Incident[]>('/api/incidents?state=open')])
    .then(([m, incidents]) => setLive({ checks: m.checks, incidents, error: null }), (e: Error) => setLive({ checks: null, incidents: [], error: e.message })), []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!reading.current) void load(); }, waiting ? 3000 : 10_000);
    return () => clearInterval(timer);
  }, [load, d.applied, waiting]);
  useEffect(() => {
    void loadLive();
    const timer = setInterval(() => void loadLive(), 30_000);
    return () => clearInterval(timer);
  }, [loadLive, d.applied]);

  const title = useMemo(() => roleTitles(d.modules), [d.modules]);
  const maps = useMemo(() => (d.applied ? mapServers(d.applied, rows ?? null, live?.checks ?? null, live?.incidents ?? [], title) : []), [d.applied, rows, live, title]);
  const listed = d.topology && mergeServers(rows ?? null, d.topology, d.applied);
  const states = listed?.map((r) => ({ ...r, state: serverState(r, maps.find((m) => m.id === r.name), live?.incidents) }));
  // без имени в адресе сервер выбирается один раз: при обновлении данных страница не перескакивает на другой, пока он есть в списке
  const [picked, setPicked] = useState<string | null>(null);
  const ready = rows !== undefined && live !== undefined && !!states;
  useEffect(() => {
    if (!name && ready && !states.some((s) => s.name === picked)) setPicked(pickServer(states.map((s) => ({ ...s, attention: s.state.kind === 'fail' || s.state.kind === 'warn' }))));
  }, [name, ready, picked, states]);

  // сервер убрали: страница открывает другой; пока открыт план, на ней виден его итог
  const [gone, setGone] = useState<{ id: string; disconnected: boolean } | null>(null);
  const last = useRef<string>(undefined);
  useEffect(() => {
    if (!name || !ready) return;
    if (states.some((s) => s.name === name)) { last.current = name; return; }
    if (last.current !== name || error || location.pathname === PLAN) return;
    last.current = undefined;
    navigate('/servers');
  });

  // мастер закончился: открывается страница его сервера, и уже над ней план
  const { openPlan } = d;
  /** false: человек остался. Спрашивается один раз и до любых изменений: и о введённом в мастере, и о форме экрана под ним. */
  const leave = async (end: WizardEnd) => {
    if (wizard?.id || end.id !== name) {
      if (!(await mayLeave())) return false;
      dropForms();
    }
    if (end.draft) {
      d.setTopology(end.draft);
      d.run.seen(); // итог прошлого применения не должен выглядеть итогом этого; неизвестный исход остаётся
    }
    setWizard(null);
    setEnded(end);
    navigate(serverHref(end.id));
    return true;
  };
  useEffect(() => {
    if (!ended || name !== ended.id) return;
    setEnded(null);
    if (ended.draft) openPlan();
  }, [ended, name, openPlan]);

  if (d.error) return <Page title={text.nav.servers}><LoadError onRetry={() => void d.reload()}>{d.error}</LoadError></Page>;
  if (!d.topology || !states) return <Page title={text.nav.servers}><Loading /></Page>;
  const shown = name ?? picked;
  const open = states.find((s) => s.name === shown);
  const summary = (id: string) => d.topology!.servers.find((s) => s.id === id)?.roles.filter((r) => r !== 'ingress').map((r) => title(r)).join(', ') || t.noServices;

  return (
    <div className={c.screen}>
      <nav className={c.strip} aria-label={t.strip}>
        {states.map((s) => (
          <Link key={s.name} href={serverHref(s.name)} current={s.name === shown} className={c.tile}>
            <strong title={s.name}>{s.name}</strong>
            <span className={c.tileHead}><Status kind={s.state.kind}>{s.state.label}</Status><span className={c.tileText} title={summary(s.name)}>{summary(s.name)}</span></span>
          </Link>
        ))}
        <Button className={c.tileAdd} leftSection={<Ic name="add" />} onClick={() => setWizard({})}>{text.servers.add}</Button>
      </nav>
      {error && <LoadError onRetry={() => void load()}>{t.listFailed} {error}</LoadError>}
      {live?.error && !error && <LoadError onRetry={() => void loadLive()}>{t.checksFailed}: {live.error}</LoadError>}
      {gone && <Notice kind="ok" title={t.drop.done(gone.id)} action={<Button onClick={() => setGone(null)}>{text.plan.close}</Button>}>{gone.disconnected && t.drop.doneHint}</Notice>}
      {/* пока открыт мастер, новый сервер читает только он: параллельные чтения обрывают друг друга */}
      {open ? open.name !== wizard?.id && (
        <ServerPage key={open.name} row={open} info={rows?.find((r) => r.name === open.name)} map={maps.find((m) => m.id === open.name)} incidents={live?.incidents} found={ended?.id === open.name ? ended.found : undefined}
          inKomodo={error || !rows ? null : rows.some((r) => r.name === open.name)} onStale={() => void load()} onGone={(id, disconnected) => { setGone({ id, disconnected }); void load(); }} />
      )
        : !ready ? <Loading />
          : name ? <Page title={error ? t.maybeName(name) : t.unknownName(name)}><Empty>{error ? t.maybeHint : t.unknownHint}</Empty></Page>
            : states.length === 0 && <Page title={t.noServers}><Empty>{t.noServersHint}</Empty></Page>}
      {wizard && (
        <AddServerWizard id={wizard.id} rows={rows} listError={error} onRead={load} onClose={() => setWizard(null)} onEnd={leave} onWaiting={() => setWizard({ waiting: true })} onConnected={(id) => setWizard({ id })} />
      )}
    </div>
  );
}
