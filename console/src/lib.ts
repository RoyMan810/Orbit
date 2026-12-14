// Чистые функции Console без DOM: сопоставление ошибок по path, разбор diff, подстановка options в схему.
// Console не знает ничего про конкретные модули: всё приходит из /api/modules и черновика.

export interface Issue {
  rule: string;
  severity: 'error' | 'warning';
  path: string;
  message: string;
  hint: string;
}

export interface TServer { id: string; address?: string; roles: string[]; ingress?: string; role_config?: Record<string, Record<string, unknown>> }
export interface TModule { version?: string; auto_update?: boolean; allow_latest?: boolean; config?: Record<string, unknown> }
export interface TLink { id: string; kind: 'cascade'; from: string; to: string; outbound: 'vless' | 'hysteria2'; bridge_port: number; expected_exit_ip: string }
export interface Topology {
  version: 1;
  servers: TServer[];
  modules: Record<string, TModule>;
  domains: Record<string, string>;
  links: TLink[];
  firewall: { admin_allow_from: string[]; [k: string]: unknown };
  [k: string]: unknown;
}

export interface ModuleRole { name: string; description?: string; optional: boolean; expose?: unknown; config_schema?: Record<string, unknown> | null }
export interface ModuleInfo { id: string; version: string; roles: ModuleRole[]; config_schema: Record<string, unknown> | null }

/** Ошибки поля: точное совпадение path; deep = и вложенные (servers[0] включает servers[0].roles[1]). */
export function issuesAt(issues: Issue[], path: string, deep = false): Issue[] {
  return issues.filter((i) => i.path === path || (deep && (i.path.startsWith(`${path}.`) || i.path.startsWith(`${path}[`))));
}

/** Копия объекта без ключей. */
export function omit<T extends object>(o: T, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
}

export type DiffLine = { kind: 'add' | 'del' | 'hunk' | 'meta' | 'ctx'; text: string };

export function parseDiff(diff: string): DiffLine[] {
  return diff.split('\n').map((text): DiffLine => {
    if (text.startsWith('+++') || text.startsWith('---')) return { kind: 'meta', text };
    if (text.startsWith('@@')) return { kind: 'hunk', text };
    if (text.startsWith('+')) return { kind: 'add', text };
    if (text.startsWith('-')) return { kind: 'del', text };
    return { kind: 'ctx', text };
  });
}

type Option = string | number | boolean | { const: unknown; title?: string };

/**
 * Подставляет допустимые значения хука options (ТЗ 7, CR-18) в свойства схемы верхнего уровня:
 * скаляры -> enum, {const,title} (формат хука, как oneOf JSON Schema) -> oneOf. Ключи $schema/$id убираются: ajv формы их не разбирает.
 * shortcut: формат зафиксирован в server/src/render/README.md; ключ = имя свойства верхнего уровня, вложенные поля не поддержаны.
 */
export function applyOptions(schema: Record<string, unknown>, options: Record<string, unknown>): Record<string, unknown> {
  const rest = omit(schema, '$schema', '$id');
  const props = (rest.properties ?? {}) as Record<string, Record<string, unknown>>;
  const out: Record<string, Record<string, unknown>> = { ...props };
  for (const [key, list] of Object.entries(options)) {
    if (!out[key] || !Array.isArray(list) || list.length === 0) continue;
    const field = omit(out[key], 'enum', 'oneOf');
    out[key] = (list as Option[]).every((o) => typeof o === 'object' && o !== null)
      ? { ...field, oneOf: (list as { const: unknown; title?: string }[]).map((o) => ({ const: o.const, title: o.title ?? String(o.const) })) }
      : { ...field, enum: list };
  }
  return { ...rest, properties: out };
}

/** Добавляет роль серверу (без дублей) либо убирает её вместе с role_config. Возвращает новую топологию. */
export function setRole(t: Topology, serverId: string, role: string, on: boolean): Topology {
  return {
    ...t,
    servers: t.servers.map((s) => {
      if (s.id !== serverId) return s;
      if (on) return s.roles.includes(role) ? s : { ...s, roles: [...s.roles, role] };
      const left = omit(s.role_config ?? {}, role) as Record<string, Record<string, unknown>>;
      const next = { ...s, roles: s.roles.filter((r) => r !== role) };
      if (s.role_config) next.role_config = left;
      return next;
    }),
  };
}

/** Ключи доменов, нужные размещённым ролям (domain_key из expose), плюс уже заданные. */
export function domainKeys(t: Topology, modules: ModuleInfo[]): string[] {
  const keys = new Set(Object.keys(t.domains));
  const placed = new Set(t.servers.flatMap((s) => s.roles));
  if (placed.has('controller')) ['controller', 'komodo'].forEach((k) => keys.add(k)); // встроенная роль ядра, ТЗ 7
  for (const m of modules)
    for (const r of m.roles) {
      if (!placed.has(r.name)) continue;
      for (const e of [r.expose].flat()) {
        const k = (e as { domain_key?: string } | undefined)?.domain_key;
        if (k) keys.add(k);
      }
    }
  return [...keys];
}

export interface StepLike { server: string; stack: string }
/** Шаги по серверам и стекам, порядок появления сохраняется. */
export function groupSteps<T extends StepLike>(steps: T[]): { server: string; stacks: { stack: string; steps: T[] }[] }[] {
  const out: { server: string; stacks: { stack: string; steps: T[] }[] }[] = [];
  for (const s of steps) {
    let srv = out.find((x) => x.server === s.server);
    if (!srv) out.push((srv = { server: s.server, stacks: [] }));
    let st = srv.stacks.find((x) => x.stack === s.stack);
    if (!st) srv.stacks.push((st = { stack: s.stack, steps: [] }));
    st.steps.push(s);
  }
  return out;
}
