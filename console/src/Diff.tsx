import { parseDiff } from './lib.ts';
import c from './Diff.module.css';

/** Unified diff с подсветкой +/− (без библиотек). */
export function Diff({ diff }: { diff: string }) {
  return <pre className={c.diff}>{parseDiff(diff).map((l, i) => <div key={i} data-kind={l.kind}>{l.text || ' '}</div>)}</pre>;
}
