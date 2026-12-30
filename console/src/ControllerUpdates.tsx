import { useCallback, useEffect, useState } from 'react';
import { Button, Checkbox, FileInput, Select, Table } from '@mantine/core';
import { api, ApiError, useAction } from './api.ts';
import { canPlanController, fmtBytes, isImageFile, needsUnsignedOk, orbitReleaseView, updateOutcome, watchStep, when, type OrbitKind, type OrbitState, type UpdateWatch } from './lib.ts';
import { Danger, Panel, Upload } from './Operation.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Facts, Hint, Ic, IconButton, Loading, LoadError, Notice, Row, Section, Stack, Status, type StatusKind } from './ui/ui.tsx';
import c from './Operation.module.css';
import p from './Plan.module.css';

const t = text.updates.ctl;

interface CtlImage { id: string; tag: string; image_id: string; version: string; bytes: number; loaded_at: string; sha256?: string; signed?: boolean; signature_note?: string | null }
interface HostImage { id: string; name: string; version: string | null; bytes: number; created: string; keep: 'running' | 'previous' | 'newer' | 'unknown' | null }
interface CtlStep { step: string; ok: boolean; error?: string; rolled_back?: boolean; note?: string }
interface CtlState {
  komodo: { current: string | null; current_error: string | null; available: string | null; verified: boolean; compatible: boolean; checked_at: string | null; error: string | null; status: 'current' | 'update_available' | 'unknown' };
  orbit: OrbitState;
  images: CtlImage[]; running: boolean; procedure_id: number | null;
  last: { at: string; state: 'ok' | 'failed' | 'unknown'; error: string | null; steps: CtlStep[]; komodo: string | null; orbit: string | null; procedure_id: number } | null;
  servers: { name: string; state: string | null; version: string | null; behind: boolean | null }[];
  servers_error: string | null;
}
interface CtlPlan { komodo: { from: string; to: { tag: string }; verified: boolean } | null; orbit: { to: { tag: string; version: string }; signed: boolean; compose_diff: string[] } | null; window_minutes: number; steps: { id: string; summary: string; dangerous: boolean }[]; hash: string }

/** Образы Orbit на диске контроллера: читаются с хоста по кнопке, удаляются все старые сразу. */
function HostImages({ disabled, onChanged }: { disabled: boolean; onChanged: () => void }) {
  const h = t.host;
  const [images, setImages] = useState<HostImage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'warn' | 'fail' | 'unknown'; text: string } | null>(null);
  const old = images?.filter((i) => i.keep === null) ?? [];
  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try { await f(); } catch (e) { setNote({ kind: 'fail', text: (e as Error).message }); }
    setBusy(false);
  };
  const load = async () => setImages((await api<{ images: HostImage[] }>('/api/updates/controller/host-images')).images);
  const remove = async () => {
    if (!(await ask({ ...h.ask(old.length, fmtBytes(old.reduce((n, i) => n + i.bytes, 0))), danger: true }))) return;
    await act(async () => {
      let r: { removed: string[]; left: string[] };
      try {
        r = await api('/api/updates/controller/host-images/remove', 'POST', { ids: old.map((i) => i.id) });
      } catch (e) {
        setImages(null); // список мог измениться: показывать прежний нельзя
        if (updateOutcome(e instanceof ApiError ? e.status : undefined, e instanceof ApiError ? e.body.error : undefined) === 'refused') throw e;
        setNote({ kind: 'unknown', text: h.lost });
        return;
      }
      setNote(r.left.length ? { kind: 'warn', text: h.left(r.removed.length, r.left) } : { kind: 'ok', text: h.removed(r.removed.length) });
      onChanged();
      setImages(null); // прежний список уже неверен, даже если новый не загрузится
      await load().catch(() => undefined);
    });
  };
  return (
    <div className={c.sub}>
      <h3>{h.title}</h3>
      <p><Hint>{h.hint}</Hint></p>
      {note && <Notice kind={note.kind}>{note.text}</Notice>}
      {busy && <Loading />}
      {images && (
        <Table className={c.copies}>
          <Table.Thead><Table.Tr>{Object.values(h.cols).map((x) => <Table.Th key={x}>{x}</Table.Th>)}</Table.Tr></Table.Thead>
          <Table.Tbody>
            {images.map((i) => (
              <Table.Tr key={i.id}>
                <Table.Td>{i.version ?? t.unknown}</Table.Td><Table.Td><code>{i.name}</code></Table.Td><Table.Td>{fmtBytes(i.bytes)}</Table.Td>
                <Table.Td>{i.keep ? <Status kind={i.keep === 'unknown' ? 'unknown' : 'ok'}>{h.keep[i.keep]}</Status> : h.old}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Row>
        <Button leftSection={<Ic name="refresh" />} disabled={busy} onClick={() => void act(load)}>{images ? h.reload : h.show}</Button>
        {old.length > 0 && <Button color="fail" leftSection={<Ic name="remove" />} disabled={busy || disabled} onClick={() => void remove()}>{h.remove(old.length)}</Button>}
      </Row>
    </div>
  );
}

/** Подпись файла образа у контроллера без интернета: SHA256SUMS и SHA256SUMS.sig из релиза. */
function Signature({ image, disabled, onDone }: { image: CtlImage; disabled: boolean; onDone: () => void }) {
  const [sums, setSums] = useState<File | null>(null);
  const [sig, setSig] = useState<File | null>(null);
  const { busy, message, run } = useAction();
  const send = () => run(async () => {
    const signature = btoa(String.fromCharCode(...new Uint8Array(await sig!.arrayBuffer())));
    await api(`/api/updates/controller/orbit-image/${image.id}/signature`, 'POST', { sha256sums: await sums!.text(), signature });
    onDone();
    return t.signatureOk;
  });
  const off = disabled || busy;
  return (
    <details className={c.sign}>
      <summary>{t.signatureFor(image.tag)}</summary>
      <form onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <FileInput w={220} label={t.sums} placeholder={t.pickFile} value={sums} onChange={setSums} disabled={off} />
        <FileInput w={220} label={t.sig} placeholder={t.pickFile} accept=".sig" value={sig} onChange={setSig} disabled={off} />
        <Button type="submit" leftSection={<Ic name="check" />} loading={busy} disabled={off || !sums || !sig}>{t.checkSignature}</Button>
      </form>
      {message && <Notice kind={message.error ? 'fail' : 'ok'}>{message.text}</Notice>}
    </details>
  );
}

const KOMODO: Record<CtlState['komodo']['status'], StatusKind> = { current: 'ok', update_available: 'warn', unknown: 'unknown' };
const RELEASE: Record<Exclude<OrbitKind, 'current'>, 'info' | 'warn' | 'unknown'> = { never: 'unknown', failed: 'unknown', unsigned: 'warn', available: 'info' };
type Err = { kind: 'fail' | 'warn' | 'unknown'; text: string };
const fail = (e: unknown): Err => ({ kind: 'fail', text: (e as Error).message });

/** Раздел «Контроллер»: версии, образы Orbit, план, ход (на время перезапуска Orbit связь теряется), серверы. */
export function ControllerUpdates({ revision }: { revision: number }) {
  const [s, setS] = useState<CtlState | null>(null);
  const [err, setErr] = useState<Err | null>(null);
  const [komodo, setKomodo] = useState(false);
  const [orbit, setOrbit] = useState('');
  const [unverifiedOk, setUnverifiedOk] = useState(false);
  const [unsignedOk, setUnsignedOk] = useState(false);
  // план вместе с запросом, по которому он построен: подтверждается ровно то, что показано
  const [planned, setPlanned] = useState<{ plan: CtlPlan; req: object } | null>(null);
  const [waiting, setWaiting] = useState<'release' | 'plan' | 'run' | null>(null);
  const [watching, setWatching] = useState<UpdateWatch | null>(null);
  const [relogin, setRelogin] = useState(false);
  const [lost, setLost] = useState(false);
  const [serversProc, setServersProc] = useState<number | null>(null);
  const load = useCallback(() => api<CtlState>('/api/updates/controller').then((r) => {
    setS(r); setLost(false);
    // идущее обновление (после перезагрузки страницы или потерянного ответа) тоже опрашивается
    if (r.running) setWatching((w) => w ?? { procedureId: r.procedure_id, after: r.last?.procedure_id ?? 0 });
  }, (e: Error) => setErr(fail(e))), []);
  useEffect(() => void load(), [load, revision]);

  // ход обновления: опрос состояния; обрыв связи = Orbit перезапускается, опрос продолжается; 401 = перезапустился, нужен вход
  useEffect(() => {
    if (watching === null) return;
    let stop = false;
    let watch = watching;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const res = await api<CtlState>('/api/updates/controller').then((state) => ({ state }), (e: Error) => ({ status: e instanceof ApiError ? e.status : undefined }));
      if (stop) return;
      if ('state' in res) setS(res.state);
      const step = watchStep(watch, res);
      if (step.next === 'done') { setWatching(null); setLost(false); return; }
      if (step.next === 'relogin') { setRelogin(true); return; }
      watch = step.watch;
      setLost(step.lost);
      timer = setTimeout(() => void tick(), 3000);
    };
    timer = setTimeout(() => void tick(), 3000);
    return () => { stop = true; clearTimeout(timer); };
  }, [watching]);

  /** true, если план получен. */
  const show = async (req: object): Promise<boolean> => {
    setErr(null);
    setWaiting('orbit_release' in req ? 'release' : 'plan');
    let ok = false;
    try {
      setPlanned({ plan: (await api<{ plan: CtlPlan }>('/api/updates/controller', 'POST', req)).plan, req });
      ok = true;
    } catch (e) {
      setPlanned(null);
      const refused = updateOutcome(e instanceof ApiError ? e.status : undefined, e instanceof ApiError ? e.body.error : undefined) === 'refused';
      setErr(refused ? fail(e) : { kind: 'unknown', text: t.planLost });
    }
    setWaiting(null);
    return ok;
  };
  const run = async () => {
    if (!planned) return;
    const { plan, req } = planned;
    setErr(null);
    setWaiting('run');
    try {
      const r = await api<{ procedure_id: number }>('/api/updates/controller', 'POST', { ...req, confirm: true, hash: plan.hash, confirm_dangerous: true });
      setPlanned(null);
      setWatching({ procedureId: r.procedure_id, after: 0 });
    } catch (e) {
      const body = e instanceof ApiError ? e.body : null;
      if (body?.error === 'plan_stale') { if (await show(req)) setErr({ kind: 'warn', text: t.stale }); }
      else if (updateOutcome(e instanceof ApiError ? e.status : undefined, body?.error) === 'refused') setErr(fail(e));
      else { setPlanned(null); await load(); setErr({ kind: 'unknown', text: t.outcomeUnknown }); }
    }
    setWaiting(null);
  };
  const del = async (i: CtlImage) => {
    if (!(await ask({ ...t.delAsk(i.tag), danger: true }))) return;
    try { await api(`/api/updates/controller/orbit-image/${i.id}`, 'DELETE'); } catch (e) { setErr(fail(e)); }
    void load();
  };
  const updateServers = async () => {
    setErr(null);
    try { setServersProc((await api<{ procedure_id: number }>('/api/updates/controller/servers', 'POST')).procedure_id); } catch (e) { setErr(fail(e)); }
  };

  if (!s) return <Section title={t.title}>{err ? <LoadError onRetry={() => { setErr(null); void load(); }}>{err.text}</LoadError> : <Loading />}</Section>;
  const busy = s.running || watching !== null;
  const plan = planned?.plan;
  const o = s.orbit;
  const release = orbitReleaseView(o);
  const image = s.images.find((i) => i.id === orbit);
  const k = s.komodo;
  const dangerous = plan?.steps.filter((x) => x.dangerous) ?? [];
  const needUnverified = komodo && !k.verified;
  const newKomodo = k.status === 'update_available' ? k.available : null;
  const canChoose = (newKomodo && k.compatible) || s.images.length > 0;
  const request = () => show({
    ...(komodo && k.available ? { komodo_tag: k.available } : {}), ...(image ? { orbit_image: image.id } : {}),
    ...(needUnverified && unverifiedOk ? { confirm_unverified: true } : {}), ...(needsUnsignedOk(image) && unsignedOk ? { confirm_unsigned: true } : {}),
  });
  return (
    <Section title={t.title} hint={t.intro}>
      {err && <Notice kind={err.kind}>{err.text}</Notice>}
      {waiting && <Loading>{waiting === 'release' ? t.preparingRelease : waiting === 'plan' ? t.preparing : t.starting}</Loading>}
      {busy && relogin && <Notice kind="warn" action={<Button leftSection={<Ic name="refresh" />} onClick={() => window.location.reload()}>{t.reload}</Button>}>{t.relogin}</Notice>}
      {busy && !relogin && <Loading>{lost ? t.restarting : t.running}{s.procedure_id !== null && <> (#{s.procedure_id})</>}</Loading>}
      {plan && !busy && (
        <Panel key={plan.hash} title={t.planTitle}>
          <p>{t.window(plan.window_minutes)}</p>
          <h3>{text.updates.planSteps}</h3>
          <ul className={p.steps}>
            {plan.steps.map((x) => <li key={x.id} className={p.step} data-danger={x.dangerous || undefined}><div>{x.summary}</div>{x.dangerous && <Status kind="danger">{text.plan.dangerous}</Status>}</li>)}
          </ul>
          {plan.orbit && (
            <>
              <h3>{t.release.title}</h3>
              <p><strong>{t.restart}</strong></p>
              {plan.orbit.compose_diff.length ? <>
                <p>{t.composeDiff}:</p>
                <ul className={c.list}>{plan.orbit.compose_diff.map((x) => <li key={x}><code>{x}</code></li>)}</ul>
              </> : <p>{t.noComposeDiff}</p>}
            </>
          )}
          <Danger title={t.danger} actions={<Row>
            <Button variant="filled" color="fail" disabled={waiting !== null} onClick={() => void run()}>{t.confirm}</Button>
            <Button disabled={waiting !== null} onClick={() => setPlanned(null)}>{text.updates.cancel}</Button>
          </Row>}>
            {plan.orbit && !plan.orbit.signed && <p><strong>{t.unsignedDanger}</strong></p>}
            {dangerous.length > 0 && <ul>{dangerous.map((x) => <li key={x.id}>{x.summary}</li>)}</ul>}
          </Danger>
        </Panel>
      )}

      <div className={c.sub}>
        <h3>{t.release.title}</h3>
        {release.kind === 'current' ? <p><Status kind="ok">{release.text}</Status></p> : (
          <Notice kind={RELEASE[release.kind]} title={release.text} action={release.offer && !busy && !planned && <Button leftSection={<Ic name="updates" />} disabled={waiting !== null} onClick={() => void show({ orbit_release: release.offer })}>{t.release.update(release.offer)}</Button>}>
            {o.available && <Row>
              {o.available.prerelease && <Status kind="warn">{t.release.prerelease}</Status>}
              <a className={c.link} href={o.available.url} target="_blank" rel="noreferrer">{t.release.notes}</a>
              {o.available.commit && <span>{t.release.commit}: <code>{o.available.commit.slice(0, 12)}</code></span>}
            </Row>}
          </Notice>
        )}
        <Facts items={[[t.current, o.version], [t.orbitCurrent, s.orbit.image ? <code>{s.orbit.image}</code> : <Status kind="unknown">{t.unknown}</Status>]]} />
        {o.checked_at && <Hint>{t.release.checkedAt(when(o.checked_at), !o.error)}</Hint>}
      </div>

      <div className={c.sub}>
        <h3>{t.komodo}</h3>
        <Facts items={[
          [t.current, k.current ?? <Status kind="unknown">{t.unknown}</Status>], [t.available, k.available ?? '—'],
          [text.updates.cols.verified, !k.checked_at ? '—' : <Status kind={k.verified ? 'ok' : 'warn'}>{k.verified ? text.updates.verifiedYes : text.updates.verifiedNo}</Status>],
          [text.updates.cols.status, <Status kind={KOMODO[k.status]}>{text.updates.status[k.status]}</Status>],
        ]} />
        {(k.error ?? k.current_error) && <Notice kind="unknown">{t.checkError((k.error ?? k.current_error)!)}</Notice>}
        {newKomodo && !k.compatible && !busy && !planned && <Notice kind="warn">{t.incompatible(newKomodo)}</Notice>}
      </div>

      <div className={c.sub}>
        <h3>{t.orbit}</h3>
        <p><Hint>{t.orbitHint}</Hint></p>
        {s.images.length === 0 ? <Empty>{t.noImages}</Empty> : (
          <Table className={c.copies}>
            <Table.Thead><Table.Tr>{Object.values(t.imageCols).map((h) => <Table.Th key={h}>{h}</Table.Th>)}<Table.Th ta="right">{text.updates.cols.actions}</Table.Th></Table.Tr></Table.Thead>
            <Table.Tbody>
              {s.images.map((i) => (
                <Table.Tr key={i.id}>
                  <Table.Td>{i.tag}</Table.Td><Table.Td>{i.version}</Table.Td><Table.Td>{fmtBytes(i.bytes)}</Table.Td>
                  <Table.Td>
                    <div className={c.wrap}><Status kind={i.signed ? 'ok' : 'warn'}>{i.signed ? t.signed : t.notSigned(i.signature_note ?? t.noSignature)}</Status></div>
                    {!i.signed && i.sha256 && <Signature image={i} disabled={busy} onDone={() => void load()} />}
                  </Table.Td>
                  <Table.Td><div className={c.actions}><IconButton icon="remove" color="fail" label={`${t.del}: ${i.tag}`} disabled={busy} onClick={() => void del(i)} /></div></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <Upload label={t.upload} accept=".tar,.tar.gz,.tgz,.gz" method="POST" url={() => '/api/updates/controller/orbit-image'} check={(f) => (isImageFile(f.name) ? null : t.badExtension)} texts={{ progress: t.uploading, processing: t.processing, done: t.uploaded, unknown: t.uploadUnknown }} onDone={() => void load()} />
      </div>

      <HostImages disabled={busy || waiting !== null} onChanged={() => void load()} />

      {!busy && !planned && canChoose && (
        <div className={c.sub}>
          <h3>{t.choose}</h3>
          <form onSubmit={(e) => { e.preventDefault(); void request(); }}>
            <Stack>
              {newKomodo && k.compatible && <Checkbox label={t.selectKomodo(newKomodo)} checked={komodo} onChange={(e) => { setKomodo(e.target.checked); setUnverifiedOk(false); }} />}
              {needUnverified && <Notice kind="warn" title={`${t.unverified}.`}><Checkbox label={t.confirmUnverified} checked={unverifiedOk} onChange={(e) => setUnverifiedOk(e.target.checked)} /></Notice>}
              {s.images.length > 0 && <Select label={t.selectOrbit} allowDeselect={false} value={orbit} onChange={(v) => { setOrbit(v ?? ''); setUnsignedOk(false); }} data={[{ value: '', label: t.none }, ...s.images.map((i) => ({ value: i.id, label: i.tag }))]} />}
              {needsUnsignedOk(image) && <Notice kind="warn"><Checkbox label={t.unsignedOk} checked={unsignedOk} onChange={(e) => setUnsignedOk(e.target.checked)} /></Notice>}
              <Button type="submit" leftSection={<Ic name="plan" />} disabled={waiting !== null || !canPlanController({ komodo, needUnverified, unverifiedOk, image, unsignedOk })}>{t.plan}</Button>
            </Stack>
          </form>
        </div>
      )}

      {s.last && (
        <div className={c.sub}>
          <h3>{t.last}</h3>
          <Row><Status kind={s.last.state === 'failed' ? 'fail' : s.last.state}>{t.res[s.last.state]}</Status><Hint>{when(s.last.at)}</Hint></Row>
          {s.last.error && <p>{s.last.error}</p>}
          <ul className={c.list}>{s.last.steps.map((x) => <li key={x.step}>{x.step}: {x.ok ? t.step.ok : `${t.step.failed}${x.rolled_back ? `, ${t.rolledBack}` : ''}`}{x.error ? `. ${x.error}` : ''}{x.note ? ` (${x.note})` : ''}</li>)}</ul>
        </div>
      )}

      <div className={c.sub}>
        <h3>{t.servers}</h3>
        <p><Hint>{t.serversHint}</Hint></p>
        {s.servers_error && <Notice kind="unknown">{t.serversUnknown(s.servers_error)}</Notice>}
        {s.servers.length > 0 && (
          <Table>
            <Table.Thead><Table.Tr>{Object.values(t.serverCols).map((h) => <Table.Th key={h}>{h}</Table.Th>)}</Table.Tr></Table.Thead>
            <Table.Tbody>
              {s.servers.map((x) => (
                <Table.Tr key={x.name}>
                  <Table.Td>{x.name}</Table.Td><Table.Td>{x.version ?? '—'}</Table.Td><Table.Td>{x.state ?? '—'}</Table.Td>
                  <Table.Td><Status kind={x.behind === null ? 'unknown' : x.behind ? 'warn' : 'ok'}>{x.behind === null ? t.unknown : x.behind ? t.behind : t.actual}</Status></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
        <div className={c.gap}><Button leftSection={<Ic name="updates" />} disabled={busy || serversProc !== null || !!s.servers_error || !s.servers.some((x) => x.behind)} onClick={() => void updateServers()}>{t.updateServers}</Button></div>
        {serversProc !== null && <Procedure id={serversProc} onDone={() => { setServersProc(null); void load(); }} />}
      </div>
    </Section>
  );
}
