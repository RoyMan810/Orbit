// Секреты, которые вводит администратор: поля config_schema модуля с `writeOnly: true` (ADR 0004).
// Значение уходит в секретную Variable Komodo при сохранении черновика, в топологии остаётся маркер.
import type { ModuleRegistry } from '../modules/registry.ts';
import { variableName } from '../render/context.ts';
import type { Topology } from './types.ts';

export interface SecretMarker {
  $secret: 'set';
  /** Метка смены секрета (мс эпохи): отличие от применённой топологии даёт перезапуск ролей в плане. */
  rev: number;
}

export interface SecretField {
  path: string[];
  schema: Record<string, unknown>;
  value: unknown;
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

export const isMarker = (x: unknown): x is SecretMarker => isObj(x) && x.$secret === 'set' && typeof x.rev === 'number';

/**
 * writeOnly-поля схемы на любой глубине: properties всегда, additionalProperties-словарь по ключам из данных.
 * $ref, allOf/oneOf и массивы не обходятся: writeOnly там отклоняется при загрузке модуля (writeOnlyProblems).
 */
export function secretFields(schema: Record<string, unknown>, data: unknown, path: string[] = []): SecretField[] {
  const out: SecretField[] = [];
  const obj = isObj(data) ? data : {};
  const props = isObj(schema.properties) ? schema.properties : {};
  const visit = (key: string, sub: unknown) => {
    if (!isObj(sub)) return;
    if (sub.writeOnly === true) out.push({ path: [...path, key], schema: sub, value: obj[key] });
    else out.push(...secretFields(sub, obj[key], [...path, key]));
  };
  for (const [k, s] of Object.entries(props)) visit(k, s);
  if (isObj(schema.additionalProperties)) for (const k of Object.keys(obj)) if (!(k in props)) visit(k, schema.additionalProperties);
  return out;
}

/**
 * Все writeOnly-поля схемы без данных (для проверки при загрузке манифеста): properties и additionalProperties.
 * $ref, allOf/oneOf не обходятся (как в secretFields).
 */
export function writeOnlyInSchema(schema: Record<string, unknown>, path: string[] = []): { path: string[]; schema: Record<string, unknown> }[] {
  const out: { path: string[]; schema: Record<string, unknown> }[] = [];
  const visit = (key: string, sub: unknown) => {
    if (!isObj(sub)) return;
    if (sub.writeOnly === true) out.push({ path: [...path, key], schema: sub });
    else out.push(...writeOnlyInSchema(sub, [...path, key]));
  };
  if (isObj(schema.properties)) for (const [k, s] of Object.entries(schema.properties)) visit(k, s);
  if (isObj(schema.additionalProperties)) visit('*', schema.additionalProperties);
  return out;
}

// ключи, под которыми лежат имена свойств (не ключевые слова), и ключи, под которыми лежат данные (не схемы)
const NAME_MAPS = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependencies']);
const DATA_KEYS = new Set(['default', 'const', 'enum', 'examples']);
const REF_KEYS = ['$ref', '$dynamicRef', '$recursiveRef'];

function scanSchema(schema: unknown, seen: Set<unknown>, withData: boolean) {
  const unseen: string[] = [];
  const notBoolean: string[] = [];
  const refs: { at: string; target: unknown }[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (Array.isArray(node)) return node.forEach((x, i) => walk(x, [...path, String(i)]));
    if (!isObj(node)) return;
    const at = path.join('.') || '(корень)';
    if ('writeOnly' in node && typeof node.writeOnly !== 'boolean') notBoolean.push(at);
    if (node.writeOnly === true && !seen.has(node)) unseen.push(at);
    for (const k of REF_KEYS) if (k in node) refs.push({ at, target: node[k] });
    for (const [k, v] of Object.entries(node)) {
      if (!withData && DATA_KEYS.has(k)) continue;
      if (NAME_MAPS.has(k) && isObj(v)) for (const [name, sub] of Object.entries(v)) walk(sub, [...path, k, name]);
      else walk(v, [...path, k]);
    }
  };
  walk(schema, []);
  return { unseen, notBoolean, refs };
}

/**
 * Способы, которыми секрет ушёл бы от маскировки. `seen`: поля, найденные writeOnlyInSchema.
 * `unseen`: пути `writeOnly: true` вне `seen`; `other`: прочие ошибки схемы.
 */
export function writeOnlyProblems(schema: unknown, seen: Set<unknown> = new Set()): { unseen: string[]; other: string[] } {
  let r = scanSchema(schema, seen, false);
  // $ref может указывать внутрь default и других данных: тогда это тоже схема
  if (r.refs.length) r = scanSchema(schema, seen, true);
  const other = r.notBoolean.map((at) => `writeOnly в ${at} должно быть true или false`);
  for (const { at, target } of r.refs) {
    if (typeof target !== 'string' || !target.startsWith('#')) other.push(`$ref в ${at}: допустимы только ссылки внутри схемы (#/…)`);
    else if (seen.size || r.unseen.length) other.push(`$ref в ${at} вместе с writeOnly в схеме: ссылка увела бы секрет из-под маскировки, опишите поле без $ref`);
  }
  return { unseen: r.unseen, other };
}

/** Имя секрета: путь полей в UPPER_SNAKE (всё, кроме [A-Za-z0-9], заменяется на `_`). */
export const secretName = (path: string[]): string => path.join('_').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();

export const getAt = (o: Record<string, unknown>, path: string[]): unknown => path.reduce<unknown>((a, k) => (isObj(a) ? a[k] : undefined), o);
export function setAt(o: Record<string, unknown>, path: string[], v: unknown) {
  const parent = getAt(o, path.slice(0, -1));
  if (!isObj(parent)) return;
  if (v === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = v;
}

export interface SecretWrite {
  moduleId: string;
  path: string[];
  /** Имя Variable Komodo. */
  variable: string;
  /** Значение для Variable (base64, если у поля contentEncoding: base64). */
  value: string;
}

/**
 * Разбирает топологию при сохранении. `merged`: заданные строки остаются (для проверки схемы), пустые и пропущенные
 * поля заменены маркером из прошлого черновика («не менять»). `writes`: что записать в Variables.
 */
export function collectSecretWrites(topology: Topology, prev: Topology | null, registry: ModuleRegistry): { merged: Topology; writes: SecretWrite[]; errors: string[] } {
  const merged = structuredClone(topology);
  const writes: SecretWrite[] = [];
  const errors: string[] = [];
  // разные ключи (a-b.c и a.b-c, регистр) и разные модули (test/secret_bot_token и test-secret/bot_token) могут дать одно имя Variable
  const byName = new Map<string, string>();
  for (const [id, m] of Object.entries(merged?.modules ?? {})) {
    const schema = registry.configSchema(id);
    if (!schema || !isObj(m?.config)) continue;
    const fields = secretFields(schema, m.config);
    for (const f of fields) {
      const n = variableName(id, secretName(f.path));
      const here = `modules.${id}.config.${f.path.join('.')}`;
      const other = byName.get(n);
      if (other) errors.push(`Поля ${other} и ${here} дают одно имя секрета ${n} (секреты затёрли бы друг друга); переименуйте ключ или модуль.`);
      else byName.set(n, here);
    }
    for (const f of fields) {
      const old = getAt((prev?.modules[id]?.config ?? {}) as Record<string, unknown>, f.path);
      if (isMarker(f.value)) continue;
      if (typeof f.value === 'string' && f.value !== '') {
        const b64 = f.schema.contentEncoding === 'base64';
        const where = `поле ${f.path.join('.')} модуля ${id}`;
        // K4: Komodo отвечает 400 на управляющие символы в значении Variable
        // eslint-disable-next-line no-control-regex
        if (!b64 && /[\u0000-\u001f\u007f]/.test(f.value)) {
          errors.push(`Секрет (${where}) содержит управляющие символы (например, перевод строки); Komodo такие значения не принимает.`);
          continue;
        }
        writes.push({ moduleId: id, path: f.path, variable: variableName(id, secretName(f.path)), value: b64 ? Buffer.from(f.value, 'utf8').toString('base64') : f.value });
      } else setAt(m.config, f.path, isMarker(old) ? old : undefined);
    }
  }
  return { merged, writes, errors };
}

/**
 * Заменяет введённые значения маркерами (топология для БД и ответов). `failed`: записи, которые не дошли до Komodo;
 * вместо открытого текста там остаётся прежний маркер из `prev` (или поле пусто).
 */
export function sealSecrets(merged: Topology, writes: SecretWrite[], failed: SecretWrite[] = [], prev: Topology | null = null, rev = Date.now()): Topology {
  const out = structuredClone(merged);
  for (const w of writes) setAt(out.modules[w.moduleId].config!, w.path, { $secret: 'set', rev } satisfies SecretMarker);
  for (const w of failed) {
    const old = getAt((prev?.modules[w.moduleId]?.config ?? {}) as Record<string, unknown>, w.path);
    setAt(out.modules[w.moduleId].config!, w.path, isMarker(old) ? old : undefined);
  }
  return out;
}

/** Топологии для текста различий: deadman_url секрет, виден только факт изменения. */
export function maskDeadman(before: Topology | null, after: Topology): [Topology | null, Topology] {
  const url = (t: Topology | null) => t?.notifications?.deadman_url;
  const mask = <T extends Topology | null>(t: T, note = ''): T => (url(t) ? { ...t!, notifications: { ...t!.notifications, deadman_url: `***${note}` } } : t);
  return [mask(before), mask(after, url(before) === url(after) ? '' : ' (изменён)')];
}

/** Метки смены секретов топологии: `<модуль>/<имя секрета>` → rev. */
export function markerRevs(t: Topology | null, registry: ModuleRegistry): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, m] of Object.entries(t?.modules ?? {})) {
    const schema = registry.configSchema(id);
    if (schema) for (const f of secretFields(schema, m.config)) if (isMarker(f.value)) out.set(`${id}/${secretName(f.path)}`, f.value.rev);
  }
  return out;
}

/** Ссылки `[[VARIABLE]]` на заданные (с маркером) writeOnly-поля модуля, в форме конфига: `{custom_certs: {<домен>: {key: '[[...]]'}}}`. */
export function adminSecretRefs(t: Topology, moduleId: string, registry: ModuleRegistry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const schema = registry.configSchema(moduleId);
  if (!schema) return out;
  for (const f of secretFields(schema, t.modules[moduleId]?.config)) {
    if (!isMarker(f.value)) continue;
    const parent = f.path.slice(0, -1).reduce<Record<string, unknown>>((o, k) => (o[k] ??= {}) as Record<string, unknown>, out);
    parent[f.path.at(-1)!] = `[[${variableName(moduleId, secretName(f.path))}]]`;
  }
  return out;
}

/** Имена writeOnly-секретов модуля (Variable создана при сохранении формы, а не install и не планом). */
export function adminSecretNames(t: Topology, moduleId: string, registry: ModuleRegistry): Set<string> {
  const schema = registry.configSchema(moduleId);
  return new Set(schema ? secretFields(schema, t.modules[moduleId]?.config).map((f) => secretName(f.path)) : []);
}

/**
 * Параметры для проверки по config_schema: маркер и пустая строка вынуты из данных (маркер считается заданным значением).
 * `required`: по ошибке схемы required находит writeOnly-поле и говорит, задан ли секрет (маркер) или нет.
 */
export function configForCheck(schema: Record<string, unknown>, config: Record<string, unknown>) {
  const plain = structuredClone(config);
  const fields = secretFields(schema, plain);
  for (const f of fields) if (isMarker(f.value) || f.value === '') setAt(plain, f.path, undefined);
  const required = (e: { keyword: string; instancePath: string; params: Record<string, unknown> }) => {
    if (e.keyword !== 'required') return undefined;
    const path = [...e.instancePath.split('/').slice(1), String(e.params.missingProperty)].join('\u0000');
    const f = fields.find((x) => x.path.join('\u0000') === path);
    return f && { field: f, set: isMarker(f.value) };
  };
  return { plain, required };
}
