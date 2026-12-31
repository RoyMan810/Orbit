// Файрвол одного сервера: правила читаются с него, настройки правят общий черновик.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Checkbox, Radio, Title } from '@mantine/core';
import { api } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { FieldIssues } from '../Issues.tsx';
import { checkVerdict, dockerPortRows, fmtFrom, fmtPort, fwPerServer, isPlannedAdd, roleTitles, setCloseAllow, setFwPerServer, setSshAllow, sshChoice, toggleClose, toggleForeign, when, type FirewallServer, type FirewallState, type RoleTitle, type Topology } from '../lib.ts';
import { text } from '../text.ts';
import { Lines } from '../ui/Lines.tsx';
import { LongTask } from '../ui/LongTask.tsx';
import { ErrorText, Hint, Ic, LoadError, Notice, Row, Status, type StatusKind } from '../ui/ui.tsx';
import { Panel } from './Panel.tsx';
import { sshIssue } from './state.ts';
import c from './server.module.css';

const t = text.firewall;
type CardProps = { s: FirewallServer; top: Topology; edit: (n: Topology) => void };
const Head = ({ children }: { children: string }) => <Title order={3} size="h4" mt={6}>{children}</Title>;
/** «модуль.роль» из правила словами. */
const purpose = (tag: string, title: RoleTitle) => { const at = tag.lastIndexOf('.'); return tag === 'ssh' ? 'SSH' : at < 0 ? tag : title(tag.slice(at + 1), tag.startsWith('core.') ? undefined : tag.slice(0, at)); };
/** Прочитанное с сервера. stale: перечитать не вышло, прежнее показано устаревшим. */
const Seen = ({ kind, stale, children }: { kind: StatusKind; stale: boolean; children: string }) => (stale && kind !== 'unknown' ? <Status kind="stale">{t.old(children)}</Status> : <Status kind={kind}>{children}</Status>);

function Ufw({ o, manage, stale }: { o: FirewallState | null; manage: boolean; stale: boolean }) {
  if (!o) return <Status kind="unknown">{t.stateUnknown}</Status>;
  if (o.installed && o.enabled) return <Seen stale={stale} kind="ok">{t.enabled}</Seen>;
  return <Seen stale={stale} kind={manage ? 'warn' : 'disabled'}>{o.installed ? t.disabled : t.notInstalled}</Seen>;
}

/** Откуда разрешён SSH: значение из общих настроек видно до выбора. */
export function Ssh({ id, top, edit }: { id: string } & Omit<CardProps, 's'>) {
  const ssh = sshChoice(top, id);
  return (
    <>
      <Radio.Group label={t.sshTitle} value={ssh.mode ?? ''} onChange={(v) => edit(setSshAllow(top, id, v === 'any' ? ['0.0.0.0/0'] : ssh.mode === 'any' ? [] : ssh.list))}>
        <Row><Radio value="list" label={t.sshList} /><Radio value="any" label={t.sshAny} /></Row>
      </Radio.Group>
      {ssh.inherited && <Hint>{t.sshInherited(ssh.list.join(', '))}</Hint>}
      {ssh.mode === 'list' && <Lines label={t.sshAddresses} value={ssh.list} onChange={(v) => edit(setSshAllow(top, id, v))} />}
    </>
  );
}

function Rules({ s, title, stale }: { s: FirewallServer; title: RoleTitle; stale: boolean }) {
  return (
    <>
      <Head>{t.desired}</Head>
      <Hint>{s.desired.length > 0 ? t.desiredHint : s.manage ? t.noDesired : t.desiredAfterSave}</Hint>
      <ul className={c.list}>
        {s.desired.map((r, n) => (
          <li key={n}>
            <span><strong>{fmtPort(r.port)}/{r.proto}</strong> {purpose(r.tag, title)}<br /><Hint>{t.from(fmtFrom(r.from, t.all))}</Hint></span>
            {!s.diff ? <Status kind="unknown">{t.unknown}</Status> : isPlannedAdd(s.diff, r) ? <Seen stale={stale} kind="draft">{t.willAdd}</Seen> : <Seen stale={stale} kind="ok">{t.present}</Seen>}
          </li>
        ))}
      </ul>
      {s.diff && s.diff.remove.length > 0 && <Notice kind="draft" quiet title={t.willRemove}><ul>{s.diff.remove.map((r, n) => <li key={n}><code>{r.raw}</code></li>)}</ul></Notice>}
    </>
  );
}

/** Правила, которых Orbit не создавал: без управления это весь доступ к серверу, в том числе по SSH. */
function Foreign({ s, top, edit }: CardProps) {
  const per = fwPerServer(top, s.id);
  // без управления правила прошлого управления Orbit тоже действуют
  const rules = per.manage ? s.foreign : s.observed?.rules ?? [];
  if (!rules.length) return null;
  const ssh = (p: FirewallServer['foreign'][number]['port']) => s.observed?.sshd_ports.some((x) => (typeof p === 'number' ? x === p : x >= p[0] && x <= p[1]));
  return (
    <>
      <Head>{per.manage ? t.foreign : t.onServer}</Head>
      {per.manage && <Hint>{t.foreignHint}</Hint>}
      <ul className={c.list}>
        {rules.map((r) => {
          const marked = (per.delete_foreign ?? []).includes(r.raw);
          return (
            <li key={r.raw}>
              <span><code>{r.raw}</code>{ssh(r.port) && <> <strong>SSH</strong></>}</span>
              {(per.manage || marked) && <Checkbox label={t.deleteForeign} checked={marked} onChange={(e) => edit(setFwPerServer(top, s.id, { delete_foreign: toggleForeign(per.delete_foreign, r.raw, e.target.checked) }))} />}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Docker({ s, o, docker, top, edit, stale }: CardProps & { stale: boolean; o: FirewallState; docker: NonNullable<FirewallState['docker']> }) {
  const per = fwPerServer(top, s.id);
  const manage = per.manage ?? false;
  const ports = dockerPortRows(o, per.close_published);
  const forward = docker.ip_forward === null ? t.unknown : docker.ip_forward ? t.yes : t.no;
  return (
    <>
      <Head>{t.docker}</Head>
      <Hint>{t.backend}: {docker.backend ?? t.unknown}. {t.forward}: {forward}.</Hint>
      {docker.backend?.startsWith('nftables') && <Notice kind="warn">{t.nftables}</Notice>}
      {ports.length === 0 ? <Hint>{t.noPorts}</Hint> : (
        <ul className={c.list}>
          {ports.map((p) => {
            const web = p.port === 80 || p.port === 443;
            // уже отмеченный порт всегда можно снять
            const canToggle = manage && (p.entry !== undefined || (!web && docker.backend === 'iptables'));
            return (
              <li key={`${p.port}/${p.proto}`}>
                <div className={c.port}>
                  <span><strong>{p.port}/{p.proto}</strong> <Hint>{p.publications.map((x) => t.publishedOn(x.container, x.host_ip)).join(', ') || t.notPublished}{web && `. ${t.webEntry}`}</Hint></span>
                  {canToggle && <Checkbox label={p.entry?.allow_from ? t.closeExcept(p.entry.allow_from.join(', ')) : t.close} checked={p.entry !== undefined} onChange={(e) => edit(setFwPerServer(top, s.id, { close_published: toggleClose(per.close_published, p.port, p.proto, e.target.checked) }))} />}
                  {manage && p.entry && <Lines label={t.closeAllow} description={t.closeAllowHint} value={p.entry.allow_from ?? []} onChange={(v) => edit(setFwPerServer(top, s.id, { close_published: setCloseAllow(per.close_published, p.port, p.proto, v) }))} />}
                </div>
                <Seen stale={stale} kind={p.state === 'closed' ? 'ok' : p.state === 'open' ? (web ? 'disabled' : 'warn') : 'unknown'}>{web && p.state === 'open' ? t.webOpen : t.portState[p.state]}</Seen>
              </li>
            );
          })}
        </ul>
      )}
      {!manage && ports.some((p) => p.port !== 80 && p.port !== 443) && <Hint>{t.closeNeedsManage}</Hint>}
    </>
  );
}

function Outside({ check, action, stale }: { check: FirewallServer['check']; action: ReactNode; stale: boolean }) {
  return (
    <>
      <div className={c.cardHead}><Head>{t.check}</Head>{action}</div>
      <Hint>{check ? `${t.checkedAt} ${when(check.at)}${check.from_server ? `, ${t.fromServer(check.from_server)}` : ''}` : t.neverChecked}</Hint>
      {check?.status === 'not-checked' && <Notice kind="unknown" title={t.notChecked}>{check.reason}</Notice>}
      {check?.status === 'done' && (
        <ul className={c.list}>
          {check.results.map((r, n) => {
            const v = checkVerdict(r);
            return <li key={n}><span><strong>{r.port}/{r.proto}</strong> <Hint>{r.address}. {t.expected(t.expect[r.expect], t.result[r.result])}</Hint></span><Seen stale={stale} kind={v === 'mismatch' ? 'fail' : v}>{t.verdict[v]}</Seen></li>;
          })}
        </ul>
      )}
    </>
  );
}

/** withServer: черновик, в котором этот сервер уже есть. */
export function FirewallCard({ id, online, withServer }: { id: string; online: boolean; withServer: (t: Topology) => Topology }) {
  const d = useSharedDraft();
  const [s, setServer] = useState<FirewallServer>();
  const [err, setErr] = useState<string | null>(null);
  const [task, setTask] = useState<{ at: number; check: boolean } | null>(null);
  // чтения идут по одному: новое ждёт прежнее, а не обрывает его
  const last = useRef(Promise.resolve());
  const load = useCallback((check: boolean) => {
    last.current = last.current.then(async () => {
      setTask({ at: Date.now(), check });
      try {
        const r = await (check ? api<{ servers: FirewallServer[] }>('/api/firewall/check', 'POST', { server: id }) : api<{ servers: FirewallServer[] }>(`/api/firewall?server=${encodeURIComponent(id)}`));
        setServer(r.servers[0]);
        setErr(null);
      } catch (e) {
        setErr((e as Error).message);
      }
      setTask(null);
    });
  }, [id]);
  // после сохранения и применения правила и различия пересчитываются
  useEffect(() => { if (online) load(false); }, [online, load, d.updatedAt, d.applied]);

  const top = withServer(d.topology!);
  const edit = d.setTopology;
  const manage = fwPerServer(top, id).manage ?? false;
  const ssh = sshChoice(top, id);
  const o = online ? s?.observed ?? null : null;
  const stale = err !== null || !online;
  const own = sshIssue(top, id);
  // о выборе SSH говорит только своё замечание: у проверки черновика оно то же, но опаздывает
  const issues = [...(own ? [own] : []), ...d.issues.filter((i) => i.path !== `firewall.per_server.${id}.ssh.allow_from`)];
  return (
    <Panel id="firewall" title={t.title} actions={<Ufw o={o} manage={manage} stale={stale} />}>
      {task && <LongTask key={task.at} title={task.check ? t.checking(id) : t.reading(id)} startedAt={task.at} stays="screen" />}
      {!online && <Notice kind="unknown">{t.offline}</Notice>}
      {err && online && <LoadError onRetry={() => load(false)}>{err}</LoadError>}
      {online && s?.observed_error && <Notice kind="fail" title={t.readError} action={<Button leftSection={<Ic name="refresh" />} disabled={task !== null} onClick={() => load(false)}>{text.ui.retry}</Button>}><ErrorText>{s.observed_error}</ErrorText></Notice>}
      {o?.rollback_armed && <Notice kind="fail">{t.rollbackArmed}</Notice>}
      {online && !!s?.warnings.length && <Notice kind="warn" title={text.warning}><ul>{s.warnings.map((w, n) => <li key={n}><ErrorText>{w}</ErrorText></li>)}</ul></Notice>}
      {online && !!s?.drift.length && <Notice kind="warn" title={t.drift}><ul>{s.drift.map((w, n) => <li key={n}>{w}</li>)}</ul></Notice>}
      {o?.enabled && o.defaults && <Hint>{t.policies(...([o.defaults.incoming, o.defaults.outgoing, o.defaults.routed].map((x) => t.policy[x] ?? x) as [string, string, string]))}. {t.ipv6}: {o.ipv6 === null ? t.unknown : o.ipv6 ? t.yes : t.no}.</Hint>}
      {!manage && o && !o.enabled && <Hint>{t.noLimits}</Hint>}

      <Checkbox label={t.manage} checked={manage} onChange={(e) => edit(setFwPerServer(top, id, { manage: e.target.checked }))} />
      {manage && (o ? !o.enabled : !(d.applied && fwPerServer(d.applied, id).manage)) && <Notice kind="warn">{t.manageWarn}{ssh.mode === 'list' && ` ${t.manageSsh}`}</Notice>}
      <FieldIssues issues={issues} path={`firewall.per_server.${id}`} deep d={d} />
      {manage && <Ssh id={id} top={top} edit={edit} />}
      {online && s && manage && <Rules s={s} title={roleTitles(d.modules)} stale={stale} />}
      {online && s && <Foreign s={s} top={top} edit={edit} />}
      {online && s && o?.docker && <Docker s={s} top={top} edit={edit} o={o} docker={o.docker} stale={stale} />}
      {s && (s.manage || s.check) && <Outside check={s.check} stale={stale} action={online && s.manage && <Button className={c.right} leftSection={<Ic name="check" />} disabled={task !== null} onClick={() => load(true)}>{t.checkRun}</Button>} />}
    </Panel>
  );
}
