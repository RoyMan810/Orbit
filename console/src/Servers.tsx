// Серверы: полоса со всеми серверами сверху, под ней страница открытого. Настройки берутся из черновика и видны, даже если Komodo не ответил.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Modal, TextInput } from '@mantine/core';
import { api } from './api.ts';
import { useSharedDraft } from './draft.tsx';
import { roleTitles, serverHref, type Incident } from './lib.ts';
import { Link, navigate, PLAN } from './nav.tsx';
import { mapServers, type Check } from './overview.ts';
import { ServerPage } from './server/ServerPage.tsx';
import { mergeServers, pickServer, serverState, unreachable, type ServerRow } from './server/state.ts';
import { text } from './text.ts';
import { CopyBlock, Empty, Hint, Ic, Loading, LoadError, Notice, Page, Row, Status } from './ui/ui.tsx';
import c from './server/server.module.css';

const t = text.server;
interface Live { checks: Check[] | null; incidents: Incident[]; error: string | null }

export function Servers({ name }: { name?: string }) {
  const d = useSharedDraft();
  // undefined: ещё читаю, null: Komodo не ответил ни разу
  const [rows, setRows] = useState<ServerRow[] | null>();
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Live>();
  const [adding, setAdding] = useState(false);
  const load = useCallback(() => api<ServerRow[]>('/api/servers').then((r) => { setRows(r); setError(null); }, (e: Error) => { setRows(unreachable); setError(e.message); }), []);
  const loadLive = useCallback(() => Promise.all([api<{ checks: Check[] }>('/api/monitoring/state'), api<Incident[]>('/api/incidents?state=open')])
    .then(([m, incidents]) => setLive({ checks: m.checks, incidents, error: null }), (e: Error) => setLive({ checks: null, incidents: [], error: e.message })), []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load, d.applied]);
  useEffect(() => {
    void loadLive();
    const timer = setInterval(() => void loadLive(), 30_000);
    return () => clearInterval(timer);
  }, [loadLive, d.applied]);

  const title = useMemo(() => roleTitles(d.modules), [d.modules]);
  const maps = useMemo(() => (d.applied ? mapServers(d.applied, rows ?? null, live?.checks ?? null, live?.incidents ?? [], title) : []), [d.applied, rows, live, title]);
  const listed = d.topology && mergeServers(rows ?? null, d.topology, d.applied);
  const states = listed?.map((r) => ({ ...r, state: serverState(r, maps.find((m) => m.id === r.name)) }));
  // без имени в адресе сервер выбирается один раз: при обновлении данных страница не перескакивает на другой, пока он есть в списке
  const [picked, setPicked] = useState<string | null>(null);
  const ready = rows !== undefined && live !== undefined && !!states;
  useEffect(() => {
    if (!name && ready && !states.some((s) => s.name === picked)) setPicked(pickServer(states.map((s) => ({ ...s, attention: s.state.kind === 'fail' || s.state.kind === 'warn' }))));
  }, [name, ready, picked, states]);

  // сервер убрали: страница открывает другой; пока открыт план, на ней виден его итог
  const [gone, setGone] = useState<string | null>(null);
  const last = useRef<string>(undefined);
  useEffect(() => {
    if (!name || !ready) return;
    if (states.some((s) => s.name === name)) { last.current = name; return; }
    if (last.current !== name || error || location.pathname === PLAN) return;
    last.current = undefined;
    navigate('/servers');
  });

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
        <Button className={c.tileAdd} leftSection={<Ic name="add" />} onClick={() => setAdding(true)}>{text.servers.add}</Button>
      </nav>
      {error && <LoadError onRetry={() => void load()}>{t.listFailed} {error}</LoadError>}
      {live?.error && !error && <LoadError onRetry={() => void loadLive()}>{t.checksFailed}: {live.error}</LoadError>}
      {gone && <Notice kind="ok" title={t.drop.done(gone)} action={<Button onClick={() => setGone(null)}>{text.plan.close}</Button>}>{t.drop.doneHint}</Notice>}
      {open ? (
        <ServerPage key={open.name} row={open} info={rows?.find((r) => r.name === open.name)} map={maps.find((m) => m.id === open.name)} incidents={live?.incidents}
          inKomodo={error || !rows ? null : rows.some((r) => r.name === open.name)} onStale={() => void load()} onGone={(id) => { setGone(id); void load(); }} />
      )
        : !ready ? <Loading />
          : name ? <Page title={error ? t.maybeName(name) : t.unknownName(name)}><Empty>{error ? t.maybeHint : t.unknownHint}</Empty></Page>
            : states.length === 0 && <Page title={t.noServers}><Empty>{t.noServersHint}</Empty></Page>}
      <Modal opened={adding} onClose={() => setAdding(false)} title={text.servers.add} closeButtonProps={{ 'aria-label': text.ui.dialog.close }} transitionProps={{ duration: 0 }}>
        <Connect />
      </Modal>
    </div>
  );
}

/** Команда подключения нового сервера. */
function Connect() {
  const x = text.servers;
  const [name, setName] = useState('');
  const [added, setAdded] = useState<{ command: string; expiresAt: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setError(null);
    setBusy(true);
    try {
      setAdded(await api<{ command: string; expiresAt: number }>('/api/servers', 'POST', { name }));
      setName('');
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <>
      <Hint>{x.addHint}</Hint>
      <form onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <TextInput my="sm" data-autofocus label={x.name} description={x.nameHint} value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?" title={x.nameHint} autoComplete="off" required />
        <Row><Button type="submit" variant="filled" leftSection={<Ic name="add" />} loading={busy}>{x.getCommand}</Button></Row>
      </form>
      {error && <Notice kind="fail" title={x.addFailed}>{error}</Notice>}
      {added && (
        <Notice kind="info" title={x.commandTitle(new Date(added.expiresAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }))}>
          <strong>{x.commandSecret}</strong> {t.commandAppears}
          <CopyBlock value={added.command} copyLabel={x.copyCommand} />
          {x.commandOther} <code>/etc/komodo/*.orbit-old</code>.
        </Notice>
      )}
    </>
  );
}
