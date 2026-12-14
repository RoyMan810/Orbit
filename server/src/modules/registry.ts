import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { parse } from 'yaml';
import { createAjv } from '../ajv.ts';
import { BUILTIN_ROLES } from '../topology/builtin.ts';
import schema from './manifest.schema.json' with { type: 'json' };

export interface StackFile {
  template: string;
  path: string;
  compose?: boolean;
  /** Что делать при изменении файла: redeploy (по умолчанию), restart сервисов `services` или reload (команда `stack.reload`). */
  on_change?: 'redeploy' | 'restart' | 'reload';
  services?: string[];
}
export interface ExposeSpec {
  port: number;
  kind: 'http' | 'webhook' | 'ws';
  domain_key?: string;
}
export interface PortSpec {
  port: number;
  proto: 'tcp' | 'udp';
}
/** Порт роли: фиксированный или из параметров модуля (modules.<id>.config.<config_key>, иначе default). */
export type RolePortSpec = PortSpec | { config_key: string; default: number; proto: 'tcp' | 'udp' };
export interface Requirement {
  capability: string;
  min?: string | number;
}
export interface Provision {
  capability: string;
}
export interface RoleSpec {
  description?: string;
  stack?: {
    run_directory: string;
    project_name: string;
    files: StackFile[];
    secrets?: string[];
    /** Перезагрузка без перезапуска контейнера: `docker compose exec <service> sh -c <command>` или `host_command` на хосте в run_directory. Строки только из манифеста. */
    reload?: { service: string; command: string; host_command?: never } | { host_command: string; service?: never; command?: never };
    /** Шаблон Handlebars команды shell перед compose up (config.pre_deploy стека); рендерится ядром. */
    pre_deploy?: string;
    /** То же после compose up (config.post_deploy). */
    post_deploy?: string;
  };
  expose?: ExposeSpec | ExposeSpec[];
  /** Порты, занимаемые ролью на хосте (R5). */
  ports?: RolePortSpec[];
  requires?: Requirement[];
  provides?: Provision[];
  optional?: boolean;
  network_mode?: string;
  /** Перезапуск роли требует отдельного подтверждения (например, панель). */
  restart_dangerous?: boolean;
}
export type HookName = 'install' | 'wire' | 'health' | 'discover' | 'adopt' | 'upgrade_pre' | 'upgrade_post' | 'remove' | 'options';
export interface ModuleManifest {
  id: string;
  version: string;
  roles: Record<string, RoleSpec>;
  requires?: Requirement[];
  provides?: Provision[];
  config_schema?: string;
  firewall?: (PortSpec & { from?: string })[];
  backup?: Record<string, unknown>;
  checks?: string;
  detect?: Record<string, unknown>;
  hooks?: Partial<Record<HookName, string>>;
  images?: string;
  compatibility?: string;
}

export interface ModuleRegistry {
  get(id: string): ModuleManifest | undefined;
  list(): ModuleManifest[];
  /** Единственный модуль, владеющий ролью (R1). У роли ingress владельца нет: её объявляет каждый модуль ingress-*. */
  roleOwner(role: string): { module: ModuleManifest; role: RoleSpec } | undefined;
  /** Каталог модуля (для чтения config_schema и шаблонов). */
  dirOf(id: string): string;
  /** Разобранная config_schema модуля (читается один раз при загрузке). */
  configSchema(id: string): Record<string, unknown> | undefined;
  /** Ошибки параметров модуля по его config_schema; пусто, если схемы нет или всё верно. */
  validateConfig(id: string, config: unknown): ErrorObject[];
}

export class ModuleLoadError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(`Ошибки загрузки модулей:\n${errors.join('\n')}`);
    this.name = 'ModuleLoadError';
    this.errors = errors;
  }
}

const validateManifest = createAjv().compile(schema);
const INGRESS_ROLE = 'ingress';

function fmt(e: ErrorObject): string {
  const where = e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]') || '(корень)';
  if (e.keyword === 'additionalProperties') return `${where}: лишнее поле "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  if (e.keyword === 'if') return `${where}: ports допустимы только при network_mode: host (R3); остальные роли публикуются через expose и ingress`;
  if (e.keyword === 'required') return `${where}: нет обязательного поля "${(e.params as { missingProperty: string }).missingProperty}"`;
  return `${where}: ${e.message}`;
}

export function loadModules(dir: string): ModuleRegistry {
  const errors: string[] = [];
  const modules = new Map<string, ModuleManifest>();
  const owners = new Map<string, { module: ModuleManifest; role: RoleSpec }>();
  const configs = new Map<string, { schema: Record<string, unknown>; validate: ValidateFunction }>();
  const ajv = createAjv(true);
  const root = resolve(dir);

  if (!existsSync(root) || !statSync(root).isDirectory()) throw new ModuleLoadError([`Каталог модулей не найден: ${root}`]);
  // файлы в корне (README) пропускаются: модуль это только каталог с module.yaml
  const names = readdirSync(root).filter((n) => existsSync(join(root, n, 'module.yaml'))).sort();
  for (const name of names) {
    const label = `modules/${name}/module.yaml`;
    const modDir = join(root, name);
    const realModDir = realpathSync(modDir);
    const err = (path: string, msg: string) => errors.push(`${label}: ${path}: ${msg}`);
    let raw: unknown;
    try {
      raw = parse(readFileSync(join(modDir, 'module.yaml'), 'utf8'));
    } catch (e) {
      errors.push(`${label}: не разобран YAML: ${(e as Error).message}`);
      continue;
    }
    if (!validateManifest(raw)) {
      for (const e of validateManifest.errors ?? []) errors.push(`${label}: ${fmt(e)}`);
      continue;
    }
    const m = raw as unknown as ModuleManifest;
    if (m.id !== name) err('id', `"${m.id}" не совпадает с именем каталога "${name}"`);

    // файл модуля должен лежать внутри его каталога (в том числе после раскрытия симлинков)
    const checkFile = (path: string, rel: string): string | undefined => {
      const abs = resolve(modDir, rel);
      if (!abs.startsWith(modDir + sep)) return void err(path, `путь "${rel}" выходит за каталог модуля`);
      if (!existsSync(abs) || !statSync(abs).isFile()) return void err(path, 'файл не найден');
      if (!realpathSync(abs).startsWith(realModDir + sep)) return void err(path, `путь "${rel}" через символическую ссылку выходит за каталог модуля`);
      return abs;
    };
    for (const [rn, role] of Object.entries(m.roles)) {
      const files = role.stack?.files ?? [];
      files.forEach((f, i) => checkFile(`roles.${rn}.stack.files[${i}].template`, f.template));
      if (files.some((f) => f.on_change === 'reload') && !role.stack?.reload) err(`roles.${rn}.stack`, 'есть файл с on_change: reload, но нет stack.reload');
      if ((role.stack?.secrets?.length ?? 0) > 0 && !m.hooks?.install && !m.hooks?.wire) err(`roles.${rn}.stack.secrets`, 'секреты роли некому выдать: у модуля нет хука install или wire');
      if (files.filter((f) => f.compose).length > 1) err(`roles.${rn}.stack.files`, 'compose: true указан у нескольких файлов, нужен не более чем один');
      const paths = new Set<string>();
      for (const f of files) {
        if (paths.has(f.path)) err(`roles.${rn}.stack.files`, `путь "${f.path}" повторяется`);
        paths.add(f.path);
      }
      if (rn in BUILTIN_ROLES) {
        err(`roles.${rn}`, `имя роли занято ядром Orbit`);
        continue;
      }
      if (rn === INGRESS_ROLE) {
        // общая роль: её объявляют только модули ingress-*, дублей и владельца нет
        if (!m.id.startsWith('ingress-')) err(`roles.${rn}`, 'роль ingress разрешена только модулям ingress-* (R4)');
        continue;
      }
      const prev = owners.get(rn);
      if (prev) err(`roles.${rn}`, `роль уже объявлена в модуле "${prev.module.id}" (R1)`);
      else owners.set(rn, { module: m, role });
    }
    for (const [h, rel] of Object.entries(m.hooks ?? {})) checkFile(`hooks.${h}`, rel);
    for (const k of ['checks', 'images', 'compatibility'] as const) if (m[k]) checkFile(k, m[k]);
    if (m.config_schema) {
      const abs = checkFile('config_schema', m.config_schema);
      if (abs) {
        try {
          const parsed = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
          configs.set(m.id, { schema: parsed, validate: ajv.compile(parsed) });
        } catch (e) {
          err('config_schema', `невалидная JSON Schema: ${(e as Error).message}`);
        }
      }
    }
    modules.set(m.id, m);
  }
  if (errors.length) throw new ModuleLoadError(errors);
  return {
    get: (id) => modules.get(id),
    list: () => [...modules.values()],
    roleOwner: (r) => owners.get(r),
    dirOf: (id) => join(root, id),
    configSchema: (id) => configs.get(id)?.schema,
    validateConfig: (id, config) => {
      const c = configs.get(id);
      return c && !c.validate(config) ? [...(c.validate.errors ?? [])] : [];
    },
  };
}
