import { issuesAt, type Issue } from './lib.ts';
import { text } from './text.ts';
import { Ic, Status } from './ui/ui.tsx';
import c from './Issues.module.css';

export function IssueItem({ i }: { i: Issue }) {
  return (
    <li className={c.item} data-kind={i.severity}>
      <Ic name={i.severity === 'error' ? 'fail' : 'warn'} />
      <div>
        <strong>{i.severity === 'error' ? text.error : text.warning}</strong> [{i.rule}] {i.message}
        {i.hint && <div>{text.whatToDo}: {i.hint}</div>}
        <code>{i.path}</code>
      </div>
    </li>
  );
}

/** Список всех ошибок сверху экрана. */
export function IssueList({ issues, stale }: { issues: Issue[]; /** Были правки после проверки */ stale?: boolean }) {
  if (!issues.length) return stale ? null : <p><Status kind="ok">{text.noIssues}</Status></p>;
  return <ul role="alert" className={c.list}>{issues.map((i, n) => <IssueItem key={n} i={i} />)}</ul>;
}

/** Ошибки рядом с полем по path. */
export function FieldIssues({ issues, path, deep }: { issues: Issue[]; path: string; deep?: boolean }) {
  const list = issuesAt(issues, path, deep);
  return list.length ? <ul role="alert" className={c.list}>{list.map((i, n) => <IssueItem key={n} i={i} />)}</ul> : null;
}
