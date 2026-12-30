// Требования к текстам замечаний (проект консоли, «Предупреждения и уведомления»): без кодов правил, путей и имён из кода.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { BUILTIN_ROLES } from '../src/topology/builtin.ts';
import type { ModuleRegistry } from '../src/modules/registry.ts';

const CODE = /(?<![A-Za-z0-9_])(R[1-8]|C[1-4])(?![A-Za-z0-9_])/;
const PATH = /\b(servers|firewall|domains|modules|links|monitoring|notifications|backups|maintenance)(\[[^\]]*\])?\.[a-z_]/;

/** Что не так с текстами; пустой список, если всё в порядке. limit: длина первой строки. */
export function textProblems(texts: { message: string; hint?: string }[], registries: ModuleRegistry[]): string[] {
  const names = new Set(['controller', 'ingress', 'monitoring', ...Object.keys(BUILTIN_ROLES), ...registries.flatMap((r) => r.list().flatMap((m) => Object.keys(m.roles)))]);
  const quoted = new RegExp(`["«](${[...names].filter((n) => n !== '__proto__').join('|')})["»]`);
  return texts.flatMap(({ message, hint }) => [
    ...[message, hint ?? ''].flatMap((t) => [CODE, PATH, quoted].filter((re) => re.test(t)).map((re) => `${re.source.slice(0, 20)}: ${t}`)),
    ...(message.split('\n')[0].length > 90 ? [`длиннее 90: ${message}`] : []),
  ]);
}

/** Русские строки исходника с кодом правила или путём: ловит и те замечания, до которых тесты не дошли. */
export function sourceProblems(file: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && /[а-яё]/i.test(n.text) && (CODE.test(n.text) || PATH.test(n.text))) out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest));
  return out;
}
