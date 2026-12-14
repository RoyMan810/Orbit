import { issuesAt, type Issue } from './lib.ts';
import { text } from './text.ts';

const color = { error: '#b00020', warning: '#8a6d00' } as const;

export function IssueItem({ i }: { i: Issue }) {
  return (
    <li style={{ color: color[i.severity] }}>
      <strong>{i.severity === 'error' ? text.error : text.warning}</strong> [{i.rule}] {i.message}
      {i.hint && <em> Что сделать: {i.hint}</em>} <code>{i.path}</code>
    </li>
  );
}

/** Список всех ошибок сверху экрана. */
export function IssueList({ issues }: { issues: Issue[] }) {
  if (!issues.length) return <p>{text.noIssues}</p>;
  return <ul role="alert">{issues.map((i, n) => <IssueItem key={n} i={i} />)}</ul>;
}

/** Ошибки рядом с полем по path. */
export function FieldIssues({ issues, path, deep }: { issues: Issue[]; path: string; deep?: boolean }) {
  const list = issuesAt(issues, path, deep);
  return list.length ? <ul role="alert" style={{ margin: 0 }}>{list.map((i, n) => <IssueItem key={n} i={i} />)}</ul> : null;
}
