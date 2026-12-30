import { useCallback, useEffect, useState } from 'react';
import { Autocomplete, Button, Fieldset, NumberInput, Select, Table, TextInput } from '@mantine/core';
import { api, useDraft } from './api.ts';
import { FieldIssues, IssueList } from './Issues.tsx';
import { nextLinkId, numOrUndef, patchLink, removeLink, type LinkSummary, type TLink } from './lib.ts';
import { text } from './text.ts';
import { DraftBar, Process } from './ui/Process.tsx';
import { Empty, Hint, Ic, Loading, LoadError, Page, Row, Status } from './ui/ui.tsx';
import c from './Config.module.css';

const t = text.cascades;
// пояснение под полем: подписи в ряду остаются на одной линии
const BELOW: ('label' | 'input' | 'description')[] = ['label', 'input', 'description'];
const emptyLink = (id: string): TLink => ({ id, kind: 'cascade', from: '', to: '', outbound: 'vless', bridge_port: 10443, expected_exit_ip: '' });

interface ServiceUserOptions { service_user?: { const: string; title?: string }[]; message?: string }

/** Итоги C1/C2/C3 по точкам; unknown и skipped показываются как есть, а не как ок. */
function Results({ summary }: { summary?: LinkSummary }) {
  if (!summary?.checks.length) return <Status kind="unknown">{t.noResults}</Status>;
  return (
    <Table>
      <Table.Thead><Table.Tr><Table.Th w="34%">{t.cols.check}</Table.Th><Table.Th w="16%">{t.cols.point}</Table.Th><Table.Th w="16%">{t.cols.state}</Table.Th><Table.Th>{t.cols.message}</Table.Th></Table.Tr></Table.Thead>
      <Table.Tbody>
        {summary.checks.flatMap((k) => {
          const name = <Table.Td rowSpan={k.points.length || 1}>{text.overview.checks[k.kind]} ({k.kind.toUpperCase()})<div><Hint>{k.title}</Hint></div></Table.Td>;
          if (!k.points.length) return <Table.Tr key={k.check_id}>{name}<Table.Td>—</Table.Td><Table.Td><Status kind="unknown">{t.state.unknown}</Status></Table.Td><Table.Td>{t.noPoints}</Table.Td></Table.Tr>;
          return k.points.map((p, n) => (
            <Table.Tr key={`${k.check_id}/${p.point}`}>
              {n === 0 && name}
              <Table.Td>{p.point || t.byOrbit}</Table.Td><Table.Td><Status kind={p.state}>{t.state[p.state]}</Status></Table.Td><Table.Td>{p.message || '—'}</Table.Td>
            </Table.Tr>
          ));
        })}
      </Table.Tbody>
    </Table>
  );
}

export function Cascades() {
  const d = useDraft();
  const [options, setOptions] = useState<{ const: string; title?: string }[]>([]);
  const [optionsErr, setOptionsErr] = useState<string | null>(null);
  const [state, setState] = useState<LinkSummary[] | null>(null);
  const [stateErr, setStateErr] = useState<string | null>(null);
  const loadState = useCallback(() => api<{ links?: LinkSummary[] }>('/api/monitoring/state').then((r) => { setState(r.links ?? []); setStateErr(null); }, (e: Error) => setStateErr(e.message)), []);
  useEffect(() => {
    api<ServiceUserOptions>('/api/links/service-user-options').then(
      (r) => { setOptions(r.service_user ?? []); setOptionsErr(r.message ?? null); },
      () => setOptionsErr(t.optionsFailed), // маршрута может не быть или он недоступен: ввод вручную
    );
    void loadState();
  }, [loadState]);

  const top = d.topology;
  if (d.error) return <Page title={text.nav.cascades}><LoadError onRetry={() => location.reload()}>{d.error}</LoadError></Page>;
  if (!top) return <Page title={text.nav.cascades}><Loading /></Page>;
  const edit = d.setTopology;
  const add = <Button leftSection={<Ic name="add" />} onClick={() => edit({ ...top, links: [...top.links, emptyLink(nextLinkId(top.links))] })}>{t.add}</Button>;
  return (
    <Page title={text.nav.cascades} intro={t.intro}>
      <Process stage="draft" />
      <IssueList issues={d.issues} stale={d.stale} />
      {stateErr && <LoadError onRetry={() => void loadState()}>{t.results}: {stateErr}</LoadError>}
      {top.links.length === 0 && <Empty action={add}>{t.none}</Empty>}
      {top.links.map((l, i) => {
        const set = (p: Partial<TLink>) => edit({ ...top, links: top.links.map((x, n) => (n === i ? patchLink(x, p) : x)) });
        // сервер связи могли убрать из черновика: его имя остаётся видно, пока не выбран другой
        const srv = (k: 'from' | 'to') => (
          <Select label={t[k]} allowDeselect={false} value={l[k]} onChange={(v) => set({ [k]: v ?? '' })}
            data={[{ value: '', label: t.noServer }, ...new Set([...top.servers.map((s) => s.id), l[k]].filter(Boolean))]} />
        );
        const th = (k: 'failure' | 'success') => (
          <NumberInput label={t[k]} inputWrapperOrder={BELOW} description={t.thresholdHint} min={1} max={10} value={l.thresholds?.[k] ?? ''} onChange={(v) => set({ thresholds: { ...l.thresholds, [k]: numOrUndef(String(v)) } })} />
        );
        return (
          <Fieldset key={i} legend={l.id || t.noName} className={c.card}>
            <div className={c.grid}>
              <TextInput label={t.name} value={l.id} onChange={(e) => set({ id: e.target.value })} />
              {srv('from')}
              {srv('to')}
              <Select label={t.outbound} allowDeselect={false} value={l.outbound} onChange={(v) => set({ outbound: v as TLink['outbound'] })} data={['vless', 'hysteria2']} />
              <NumberInput label={t.port} value={l.bridge_port || ''} onChange={(v) => set({ bridge_port: Number(v) })} />
              <TextInput label={t.exitIp} value={l.expected_exit_ip} onChange={(e) => set({ expected_exit_ip: e.target.value })} />
              {th('failure')}
              {th('success')}
              <Autocomplete className={c.wide} inputWrapperOrder={BELOW} label={t.serviceUser} description={optionsErr ? `${t.serviceUserHint} ${optionsErr}` : t.serviceUserHint} value={l.service_user ?? ''} onChange={(v) => set({ service_user: v })}
                data={options.map((o) => o.const)} renderOption={({ option }) => { const title = options.find((o) => o.const === option.value)?.title; return title && title !== option.value ? `${option.value} (${title})` : option.value; }}
                clearable clearButtonProps={{ 'aria-label': t.clear, 'aria-hidden': false, tabIndex: 0 }} />
            </div>
            <FieldIssues issues={d.issues} path={`links[${i}]`} deep />
            <h2 className={c.h}>{t.results}</h2>
            {stateErr ? <Status kind="unknown">{text.overview.notLoaded}</Status> : !state ? <Loading /> : <Results summary={state.find((s) => s.link === l.id)} />}
            <div className={c.foot}>
              <Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} onClick={() => edit(removeLink(top, i))}>{t.remove}</Button>
              <Hint>{t.removeHint}</Hint>
            </div>
          </Fieldset>
        );
      })}
      {top.links.length > 0 && <Row>{add}</Row>}
      <DraftBar d={d} />
    </Page>
  );
}
