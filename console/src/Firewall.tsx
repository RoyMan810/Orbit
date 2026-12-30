import { useEffect, useState } from 'react';
import { Button, Checkbox, Fieldset, Radio, Table } from '@mantine/core';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { checkVerdict, dockerPortRows, toggleClose, fmtFrom, fmtPort, fwPerServer, isPlannedAdd, setCloseAllow, setFwPerServer, setSshAllow, sshChoice, toggleForeign, when, type FirewallServer, type FirewallState, type Issue, type Topology } from './lib.ts';
import { text } from './text.ts';
import { Lines } from './Topology.tsx';
import { DraftBar, Process } from './ui/Process.tsx';
import { Empty, Facts, Hint, Ic, Loading, LoadError, Notice, Page, Row, Status } from './ui/ui.tsx';
import c from './Config.module.css';

const t = text.firewall;
/** boolean | null словами: null это «неизвестно», не «нет». */
const yn = (v: boolean | null) => (v === null ? t.unknown : v ? t.yes : t.no);

type CardProps = { s: FirewallServer; top: Topology; edit: (n: Topology) => void };

function Ufw({ o, manage }: { o: FirewallState | null; manage: boolean }) {
  if (!o) return <Status kind="unknown">{t.stateUnknown}</Status>;
  if (o.installed && o.enabled) return <Status kind="ok">{t.enabled}</Status>;
  return <Status kind={manage ? 'warn' : 'disabled'}>{o.installed ? t.disabled : t.notInstalled}</Status>;
}

function Ssh({ s, top, edit }: CardProps) {
  const ssh = sshChoice(top, s.id);
  return (
    <>
      <h2 className={c.h}>{t.sshTitle}</h2>
      <Radio.Group aria-label={t.sshTitle} value={ssh.mode ?? ''} onChange={(v) => edit(setSshAllow(top, s.id, v === 'any' ? ['0.0.0.0/0'] : ssh.mode === 'any' ? [] : ssh.list))}>
        <Row><Radio value="list" label={t.sshList} /><Radio value="any" label={t.sshAny} /></Row>
      </Radio.Group>
      {ssh.inherited && <p className={c.under}><Hint>{t.sshInherited(ssh.list.join(', '))}</Hint></p>}
      {ssh.mode === 'list' && <div className={c.under}><Lines label={t.sshAddresses} value={ssh.list} onChange={(v) => edit(setSshAllow(top, s.id, v))} /></div>}
      {ssh.mode === 'any' && <Notice kind="warn">{t.sshAnyWarn}</Notice>}
      {ssh.mode === null && <Notice kind="warn">{t.sshNone}</Notice>}
    </>
  );
}

function Rules({ s }: { s: FirewallServer }) {
  return (
    <>
      <h2 className={c.h}>{t.desired}</h2>
      {s.desired.length > 0 && <Hint>{t.desiredHint}</Hint>}
      {s.desired.length === 0 ? <Hint>{s.manage ? t.noDesired : t.desiredAfterSave}</Hint> : (
        <Table mt={8}>
          <Table.Thead><Table.Tr><Table.Th w="18%">{t.cols.port}</Table.Th><Table.Th w="32%">{t.cols.from}</Table.Th><Table.Th w="25%">{t.cols.tag}</Table.Th><Table.Th>{t.cols.onServer}</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {s.desired.map((r, n) => (
              <Table.Tr key={n}>
                <Table.Td>{fmtPort(r.port)}/{r.proto}</Table.Td><Table.Td>{fmtFrom(r.from, t.all)}</Table.Td><Table.Td>{r.tag}</Table.Td>
                <Table.Td>{!s.diff ? <Status kind="unknown">{t.unknown}</Status> : isPlannedAdd(s.diff, r) ? <Status kind="draft">{t.willAdd}</Status> : <Status kind="ok">{t.present}</Status>}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {s.diff && s.diff.remove.length > 0 && <Notice kind="draft" quiet title={t.willRemove}><ul className={c.rules}>{s.diff.remove.map((r, n) => <li key={n}><code>{r.raw}</code></li>)}</ul></Notice>}
    </>
  );
}

function Foreign({ s, top, edit }: CardProps) {
  const per = fwPerServer(top, s.id);
  return (
    <>
      <h2 className={c.h}>{t.foreign}</h2>
      <Hint>{t.foreignHint}</Hint>
      <Table mt={8}>
        <Table.Tbody>
          {s.foreign.map((r) => (
            <Table.Tr key={r.raw}>
              <Table.Td w="50%"><code>{r.raw}</code></Table.Td>
              <Table.Td><Checkbox label={t.deleteForeign} checked={(per.delete_foreign ?? []).includes(r.raw)} onChange={(e) => edit(setFwPerServer(top, s.id, { delete_foreign: toggleForeign(per.delete_foreign, r.raw, e.target.checked) }))} /></Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </>
  );
}

function Docker({ s, o, docker, top, edit }: CardProps & { o: FirewallState; docker: NonNullable<FirewallState['docker']> }) {
  const per = fwPerServer(top, s.id);
  const manage = per.manage ?? false;
  const ports = dockerPortRows(o, per.close_published);
  return (
    <>
      <h2 className={c.h}>{t.docker}</h2>
      <Facts items={[[t.backend, docker.backend ?? t.unknown], [t.forward, yn(docker.ip_forward)]]} />
      {docker.backend?.startsWith('nftables') && <Notice kind="warn">{t.nftables}</Notice>}
      {ports.length === 0 ? <Hint>{t.noPorts}</Hint> : (
        <Table>
          <Table.Thead><Table.Tr><Table.Th w="11%">{t.cols.port}</Table.Th><Table.Th w="25%">{t.cols.published}</Table.Th><Table.Th w="20%">{t.cols.now}</Table.Th><Table.Th>{t.cols.access}</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {ports.map((p) => {
              const web = p.port === 80 || p.port === 443;
              // уже отмеченный порт всегда можно снять
              const canToggle = manage && (p.entry !== undefined || (!web && docker.backend === 'iptables'));
              return (
                <Table.Tr key={`${p.port}/${p.proto}`}>
                  <Table.Td>{p.port}/{p.proto}</Table.Td>
                  <Table.Td>{p.publications.length ? p.publications.map((x, n) => <div key={n}>{t.publishedOn(x.container, x.host_ip)}</div>) : t.notPublished}</Table.Td>
                  <Table.Td><Status kind={p.state === 'closed' ? 'ok' : p.state === 'open' ? 'warn' : 'unknown'}>{t.portState[p.state]}</Status></Table.Td>
                  <Table.Td>
                    {canToggle && <Checkbox label={p.entry?.allow_from ? t.closeExcept(p.entry.allow_from.join(', ')) : t.close} checked={p.entry !== undefined} onChange={(e) => edit(setFwPerServer(top, s.id, { close_published: toggleClose(per.close_published, p.port, p.proto, e.target.checked) }))} />}
                    {manage && p.entry && <div className={c.under}><Lines label={t.closeAllow} description={t.closeAllowHint} value={p.entry.allow_from ?? []} onChange={(v) => edit(setFwPerServer(top, s.id, { close_published: setCloseAllow(per.close_published, p.port, p.proto, v) }))} /></div>}
                    {web ? <Hint>{t.webEntry}</Hint> : !canToggle && (manage ? '—' : <Hint>{t.closeNeedsManage}</Hint>)}
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}
    </>
  );
}

function Outside({ check }: { check: FirewallServer['check'] }) {
  return (
    <>
      <h2 className={c.h}>{t.check}</h2>
      <Hint>{check ? `${t.checkedAt} ${when(check.at)}${check.from_server ? `, ${t.fromServer(check.from_server)}` : ''}` : t.neverChecked}</Hint>
      {check?.status === 'not-checked' && <Notice kind="unknown" title={t.notChecked}>{check.reason}</Notice>}
      {check?.status === 'done' && (
        <Table mt={8}>
          <Table.Thead><Table.Tr><Table.Th w="30%">{t.cols.address}</Table.Th><Table.Th w="15%">{t.cols.port}</Table.Th><Table.Th w="15%">{t.cols.expect}</Table.Th><Table.Th w="20%">{t.cols.result}</Table.Th><Table.Th>{t.cols.verdict}</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>
            {check.results.map((r, n) => {
              const v = checkVerdict(r);
              return (
                <Table.Tr key={n}>
                  <Table.Td>{r.address}</Table.Td><Table.Td>{r.port}/{r.proto}</Table.Td><Table.Td>{t.expect[r.expect]}</Table.Td><Table.Td>{t.result[r.result]}</Table.Td>
                  <Table.Td><Status kind={v === 'mismatch' ? 'fail' : v}>{t.verdict[v]}</Status></Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}
    </>
  );
}

function Card({ s, top, edit, issues }: CardProps & { issues: Issue[] }) {
  const o = s.observed;
  const manage = fwPerServer(top, s.id).manage ?? false;
  const props = { s, top, edit };
  return (
    <Fieldset className={c.card} legend={<>{s.id}{s.address && <span className={c.version}> ({s.address})</span>}</>}>
      <Facts items={[
        [t.state, <Ufw o={o} manage={manage} />],
        ...(o?.defaults ? [[t.defaults, t.policies(o.defaults)] as [string, string]] : []),
        ...(o ? [[t.ipv6, yn(o.ipv6)] as [string, string]] : []),
      ]} />
      {s.observed_error && <Notice kind="fail" title={t.readError}>{s.observed_error}</Notice>}
      {o?.rollback_armed && <Notice kind="fail">{t.rollbackArmed}</Notice>}
      {s.warnings.length > 0 && <Notice kind="warn" title={text.warning}><ul>{s.warnings.map((w, n) => <li key={n}>{w}</li>)}</ul></Notice>}
      {s.drift.length > 0 && <Notice kind="warn" title={t.drift}><ul>{s.drift.map((w, n) => <li key={n}>{w}</li>)}</ul></Notice>}

      <Checkbox label={t.manage} checked={manage} onChange={(e) => edit(setFwPerServer(top, s.id, { manage: e.target.checked }))} />
      {manage && o?.enabled !== true && <Notice kind="warn">{t.manageWarn}</Notice>}
      <FieldIssues issues={issues} path={`firewall.per_server.${s.id}`} deep />
      {manage && <Ssh {...props} />}
      {manage && <Rules s={s} />}
      {s.foreign.length > 0 && <Foreign {...props} />}
      {o?.docker && <Docker {...props} o={o} docker={o.docker} />}
      <Outside check={s.check} />
    </Fieldset>
  );
}

export function Firewall() {
  const d = useDraft();
  const [servers, setServers] = useState<FirewallServer[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const load = () => api<{ servers: FirewallServer[] }>('/api/firewall').then((r) => { setServers(r.servers); setErr(null); }, (e: Error) => setErr(e.message));
  useEffect(() => void load(), []);
  const runCheck = () => {
    setChecking(true);
    setErr(null);
    api<{ servers: FirewallServer[] }>('/api/firewall/check', 'POST', {}).then((r) => setServers(r.servers), (e: Error) => setErr(e.message)).finally(() => setChecking(false));
  };

  const top = d.topology;
  if (d.error || (err && !servers)) return <Page title={text.nav.firewall}><LoadError onRetry={() => (d.error ? location.reload() : void load())}>{d.error ?? err}</LoadError></Page>;
  if (!top || !servers) return <Page title={text.nav.firewall}><Loading>{t.loading}</Loading></Page>;
  // после сохранения правила и различия пересчитываются по новому черновику
  const save = () => d.save(top, text.saved, text.saveRejected).then((ok) => { if (ok) void load(); return ok; });
  return (
    <Page title={text.nav.firewall} intro={t.intro} actions={servers.length > 0 && <Button leftSection={<Ic name="check" />} loading={checking} onClick={runCheck}>{checking ? t.checking : t.checkRun}</Button>}>
      <Process stage="draft" />
      {err && <Notice kind="fail">{err}</Notice>}
      {checking && <Loading>{t.checking}</Loading>}
      <IssueList issues={d.issues} stale={d.stale} />
      {servers.length === 0 && <Empty>{t.noServers}</Empty>}
      {servers.map((s) => <Card key={s.id} s={s} top={top} edit={d.setTopology} issues={d.issues} />)}
      <DraftBar d={d} save={save} />
    </Page>
  );
}
