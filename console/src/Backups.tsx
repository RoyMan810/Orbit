import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Checkbox, NumberInput, Select, Table, TextInput } from '@mantine/core';
import { api, ApiError, lostRun, usePoll } from './api.ts';
import { useSharedDraft } from './draft.tsx';
import { FieldIssues } from './Issues.tsx';
import { fmtBytes, missingTables, numOrUndef, omit, patchBackups, when, type BackupCopy, type BackupsData, type BackupsDefaults, type TModule, type Topology, type TransferItem } from './lib.ts';
import { Link } from './nav.tsx';
import { Danger, Panel, Upload } from './Operation.tsx';
import { Procedure } from './Procedure.tsx';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { Empty, Facts, Hint, Ic, IconButton, Loading, LoadError, Notice, Page, Row, Section, Stack, Status, type StatusKind } from './ui/ui.tsx';
import c from './Operation.module.css';

const t = text.backups;

interface RestorePlan { file: string; source_server: string | null; target: string; transfer: boolean; roles: string[]; stop: string[]; replaced: { postgres: string[]; volumes: string[] }; files_compared: string[]; files_replaced: string[]; hash: string; pre_restore: string; warnings: string[]; steps: string[] }

/** Восстановление: план -> опасное подтверждение -> ход. Для копии сервера (kind=backups) и файла в Orbit (kind=transfers). */
function Restore({ kind, id, file, servers, initial, onStarted, onClose }: { kind: 'backups' | 'transfers'; id: number; file: string; servers: string[]; initial: string; onStarted: () => void; onClose: () => void }) {
  const [target, setTarget] = useState(initial);
  const [skip, setSkip] = useState(false);
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [proc, setProc] = useState<number | null>(null);
  const [unsure, setUnsure] = useState<string | null>(null);
  const body = (extra: object) => ({ ...(target ? { server: target } : {}), ...(skip ? { skip_pre_restore: true } : {}), ...extra });
  const send = async (fn: () => Promise<void>) => {
    setErr(null);
    setUnsure(null);
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };
  const load = async () => setPlan((await api<{ plan: RestorePlan }>(`/api/${kind}/${id}/restore`, 'POST', body({}))).plan);
  const show = () => {
    setPlan(null);
    return send(load);
  };
  const run = () => send(async () => {
    try {
      setProc((await api<{ procedure_id: number }>(`/api/${kind}/${id}/restore`, 'POST', body({ confirm: true, confirm_dangerous: true, hash: plan?.hash }))).procedure_id);
    } catch (e) {
      if (e instanceof ApiError && e.body.error === 'plan_stale') {
        setPlan(null);
        await load();
        return setErr(text.updates.planStale);
      }
      const lost = await lostRun(e, 'backup.restore');
      if (!lost) throw e;
      setUnsure(text.proc.lostStart(lost.id !== null));
      if (lost.id !== null) setProc(lost.id);
      else setPlan(null);
    }
    onStarted();
  });
  const list = (label: string, items: string[]): [string, string][] => (items.length ? [[label, items.join(', ')]] : []);
  return (
    <Panel title={t.restoreTitle(file)} actions={<Button onClick={onClose}>{t.close}</Button>}>
      <form onSubmit={(e) => { e.preventDefault(); void show(); }}>
        <Stack>
          <Select label={t.target} description={t.targetHint} value={target || null} placeholder={text.topology.pickServer} allowDeselect={kind === 'transfers'} disabled={proc !== null || busy} data={servers} onChange={(v) => { setTarget(v ?? ''); setPlan(null); }} />
          <Checkbox label={t.skipPre} checked={skip} disabled={proc !== null || busy} onChange={(e) => { setSkip(e.target.checked); setPlan(null); }} />
          {proc === null && !plan && <Button type="submit" variant="filled" leftSection={<Ic name="plan" />} loading={busy} disabled={!target}>{t.showPlan}</Button>}
        </Stack>
      </form>
      {err && <Notice kind={err === text.updates.planStale ? 'warn' : 'fail'}>{err}</Notice>}
      {unsure && <Notice kind="unknown">{unsure}</Notice>}
      {plan && proc === null && (
        <>
          <Facts items={[
            [t.target, plan.target], ...(plan.transfer ? [[t.transferLabel, t.transfer] as [string, string]] : []), [t.roles, plan.roles.join(', ')],
            ...list(t.stop, plan.stop), ...list(t.postgres, plan.replaced.postgres), ...list(t.volumes, plan.replaced.volumes), ...list(t.filesReplaced, plan.files_replaced), ...list(t.compared, plan.files_compared),
            [t.pre, plan.pre_restore === 'skip' ? t.skipPre : t.preRestore],
          ]} />
          {plan.warnings.length > 0 && <Notice kind="warn" title={text.warning}><ul>{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></Notice>}
          <h3>{t.planSteps}</h3>
          <ol className={c.steps}>{plan.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          <Danger title={t.dangerTitle} actions={<Button variant="filled" color="fail" loading={busy} onClick={() => void run()}>{t.dangerOk}</Button>} />
        </>
      )}
      {proc !== null && <Procedure id={proc} />}
    </Panel>
  );
}

const TELEGRAM: Record<string, StatusKind> = { sent: 'ok', failed: 'fail', disabled: 'disabled' };
const VERIFY: Record<BackupCopy['verify'], StatusKind> = { ok: 'ok', failed: 'fail', stale: 'stale', never: 'unknown' };
const tgLabel = (s: string | null) => (s === 'sent' || s === 'failed' || s === 'disabled' ? t.telegram[s] : t.telegram.none);

const KEEP = ['daily', 'weekly', 'monthly', 'pre_update'] as const;
// пояснения под полями: они разной длины, а поля в ряду стоят на одной линии
const AFTER: ('label' | 'input' | 'description' | 'error')[] = ['label', 'input', 'description', 'error'];

/** Редактор topology.backups в черновике; пустое поле = умолчание сервера (ключ удаляется). */
function PolicyEditor({ defaults }: { defaults: BackupsDefaults }) {
  const d = useSharedDraft();
  const top = d.topology;
  if (d.error) return <Section title={t.editor}><LoadError onRetry={() => void d.reload()}>{d.error}</LoadError></Section>;
  if (!top) return <Section title={t.editor}><Loading /></Section>;
  const b = top.backups ?? {};
  const edit = d.setTopology;
  return (
    <>
      <Section title={t.editor} hint={t.editorHint}>
        <div className={c.fields}>
          <div>
            <TextInput label={t.schedule} inputWrapperOrder={AFTER} description={t.scheduleHint(defaults.schedule)} value={b.schedule ?? ''} onChange={(e) => edit(patchBackups(top, { schedule: e.target.value }))} />
            <FieldIssues issues={d.issues} path="backups.schedule" />
          </div>
          <div>
            <TextInput label={t.dir} inputWrapperOrder={AFTER} description={t.byDefault(defaults.local_dir)} value={b.local_dir ?? ''} onChange={(e) => edit(patchBackups(top, { local_dir: e.target.value }))} />
            <FieldIssues issues={d.issues} path="backups.local_dir" />
          </div>
          <div>
            <Select label={t.telegramLabel} allowDeselect={false} value={b.telegram === undefined ? '' : String(b.telegram)} onChange={(v) => edit(patchBackups(top, { telegram: !v ? undefined : v === 'true' }))}
              data={[{ value: '', label: t.telegramDefault }, { value: 'true', label: t.telegramOn }, { value: 'false', label: t.telegramOff }]} />
            <FieldIssues issues={d.issues} path="backups.telegram" />
          </div>
        </div>
        <div className={c.sub}>
          <h3>{t.keep}</h3>
          <div className={c.keep}>
            {KEEP.map((k) => (
              <NumberInput key={k} w={180} min={1} label={t.keepLabels[k]} inputWrapperOrder={AFTER} description={t.byDefault(defaults.retention[k])} value={b.retention?.[k] ?? ''}
                onChange={(v) => edit(patchBackups(top, { retention: { ...b.retention, [k]: numOrUndef(String(v)) } }))} />
            ))}
          </div>
          <FieldIssues issues={d.issues} path="backups.retention" deep />
        </div>
      </Section>
    </>
  );
}

/** «Делать бэкапы»: модуль, чью роль Orbit ставит на серверы с данными (placement has-backup). */
function Enable() {
  const d = useSharedDraft();
  // пока вопрос открыт, черновик может измениться
  const now = useRef(d);
  useEffect(() => { now.current = d; });
  const off = useRef<TModule>(undefined); // выключенный до сохранения: возврат галочки возвращает его правки
  useEffect(() => { off.current = undefined; }, [d.saved]);
  const m = d.modules.find((x) => x.roles.some((r) => r.placement === 'has-backup'));
  if (!d.topology || !m) return null;
  const on = !!d.topology.modules[m.id];
  const set = async (next: boolean) => {
    if (!next && !(await ask({ ...t.offAsk, danger: true }))) return;
    const { topology, applied, saved, setTopology } = now.current;
    if (!topology) return;
    if (!next) off.current = topology.modules[m.id];
    const modules = next ? { ...topology.modules, [m.id]: off.current ?? applied?.modules[m.id] ?? saved?.modules[m.id] ?? {} } : omit(topology.modules, m.id) as Record<string, TModule>;
    setTopology({ ...topology, modules } as Topology);
  };
  return (
    <div className={c.enable}>
      <Checkbox label={t.enable} description={t.enableHint} checked={on} onChange={(e) => void set(e.target.checked)} />
      <FieldIssues issues={d.issues} path={`modules.${m.id}`} deep />
    </div>
  );
}

type Source = 'copies' | 'warns' | 'transfers';

export function Backups() {
  const [data, setData] = useState<BackupsData | null>(null);
  const [warns, setWarns] = useState<{ code: string; message: string }[]>([]);
  const [transfers, setTransfers] = useState<TransferItem[] | null>(null);
  // сбой загрузки у каждого списка свой: незагруженное не выдаётся за пустое
  const [failed, setFailed] = useState<Partial<Record<Source, string>>>({});
  const [err, setErr] = useState<string | null>(null);
  const [proc, setProc] = useState<number | null>(null);
  const [unsure, setUnsure] = useState<string | null>(null);
  const [restore, setRestore] = useState<{ kind: 'backups' | 'transfers'; id: number; file: string; server: string } | null>(null);
  const load = useCallback(() => {
    const get = <T,>(key: Source, url: string, set: (v: T) => void) => {
      const mark = (e?: string) => setFailed((f) => ({ ...f, [key]: e }));
      api<T>(url).then((v) => { set(v); mark(); }, (e: Error) => mark(e.message));
    };
    get<BackupsData>('copies', '/api/backups', setData);
    get<{ warnings: { code: string; message: string }[] }>('warns', '/api/backups/warnings', (w) => setWarns(w.warnings));
    get<{ transfers: TransferItem[] }>('transfers', '/api/transfers', (r) => setTransfers(r.transfers));
  }, []);
  useEffect(() => void load(), [load]);
  usePoll(!!data?.servers.some((s) => s.running), load);

  const act = async (fn: () => Promise<unknown>) => {
    setErr(null);
    setUnsure(null);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    load();
  };
  const start = (kind: 'run' | 'verify' | 'fetch', url: string, body: object) => act(async () => {
    try {
      setProc((await api<{ procedure_id: number }>(url, 'POST', body)).procedure_id);
    } catch (e) {
      const lost = await lostRun(e, `backup.${kind}`);
      if (!lost) throw e;
      setUnsure(text.proc.lostStart(lost.id !== null));
      if (lost.id !== null) setProc(lost.id);
    }
  });
  const remove = (b: BackupCopy, force: boolean) => act(async () => {
    if (!(await ask({ ...(force ? t.recordAsk(b.file, false) : t.removeAsk(b.file, b.telegram_status === 'sent')), danger: true }))) return;
    try {
      await api(`/api/backups/${b.id}${force ? '?force=1' : ''}`, 'DELETE');
    } catch (e) {
      // файла нет на сервере: предлагаем убрать только запись
      if (!(e instanceof ApiError && e.body.error === 'file_missing')) throw e;
      if (await ask({ ...t.recordAsk(b.file, true), danger: true })) await api(`/api/backups/${b.id}?force=1`, 'DELETE');
    }
  });
  const removeTransfer = async (x: TransferItem) => {
    if (await ask({ ...t.removeTransferAsk(x.file), danger: true })) void act(() => api(`/api/transfers/${x.id}`, 'DELETE'));
  };
  const download = (id: number) => act(async () => {
    const r = await api<{ url: string }>(`/api/transfers/${id}/link`, 'POST');
    window.location.assign(r.url);
  });

  if (!data) return <Page title={text.nav.backups} intro={t.intro} wide>{failed.copies ? <LoadError onRetry={load}>{failed.copies}</LoadError> : <Loading />}</Page>;
  const serverIds = data.servers.map((s) => s.server);
  const row = (b: BackupCopy, orphan: boolean, running: boolean) => {
    const missing = b.verify === 'ok' ? missingTables(b.verify_detail) : [];
    return (
      <Table.Tr key={b.id}>
        <Table.Td>{b.id}</Table.Td>
        <Table.Td>{orphan && <div>{b.server}</div>}{when(b.created_at)}</Table.Td>
        <Table.Td>{t.levels[b.level as keyof typeof t.levels] ?? b.level}</Table.Td>
        <Table.Td>{t.scope[b.scope]}</Table.Td>
        <Table.Td>{fmtBytes(b.bytes)}</Table.Td>
        <Table.Td><Status kind={VERIFY[b.verify]}>{t.verify[b.verify]}</Status>{missing.length > 0 && <div><Hint>{t.missingTables}: {missing.join(', ')}</Hint></div>}{b.verify === 'failed' && b.verify_detail && <div><Hint>{b.verify_detail}</Hint></div>}</Table.Td>
        <Table.Td><Status kind={TELEGRAM[b.telegram_status ?? ''] ?? 'unknown'}>{tgLabel(b.telegram_status)}</Status></Table.Td>
        <Table.Td>
          <div className={c.actions}>
            {!orphan && b.scope === 'service' && <Button size="xs" aria-label={`${t.restore}: ${b.file}`} disabled={running} onClick={() => setRestore({ kind: 'backups', id: b.id, file: b.file, server: b.server })}>{t.restore}</Button>}
            {!orphan && <IconButton icon="fetch" label={`${t.fetch}: ${b.file}`} disabled={running} onClick={() => void start('fetch', `/api/backups/${b.id}/fetch`, {})} />}
            <IconButton icon="remove" color="fail" label={`${orphan ? t.removeRecord : t.remove}: ${b.file}`} disabled={running && !orphan} onClick={() => void remove(b, orphan)} />
          </div>
        </Table.Td>
      </Table.Tr>
    );
  };
  const table = (rows: React.ReactNode) => (
    <Table className={c.copies}>
      <Table.Thead><Table.Tr>{[t.cols.id, t.cols.time, t.cols.level, t.cols.scope, t.cols.size, t.cols.verify, t.cols.telegram].map((h) => <Table.Th key={h}>{h}</Table.Th>)}<Table.Th ta="right">{t.cols.actions}</Table.Th></Table.Tr></Table.Thead>
      <Table.Tbody>{rows}</Table.Tbody>
    </Table>
  );
  return (
    <Page title={text.nav.backups} intro={t.intro} wide>
      {err && <Notice kind="fail">{err}</Notice>}
      {unsure && <Notice kind="unknown">{unsure}</Notice>}
      {failed.copies && <Notice kind="unknown" action={<Button leftSection={<Ic name="refresh" />} onClick={load}>{text.ui.retry}</Button>}>{t.refreshFailed(failed.copies)}</Notice>}
      {failed.warns && <Notice kind="unknown">{t.warnsUnknown(failed.warns)}</Notice>}
      {warns.length > 0 && (
        <Notice kind="warn" title={t.warnings}>
          <ul className={c.warnings}>{warns.map((w, i) => <li key={i}><span>{w.message}</span>{w.code === 'no_key' && <Link href="/settings#backup-key">{t.toSettings}</Link>}{w.code === 'no_telegram' && <Link href="/settings#telegram">{t.toTelegram}</Link>}</li>)}</ul>
        </Notice>
      )}
      {proc !== null && <Procedure id={proc} onDone={load} />}
      {restore && <Restore key={`${restore.kind}${restore.id}`} {...restore} servers={serverIds} initial={restore.server} onStarted={load} onClose={() => { setRestore(null); load(); }} />}
      <div className={c.split}>
        <div className={c.rules}>
          <Enable />
          <Section title={t.policy} hint={t.policyHint}>
            <Facts items={[
              [t.schedule, <code>{data.schedule}</code>], [t.nextRun, data.next_run ? when(data.next_run) : <><Status kind="unknown">{t.unknownNext}</Status><div><Hint>{t.unknownNextHint}</Hint></div></>], [t.dir, <code>{data.local_dir}</code>],
              ['Telegram', data.telegram ? t.telegramOn : t.telegramOff], [t.key, <Row><Status kind={data.key_set ? 'ok' : 'warn'}>{data.key_set ? t.keySet : t.keyNone}</Status><Link href="/settings#backup-key">{t.toSettings}</Link></Row>],
            ]} />
          </Section>
          <PolicyEditor defaults={data.defaults} />
        </div>
        <div className={c.main}>
          {data.servers.length === 0 && <Empty>{t.noServers}</Empty>}
          {data.servers.map((s) => (
            <Section key={s.server} title={s.server} actions={<>
              {s.running && <Status kind="running">{t.running}</Status>}
              <Button leftSection={<Ic name="check" />} disabled={s.running || s.backups.length === 0} onClick={() => void start('verify', '/api/backups/verify', { server: s.server })}>{t.verifyNow}</Button>
              {s.controller && <Button leftSection={<Ic name="backups" />} disabled={s.running} onClick={() => void start('run', '/api/backups/run', { server: s.server, scope: 'ctl' })}>{t.runCtl}</Button>}
              <Button leftSection={<Ic name="backups" />} disabled={s.running} onClick={() => void start('run', '/api/backups/run', { server: s.server, scope: 'svc' })}>{t.runSvc}</Button>
            </>}>
              {s.backups.length === 0 ? <Empty>{t.noCopies}</Empty> : table(s.backups.map((b) => row(b, false, s.running)))}
            </Section>
          ))}
          {data.orphans.length > 0 && <Section title={t.orphans} hint={t.orphansHint}>{table(data.orphans.map((b) => row(b, true, false)))}</Section>}

          <Section title={t.transfers} hint={t.transfersHint}>
            <Upload label={t.uploadLabel} hint={t.uploadHint} method="PUT" url={(f) => `/api/transfers/upload?name=${encodeURIComponent(f.name)}`} texts={{ progress: t.uploading, processing: t.processing, done: t.uploadDone, unknown: t.uploadUnknown }} onDone={load} />
            {failed.transfers && <LoadError onRetry={load}>{failed.transfers}</LoadError>}
            {!transfers ? !failed.transfers && <Loading /> : transfers.length === 0 ? <Empty>{t.noTransfers}</Empty> : (
              <Table>
                <Table.Thead><Table.Tr>{Object.values(t.tcols).map((h) => <Table.Th key={h}>{h}</Table.Th>)}<Table.Th ta="right">{t.cols.actions}</Table.Th></Table.Tr></Table.Thead>
                <Table.Tbody>
                  {transfers.map((x) => (
                    <Table.Tr key={x.id}>
                      <Table.Td>{x.id}</Table.Td><Table.Td>{x.file}</Table.Td><Table.Td>{x.source === 'upload' ? t.upload : x.source}</Table.Td><Table.Td>{when(x.created_at)}</Table.Td><Table.Td>{fmtBytes(x.bytes)}</Table.Td>
                      <Table.Td>
                        <div className={c.actions}>
                          {!x.file.includes('-ctl-') && <Button size="xs" aria-label={`${t.restore}: ${x.file}`} onClick={() => setRestore({ kind: 'transfers', id: x.id, file: x.file, server: serverIds.includes(x.source) ? x.source : '' })}>{t.restore}</Button>}
                          <IconButton icon="download" label={`${t.download}: ${x.file}`} onClick={() => void download(x.id)} />
                          <IconButton icon="remove" color="fail" label={`${t.remove}: ${x.file}`} onClick={() => void removeTransfer(x)} />
                        </div>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
          </Section>
        </div>
      </div>
    </Page>
  );
}
