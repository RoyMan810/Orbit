import { useEffect, useState } from 'react';
import { Button } from '@mantine/core';
import { api } from './api.ts';
import type { SharedDraft } from './draft.tsx';
import { ADDRESS_PATH, fixFor, SSH_PATH } from './fixes.ts';
import { fieldHref, issuesAt, type Issue } from './lib.ts';
import { Link } from './nav.tsx';
import { text } from './text.ts';
import { Hint, Ic, Status } from './ui/ui.tsx';
import c from './Issues.module.css';

// один запрос на всех, кто спросил одновременно: чтение адреса запускает команду на сервере
const pending = new Map<string, Promise<string | null>>();
function ask(url: string, pick: (r: { address: string | null; public?: boolean }) => string | null) {
  let p = pending.get(url);
  if (!p) {
    // не прочиталось: кнопки просто нет
    p = api<{ address: string | null; public?: boolean }>(url).then(pick, () => null).finally(() => pending.delete(url));
    pending.set(url, p);
  }
  return p;
}

function FixButton({ i, d }: { i: Issue; d: SharedDraft }) {
  const top = d.topology;
  const wantsMe = i.severity === 'warning' && SSH_PATH.test(i.path);
  const server = top?.servers[Number(ADDRESS_PATH.exec(i.path)?.[1] ?? -1)];
  const wanted = server && !server.address ? server.id : undefined;
  const [myAddress, setMine] = useState<string | null>(null);
  const [read, setRead] = useState<{ id: string; address: string }>();
  useEffect(() => {
    if (wantsMe) void ask('/api/auth/me', (r) => r.address).then(setMine);
    // частный адрес из таблицы маршрутов снаружи недостижим: не предлагаем
    if (wanted) void ask(`/api/servers/${encodeURIComponent(wanted)}/address`, (r) => (r.public ? r.address : null)).then((a) => a && setRead({ id: wanted, address: a }));
  }, [wantsMe, wanted]);
  const fix = top && fixFor(i, top, { myAddress, readAddress: read ? { [read.id]: read.address } : {} });
  if (!top || !fix) return null;
  const run = () => {
    const next = fix.apply(top);
    d.setTopology(next);
    void d.validate(next);
  };
  return (
    <div className={c.fix}>
      <Button size="xs" onClick={run}>{fix.label}</Button>
      {fix.warn && <Hint>{fix.warn}</Hint>}
    </div>
  );
}

export function IssueItem({ i, named, linked, d }: { i: Issue; /** Перед текстом имя сервера: в общем списке его не видно рядом */ named?: boolean; /** Ссылка на поле: список стоит не на экране этого поля */ linked?: boolean; d?: SharedDraft }) {
  return (
    <li className={c.item} data-kind={i.severity}>
      <span role="img" aria-label={i.severity === 'error' ? text.error : text.warning}><Ic name={i.severity === 'error' ? 'fail' : 'warn'} /></span>
      <div>
        {named && i.server && <strong>{i.server}: </strong>}{i.message}
        {i.hint && <div>{i.hint}</div>}
        {linked && <div><Link href={fieldHref(i.path)}>{text.toField}</Link></div>}
        {d && <FixButton i={i} d={d} />}
      </div>
    </li>
  );
}

/** Список всех ошибок. */
export function IssueList({ issues, stale, linked }: { issues: Issue[]; linked?: boolean; /** Были правки после проверки */ stale?: boolean }) {
  if (!issues.length) return stale ? null : <p><Status kind="ok">{text.noIssues}</Status></p>;
  return <ul role="alert" className={c.list}>{issues.map((i, n) => <IssueItem key={n} i={i} named linked={linked} />)}</ul>;
}

/** Ошибки рядом с полем по path. d: черновик, который здесь можно править; тогда у однозначных случаев есть кнопка. */
export function FieldIssues({ issues, path, deep, d }: { issues: Issue[]; path: string; deep?: boolean; d?: SharedDraft }) {
  const list = issuesAt(issues, path, deep);
  return list.length ? <ul role="alert" className={c.list}>{list.map((i, n) => <IssueItem key={n} i={i} d={d} />)}</ul> : null;
}
