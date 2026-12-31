// Требования к текстам замечаний (проект консоли, «Предупреждения и уведомления»): без кодов правил, путей и имён из кода.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { BUILTIN_ROLES } from '../src/topology/builtin.ts';
import type { ModuleRegistry } from '../src/modules/registry.ts';

const CODE = /(?<![A-Za-z0-9_])(R[1-8]|C[1-4])(?![A-Za-z0-9_])/;
const PATH = /\b(servers|firewall|domains|modules|links|monitoring|notifications|backups|maintenance)(\[[^\]]*\])?\.[a-z_]/;
/** Имя поля из кода: bridge_port, allow_from. */
const FIELD = /(?<![A-Za-z0-9_])[a-z]+(_[a-z]+)+(?![A-Za-z0-9_])/;

/** Лишний ключ из файла пользователя называется как есть. */
const USER_KEY = /настройка «[^»]*»/gi;

/** Что не так с текстами; пустой список, если всё в порядке. limit: длина первой строки. */
export function textProblems(texts: { message: string; hint?: string }[], registries: ModuleRegistry[]): string[] {
  const names = new Set(['controller', 'ingress', 'monitoring', ...Object.keys(BUILTIN_ROLES), ...registries.flatMap((r) => r.list().flatMap((m) => Object.keys(m.roles)))]);
  const quoted = new RegExp(`["«](${[...names].filter((n) => n !== '__proto__').join('|')})["»]`);
  return texts.flatMap(({ message, hint }) => [
    ...[message, hint ?? ''].flatMap((t) => [CODE, PATH, FIELD, quoted].filter((re) => re.test(t.replace(USER_KEY, ''))).map((re) => `${re.source.slice(0, 20)}: ${t}`)),
    ...(message.split('\n')[0].length > 90 ? [`длиннее 90: ${message}`] : []),
  ]);
}

/** Русские строки исходника с кодом правила, путём или именем поля: ловит и те замечания, до которых тесты не дошли. Шаблон берётся целиком, вместо подстановки x. */
export function scanSource(code: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    const text = ts.isStringLiteralLike(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map((s) => `x${s.literal.text}`).join('') : '';
    if (/[а-яё]/i.test(text) && [CODE, PATH, FIELD].some((re) => re.test(text))) out.push(text);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile('source.ts', code, ts.ScriptTarget.Latest));
  return out;
}
export const sourceProblems = (file: string): string[] => scanSource(readFileSync(file, 'utf8'));
