import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { Ajv, type ErrorObject } from 'ajv';
import { parse } from 'yaml';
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
    /** Перезагрузка службы без перезапуска контейнера: `docker compose exec <service> sh -c <command>`. Строка только из манифеста. */
    reload?: { service: string; command: string };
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
  /** Единственный модуль, владеющий ролью (R1). */
  roleOwner(role: string): { module: ModuleManifest; role: RoleSpec } | undefined;
  /** Каталог модуля (для чтения config_schema и шаблонов). */
  dirOf(id: string): string;
}

export class ModuleLoadError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(`Ошибки загрузки модулей:\n${errors.join('\n')}`);
    this.name = 'ModuleLoadError';
    this.errors = errors;
  }
}

const ajv = new Ajv({ allErrors: true });
const validateManifest = ajv.compile(schema);

function fmt(e: ErrorObject): string {
  const where = e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]') || '(корень)';
  if (e.keyword === 'additionalProperties') return `${where}: лишнее поле "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  if (e.keyword === 'required') return `${where}: нет обязательного поля "${(e.params as { missingProperty: string }).missingProperty}"`;
  return `${where}: ${e.message}`;
}

export function loadModules(dir: string): ModuleRegistry {
  const errors: string[] = [];
  const modules = new Map<string, ModuleManifest>();
  const owners = new Map<string, { module: ModuleManifest; role: RoleSpec }>();
  const root = resolve(dir);

  const names = existsSync(root) ? readdirSync(root).filter((n) => existsSync(join(root, n, 'module.yaml'))).sort() : [];
  for (const name of names) {
    const label = `modules/${name}/module.yaml`;
    const modDir = join(root, name);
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

    // файл модуля должен лежать внутри его каталога
    const checkFile = (path: string, rel: string): string | undefined => {
      const abs = resolve(modDir, rel);
      if (!abs.startsWith(modDir + sep)) return void err(path, `путь "${rel}" выходит за каталог модуля`);
      if (!existsSync(abs) || !statSync(abs).isFile()) return void err(path, 'файл не найден');
      return abs;
    };
    for (const [rn, role] of Object.entries(m.roles)) {
      role.stack?.files.forEach((f, i) => checkFile(`roles.${rn}.stack.files[${i}].template`, f.template));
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
          new Ajv().compile(JSON.parse(readFileSync(abs, 'utf8')));
        } catch (e) {
          err('config_schema', `невалидная JSON Schema: ${(e as Error).message}`);
        }
      }
    }
    modules.set(m.id, m);
  }
  if (errors.length) throw new ModuleLoadError(errors);
  return { get: (id) => modules.get(id), list: () => [...modules.values()], roleOwner: (r) => owners.get(r), dirOf: (id) => join(root, id) };
}
