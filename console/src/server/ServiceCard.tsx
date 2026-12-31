// Сервис на странице сервера: состояние, вход, домен и параметры. Форма всегда раскрыта.
import { Fragment, useEffect, useRef, useState } from 'react';
import { Button, TextInput, Title } from '@mantine/core';
import { api, ApiError } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { changeDraft, FieldIssues } from '../Issues.tsx';
import { adoptedProject, domainKeysOf, EXTERNAL_INGRESS, ownerOf, roleTitles, setDomain, type ModuleInfo, type Topology, type TServer } from '../lib.ts';
import { LoginInfo } from '../LoginInfo.tsx';
import { Link } from '../nav.tsx';
import type { MapServer } from '../overview.ts';
import { SchemaForm } from '../SchemaForm.tsx';
import { autoChanges, ownsModuleConfig, patchServer, primaryFields, removalLosses, removeService } from '../services.ts';
import { text } from '../text.ts';
import { ask } from '../ui/dialog.tsx';
import { Facts, Hint, Ic, Status, type StatusKind } from '../ui/ui.tsx';
import { domainNote, isIp, serviceState, type DomainReply } from './state.ts';
import c from './server.module.css';

const t = text.server;

/** Последствия снятия сервисов roles: что уйдёт, что Orbit поставит взамен, какие порты заняты. Общее для сервиса и принятой установки. */
export function RemovalDetails({ modules, before, after, id, roles }: { modules: ModuleInfo[]; before: Topology; after: Topology; id: string; roles: string[] }) {
  const r = t.remove;
  const list = (title: string, items: string[]) => items.length > 0 && <><p>{title}</p><ul className={c.lines}>{items.map((i) => <li key={i}>{i}</li>)}</ul></>;
  const at = (x: Topology) => x.servers.find((s) => s.id === id)!;
  return <>
    {list(r.lost, removalLosses(before, after, modules, id, roles))}
    {list(r.auto, autoChanges(before, after, modules, []))}
    {at(before).ingress === EXTERNAL_INGRESS && at(after).roles.includes('ingress') && <p>{r.ports}</p>}
  </>;
}

export function ServiceCard({ server: s, at, role, map }: { server: TServer; at: number; role: string; map?: MapServer }) {
  const d = useSharedDraft();
  const topology = d.topology!;
  const m = ownerOf(d.modules, role);
  const info = m?.roles.find((r) => r.name === role);
  const title = roleTitles(d.modules)(role);
  const state = serviceState(role, map);
  const was = d.applied?.servers.find((x) => x.id === s.id);
  const live = !!was?.roles.includes(role);
  const adopted = adoptedProject(s, role);
  const keys = domainKeysOf(m, role);
  const common = m && ownsModuleConfig(topology, m, s.id, role) ? m : undefined;
  // менять домены установки нельзя, но прежняя версия это позволяла: ошибочный можно вернуть
  const wrong = ['controller', 'komodo'].filter((k) => d.issues.some((i) => i.severity === 'error' && i.path === `domains.${k}`));
  const issue = (path: string, deep?: boolean) => <FieldIssues issues={d.issues} path={path} deep={deep} />;

  // пока вопрос открыт, черновик может измениться: например, подставится прочитанный адрес
  const now = useRef(d);
  useEffect(() => { now.current = d; });
  const remove = async () => {
    const next = removeService(topology, d.modules, s.id, role);
    const r = t.remove;
    const what = <>
      <RemovalDetails modules={d.modules} before={topology} after={next} id={s.id} roles={[role]} />
      <p>{adopted ? r.adopted : live ? r.stop : r.never}</p>
    </>;
    if (await ask({ title: r.ask(title, s.id), what, undo: r.undo, ok: r.ok, danger: true })) changeDraft(now.current, removeService(now.current.topology!, now.current.modules, s.id, role));
  };

  // домен с ошибкой виден в поле, второй раз не показывается
  const fixed: [string, string][] = [];
  if (!wrong.includes('controller')) fixed.push([t.orbitDomain, topology.domains.controller ?? t.sites.noDomain]);
  if (topology.domains.komodo && !wrong.includes('komodo')) fixed.push([t.komodoDomain, topology.domains.komodo]);
  return (
    <section id={`service-${role}`} className={c.panel} aria-label={title}>
      <div className={c.cardHead}>
        <Title order={2} size="h3">{title}</Title>
        <Status kind={state.kind}>{state.label}</Status>
        {role === 'monitoring' && <Link href="/settings#monitoring">{t.monitoringParams}</Link>}
        {role !== 'controller' && <Button className={c.drop} variant="subtle" color="fail" leftSection={<Ic name="remove" />} aria-label={t.remove.named(title)} onClick={() => void remove()}>{t.remove.open}</Button>}
      </div>
      {adopted && <Hint>{text.adopt.adoptedAs(adopted)}</Hint>}
      {issue(`servers[${at}].roles[${s.roles.indexOf(role)}]`)}
      {role === 'controller' && <div className={c.pair}>
        {fixed.length > 0 && <Facts items={fixed} />}
        {!wrong.length && <Hint>{t.domainsFixed}</Hint>}
        {(['controller', 'komodo'] as const).map((k) => (
          <Fragment key={k}>
            {wrong.includes(k) && <TextInput label={k === 'komodo' ? t.komodoDomain : t.orbitDomain} value={topology.domains[k] ?? ''} autoComplete="off" spellCheck={false} onChange={(e) => d.setTopology(setDomain(topology, k, e.target.value))} />}
            {issue(`domains.${k}`)}
          </Fragment>
        ))}
      </div>}
      {(keys.length > 0 || live) && <div className={c.pair}>
      {keys.map((k) => (
        <div key={k}>
          <DomainField value={topology.domains[k] ?? ''} address={s.address} onChange={(v) => d.setTopology(setDomain(topology, k, v))} />
          {issue(`domains.${k}`)}
        </div>
      ))}
      {live && info?.has_login && !adopted && <LoginInfo server={s.id} role={role} domain={d.applied!.domains[keys[0]]} />}
      </div>}
      {m && info?.config_schema && <SchemaForm primary={primaryFields(info.config_schema)} schema={info.config_schema} module={m.id} role={role} server={s.id} value={s.role_config?.[role]}
        onChange={(v) => d.setTopology(patchServer(topology, s.id, (x) => ({ ...x, role_config: { ...x.role_config, [role]: v } })))} />}
      {issue(`servers[${at}].role_config.${role}`, true)}
      {common?.config_schema && topology.modules[common.id] && <>
        {info?.config_schema && <Title order={3} size="h4">{t.common(common.title)}</Title>}
        <SchemaForm primary={primaryFields(common.config_schema)} schema={common.config_schema} module={common.id} value={topology.modules[common.id].config}
          onChange={(v) => d.setTopology({ ...topology, modules: { ...topology.modules, [common.id]: { ...topology.modules[common.id], config: v } } })} />
      </>}
      {common && issue(`modules.${common.id}`, true)}
    </section>
  );
}

/** Домен сервиса. Куда он указывает, проверяется при появлении карточки и при уходе с поля; это предупреждение, а не запрет. */
export function DomainField({ value, address, onChange }: { value: string; address?: string; onChange: (v: string) => void }) {
  // итог относится только к тем домену и адресу, для которых получен
  const now = `${value.trim()} ${address ?? ''}`;
  const [seen, setSeen] = useState<{ of: string; note?: { kind: StatusKind; text: string } }>();
  const check = async () => {
    const domain = value.trim();
    if (!domain || seen?.of === now) return;
    setSeen({ of: now });
    const note = await api<DomainReply>('/api/domain/check', 'POST', { domain, ...(isIp(address) ? { address } : {}) }).then(
      (r) => domainNote(r, isIp(address)),
      (e: Error) => (e instanceof ApiError && e.status === 400 ? { kind: 'warn' as const, text: t.domain.bad } : { kind: 'unknown' as const, text: `${t.domain.unknown}: ${e.message}` }),
    );
    setSeen((x) => (x?.of === now ? { of: now, note } : x));
  };
  // карточка, перешедшая в другой столбец, создаётся заново: предупреждение не должно пропасть
  useEffect(() => void check(), []);
  const shown = seen?.of === now ? seen : undefined;
  return (
    <div className={c.domain}>
      <TextInput label={t.domain.label} value={value} placeholder="panel.example.com" autoComplete="off" spellCheck={false} onChange={(e) => onChange(e.target.value)} onBlur={() => void check()} />
      <div role="status" className={c.check}>{shown && (shown.note ? <Status kind={shown.note.kind}>{shown.note.text}</Status> : <Hint>{t.domain.checking}</Hint>)}</div>
    </div>
  );
}
