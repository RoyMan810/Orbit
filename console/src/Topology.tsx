import { useEffect, useState } from 'react';
import { Button, Fieldset, Select, Textarea, TextInput } from '@mantine/core';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { adoptedProject, assignableRoles, domainKeys, EXTERNAL_INGRESS, linksOfServer, parseLines, removeRole, roleTitles, setDomain, setRole, withName, type Topology as T } from './lib.ts';
import { LinkButton } from './nav.tsx';
import { SchemaForm } from './SchemaForm.tsx';
import { removeServer } from './services.ts';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import { DraftBar, Process } from './ui/Process.tsx';
import { Empty, Hint, Ic, IconButton, Loading, LoadError, Notice, Page, Row, Section } from './ui/ui.tsx';
import c from './Topology.module.css';

interface KServer { id: string; name: string; status: string }

export function Topology() {
  const d = useDraft();
  const [komodo, setKomodo] = useState<KServer[]>([]);
  const [komodoErr, setKomodoErr] = useState<string | null>(null);
  const [pick, setPick] = useState('');
  const [rolePick, setRolePick] = useState<Record<string, string>>({});
  useEffect(() => {
    api<KServer[]>('/api/servers').then(setKomodo, (e: Error) => setKomodoErr(e.message));
  }, []);

  const t = d.topology;
  if (d.error) return <Page title={text.nav.topology}><LoadError onRetry={() => location.reload()}>{d.error}</LoadError></Page>;
  if (!t) return <Page title={text.nav.topology}><Loading /></Page>;
  const edit = (next: T) => d.setTopology(next);
  const roleOwner = (role: string) => d.modules.find((m) => m.roles.some((r) => r.name === role));
  const title = roleTitles(d.modules);
  const named = (r: string, ingress?: string) => withName(title(r, r === 'ingress' && ingress ? `ingress-${ingress}` : undefined), r);
  const allRoles = assignableRoles(d.modules);
  const ingressTypes = d.modules.filter((m) => m.id.startsWith('ingress-')).map((m) => m.id.slice('ingress-'.length));
  const free = komodo.filter((k) => !t.servers.some((s) => s.id === k.name));

  const setServer = (i: number, p: Partial<T['servers'][number]>) => edit({ ...t, servers: t.servers.map((x, n) => (n === i ? { ...x, ...p } : x)) });
  const dropServer = async (id: string) => {
    const links = linksOfServer(t, id);
    if (await ask({ title: text.topology.dropTitle(id), what: <>{text.topology.dropWhat}{links.length > 0 && <Notice kind="warn">{text.topology.removeServerLinks(links)}</Notice>}</>, undo: text.topology.dropUndo, ok: text.topology.removeServer })) edit(removeServer(t, d.modules, id));
  };

  return (
    <Page title={text.nav.topology} intro={text.topology.intro}>
      <Process stage="draft" />
      <IssueList issues={d.issues} stale={d.stale} />

      <Section title={text.topology.servers}>
        {t.servers.length === 0 && <Empty>{text.topology.noServers}</Empty>}
        {t.servers.map((s, i) => (
          <Fieldset key={s.id} legend={s.id} className={c.server}>
            <FieldIssues issues={d.issues} path={`servers[${i}]`} />
            <Row end>
              <TextInput w={260} label={text.topology.address} value={s.address ?? ''} onChange={(e) => setServer(i, { address: e.target.value })} />
              <Select w={320} label={text.topology.ingress} allowDeselect={false} value={s.ingress ?? ''} onChange={(v) => setServer(i, { ingress: v || undefined })}
                data={[{ value: '', label: text.topology.noIngress }, ...ingressTypes, { value: EXTERNAL_INGRESS, label: text.topology.externalIngress }]} />
            </Row>
            <FieldIssues issues={d.issues} path={`servers[${i}].address`} d={d} />
            <FieldIssues issues={d.issues} path={`servers[${i}].ingress`} />
            <h3 className={c.h}>{text.topology.roles}</h3>
            <ul className={c.roles}>
              {s.roles.map((r, n) => {
                // форма параметров экземпляра роли: только если модуль отдал схему
                const m = roleOwner(r);
                const role = m?.roles.find((x) => x.name === r);
                const schema = role?.config_schema;
                return (
                  <li key={r}>
                    <div className={c.role}>
                      <div><strong>{named(r, s.ingress)}</strong>{adoptedProject(s, r) && <Hint> ({text.adopt.adoptedAs(adoptedProject(s, r)!)})</Hint>}{role?.description && <div><Hint>{role.description}</Hint></div>}</div>
                      <IconButton icon="remove" label={text.topology.removeRoleOf(named(r, s.ingress))} onClick={() => edit(removeRole(t, d.modules, s.id, r))} />
                    </div>
                    <FieldIssues issues={d.issues} path={`servers[${i}].roles[${n}]`} />
                    {m && schema && (
                      <details open>
                        <summary>{text.modules.roleParams}: {named(r)}</summary>
                        <SchemaForm schema={schema} module={m.id} role={r} server={s.id} value={s.role_config?.[r]} onChange={(v) => setServer(i, { role_config: { ...s.role_config, [r]: v } })} />
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
            <Row end>
              <Select w={260} aria-label={text.topology.addRole} placeholder={text.topology.pickRole} value={rolePick[s.id] || null} onChange={(v) => setRolePick({ ...rolePick, [s.id]: v ?? '' })} data={allRoles.filter((r) => !s.roles.includes(r)).map((r) => ({ value: r, label: named(r, s.ingress) }))} />
              <Button leftSection={<Ic name="add" />} disabled={!rolePick[s.id]} onClick={() => { edit(setRole(t, s.id, rolePick[s.id], true)); setRolePick({ ...rolePick, [s.id]: '' }); }}>{text.topology.addRole}</Button>
              <Button className={c.drop} variant="subtle" color="fail" leftSection={<Ic name="remove" />} onClick={() => void dropServer(s.id)}>{text.topology.removeServer}</Button>
            </Row>
          </Fieldset>
        ))}
        <Row end>
          <Select w={320} aria-label={text.topology.addServer} placeholder={text.topology.pickServer} value={pick || null} onChange={(v) => setPick(v ?? '')} data={free.map((k) => ({ value: k.name, label: `${k.name} (${text.overview.server[k.status as keyof typeof text.overview.server] ?? k.status})` }))} nothingFoundMessage={text.topology.noFree} />
          <Button leftSection={<Ic name="add" />} disabled={!pick} onClick={() => { edit({ ...t, servers: [...t.servers, { id: pick, roles: [] }] }); setPick(''); }}>{text.topology.addServer}</Button>
        </Row>
        {komodoErr && <Notice kind="fail">{komodoErr}</Notice>}
      </Section>

      <Section title={text.topology.domains}>
        <div className={c.domains}>
          {/* стёртый домен Komodo возвращается вместе с ошибкой проверки */}
          {[...new Set([...domainKeys(t, d.modules), ...(d.issues.some((i) => i.path === 'domains.komodo') ? ['komodo'] : [])])].map((k) => (
            <div key={k}>
              <TextInput label={k} value={t.domains[k] ?? ''} onChange={(e) => edit(setDomain(t, k, e.target.value))} />
              <FieldIssues issues={d.issues} path={`domains.${k}`} />
            </div>
          ))}
        </div>
      </Section>

      <Section title={text.topology.links} hint={text.topology.linksMoved} actions={<LinkButton href="/cascades" leftSection={<Ic name="cascades" />}>{text.topology.toCascades}</LinkButton>} />

      <Section title={text.topology.adminTitle}>
        <Lines label={text.topology.admin} description={text.topology.adminHint} value={t.firewall.admin_allow_from} onChange={(v) => edit({ ...t, firewall: { ...t.firewall, admin_allow_from: v } })} />
        <FieldIssues issues={d.issues} path="firewall.admin_allow_from" deep />
      </Section>
      <DraftBar d={d} />
    </Page>
  );
}

/** Список по строке на значение. Набранный текст хранится как есть (пустая строка после Enter не пропадает), наружу идёт разобранный список. */
export function Lines({ value, onChange, label, description }: { value: string[]; onChange: (v: string[]) => void; label: string; description?: string }) {
  const [raw, setRaw] = useState('');
  const shown = parseLines(raw).join('\n') === value.join('\n') ? raw : value.join('\n');
  return <Textarea maw={560} rows={3} label={label} description={description} value={shown} onChange={(e) => { setRaw(e.target.value); onChange(parseLines(e.target.value)); }} />;
}
