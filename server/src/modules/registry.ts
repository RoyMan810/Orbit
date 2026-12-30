import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ErrorObject, ValidateFunction } from 'ajv';
import { parse } from 'yaml';
import { createAjv } from '../ajv.ts';
import type { FirewallFrom } from '../hooks/runner.ts';
import { BUILTIN_ROLES } from '../topology/builtin.ts';
import { secretName, writeOnlyInSchema, writeOnlyProblems } from '../topology/secrets.ts';
import schema from './manifest.schema.json' with { type: 'json' };

export interface StackFile {
  template: string;
  path: string;
  compose?: boolean;
  /** Что делать при изменении файла: redeploy (по умолчанию), restart сервисов `services` или reload (команда `stack.reload`). */
  on_change?: 'redeploy' | 'restart' | 'reload';
  services?: string[];
}
/** Порт expose: число или параметр (role_config роли на сервере, затем modules.<id>.config, иначе default). */
export type ExposePort = number | { config_key: string; default: number };
export interface ExposeSpec {
  port: ExposePort;
  kind: 'http' | 'webhook' | 'ws';
  domain_key?: string;
  /** Только роли ядра: без домена сайта просто нет (домен Komodo: агентам хватает домена Orbit). */
  domain_optional?: boolean;
  /** Маршруты по путям на домене роли; role: другая роль того же модуля с expose. */
  routes?: { path: string; role: string; strip_prefix?: boolean }[];
  /** Пути без allow/deny (например, приёмники /hooks/); в журнале доступа остаток пути после префикса маскируется. */
  open_paths?: string[];
  /** Только роли ядра: точные пути, открытые всем, на другой порт той же роли (WebSocket агентов Komodo). */
  open_ports?: { path: string; port: number }[];
  /** Сайт только с адресов администратора и серверов топологии (allow-список), как интерфейсы контроллера. */
  admin_only?: boolean;
  /** Тело запроса без предела ingress и без буферизации (копии бэкапов в сотни МБ); предел проверяет само приложение. */
  large_uploads?: boolean;
}
/** Фактический порт expose по параметрам роли и модуля (те же правила, что у ports[] с config_key). */
export function exposePort(e: ExposeSpec, roleConfig?: Record<string, unknown>, moduleConfig?: Record<string, unknown>): number {
  return resolvePort(e.port, roleConfig, moduleConfig);
}
/** Порт из числа или параметра: role_config роли, затем modules.<id>.config, иначе default. */
export function resolvePort(port: ExposePort, roleConfig?: Record<string, unknown>, moduleConfig?: Record<string, unknown>): number {
  if (typeof port === 'number') return port;
  const own = roleConfig?.[port.config_key];
  const v = typeof own === 'number' ? own : moduleConfig?.[port.config_key];
  return typeof v === 'number' ? v : port.default;
}
/** Статическое правило файрвола роли: порт, протокол и допустимые источники. */
export type FirewallDecl = ({ port: number } | { config_key: string; default: number }) & { proto: 'tcp' | 'udp'; from: FirewallFrom; skip_without_address?: boolean };
export interface PortSpec {
  port: number;
  proto: 'tcp' | 'udp';
}
/** Порт роли: фиксированный или из параметров (role_config роли на сервере, затем modules.<id>.config, иначе default). */
export type RolePortSpec = PortSpec | { config_key: string; default: number; proto: 'tcp' | 'udp' };
export interface Requirement {
  capability: string;
  min?: string | number;
  /** Имя секрета потребителя; значение выдаёт хук grant поставщика. */
  secret?: string;
  /** Права для хука grant (ядро их не толкует). */
  scopes?: string[];
}
export interface Provision {
  capability: string;
}
export interface RoleSpec {
  /** Название для сообщений: «Панель Remnawave»; согласуется с «не работает». */
  title?: string;
  description?: string;
  stack?: {
    run_directory: string;
    project_name: string;
    files: StackFile[];
    secrets?: string[];
    /** Секреты только для хуков (не в .env): хук может вернуть их в secrets, ядро сохранит Variable сразу. */
    hook_secrets?: string[];
    /** Секреты из secrets, значения которых записывает ядро Orbit (приёмники, цели пробы), а не хук модуля. */
    core_secrets?: string[];
    /** Шаблон переменных окружения стека: заменяет строки ИМЯ=[[VARIABLE]] по secrets. */
    env_template?: string;
    /** Перезагрузка без перезапуска контейнера: `docker compose exec <service> sh -c <command>` или `host_command` на хосте в run_directory. Строки только из манифеста. */
    reload?: { service: string; command: string; host_command?: never } | { host_command: string; service?: never; command?: never };
    /** Секреты формы модуля (writeOnly) доступны в pre_deploy через контекст admin_secrets; смена даёт деплой без перезапуска. */
    admin_secrets?: boolean;
    /** Суточная команда планировщика на хосте в run_directory (например, перезагрузка после продления сертификата); строка только из манифеста. */
    scheduled_reload?: { host_command: string };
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
  /** JSON Schema параметров экземпляра роли (servers[].role_config.<роль>). */
  config_schema?: string;
  network_mode?: string;
  /** Перезапуск роли требует отдельного подтверждения (например, панель). */
  restart_dangerous?: boolean;
  /** Как войти в сайт роли: ключ параметра модуля с именем и имя пароля из secrets или hook_secrets. */
  login?: { username_key: string; password_secret: string };
  /** Роли нужен адрес сервера: без корректного адреса топология невалидна (R1). По умолчанию false. */
  requires_address?: boolean;
  /** Роль требует на том же сервере другую роль (R1). */
  requires_role?: string;
  /** Правила файрвола роли; сервер с manage получает их автоматически. */
  firewall?: FirewallDecl[];
  /** link-from: ядро ставит роль на серверы, стоящие `from` связи links[], если модуль включён; вручную роль не назначается.
   *  has-backup: на серверы, где есть роль с непустым backup, и на контроллер. */
  placement?: 'link-from' | 'has-backup';
  /** Что бэкапить у роли (modules/backup/job.schema.json). Имена контейнеров и томов из шаблонов модуля. */
  backup?: RoleBackup;
  /** Тома с данными и секреты, привязанные к ним: без секрета существующий том не прочитать. */
  data?: RoleData;
  /** Роль мигрирует БД при старте: откат образа без восстановления БД невозможен. */
  migrates_on_start?: boolean;
  /** Роль, чей сбой должен быть видимым: сервер с ней не стоит делать точкой наблюдения (R8, предупреждение). */
  avoid_monitoring_point?: boolean;
  /** Хук options роли отдаёт options.service_user для экрана Каскады. */
  link_options?: boolean;
  /** Секреты, которые хук checks получает в фоне из файла секретов контроллера. */
  checks_secrets?: string[];
  /** Названия токенов роли (из stack.secrets, hook_secrets или requires[].secret) для экрана «Секреты». Секреты из hook_secrets перевыпускаются сразу. */
  tokens?: Record<string, { title: string; what: string; used_by?: string }>;
  /** Секреты, которые хуки обновления получают в фоне из файла секретов контроллера; подмножество secrets и hook_secrets. */
  update_secrets?: string[];
  /** Шаблон Handlebars проверок мониторинга роли (рендерит и вызывает хук checks другая задача). */
  checks?: string;
}
export interface RoleData {
  /** Полные имена томов Docker, как их создаёт Docker Compose. */
  volumes: string[];
  /** Имена секретов из stack.secrets роли. */
  secrets: string[];
}
export interface RoleBackup {
  /** image: только у принятой роли (render/context.ts), образ её работающей БД. */
  postgres?: { name: string; container: string; database: string; user: string; image?: string; verify_tables?: string[]; migrations_table?: string }[];
  /** Имена томов Docker (как в шаблоне стека). */
  volumes?: string[];
  /** Данные для восстановления: пути файлов и каталогов относительно run_directory стека (например data, uploads); каталоги заменяются целиком. */
  files?: string[];
  /** Файлы только для сравнения по хешу при восстановлении (например .env: секреты живут в Komodo, не перезаписываются). */
  compare_files?: string[];
  /** Контейнеры приложения, которые останавливаются на время восстановления. */
  stop?: string[];
  /** Только у принятой роли: найденные пути на хосте вместо run_directory/<имя>. */
  paths?: Record<string, string>;
}
export interface EnvParam { name: string; title: string; /** Регулярное выражение всего значения. */ pattern: string; /** Выбор вместо ввода. */ values?: string[]; secret?: boolean; /** О чём предупредить в форме и в плане. */ note?: string }
/** Признаки роли для принятия существующей установки. */
export interface DetectRole {
  /** Репозитории образа главного контейнера, без тега, docker.io и library. */
  images: string[];
  /** Значения метки org.opencontainers.image.source (образ, собранный на сервере). */
  sources?: string[];
  /** Переменная env контейнера с версией; должна быть в public_env. */
  version_env?: string;
  /** Откуда приложение берёт базу: первая непустая переменная контейнера. Из адреса postgres:// на сервере читается только имя базы. */
  database_env?: string[];
  companions?: { images: string[]; kind: 'postgres' | 'other'; required: boolean }[];
  /** Каталоги данных: имя из backup.files роли -> куда каталог смонтирован в главном контейнере. */
  paths?: Record<string, string>;
  /** Параметры .env принятой установки, которые Orbit может менять на уровне «Управление». secret: имя из secrets роли, наружу не показывается. */
  env?: EnvParam[];
  /** Файлы, по которым узнаётся статика роли, раздаваемая своим веб-сервером (нужны все). */
  static_files?: string[];
}
export interface DetectSpec {
  /** Имена несекретных переменных: только их значения читаются на сервере. */
  public_env?: string[];
  /** Секрет, который администратор вводит при принятии: name из hook_secrets или secrets роли role. */
  secret?: { name: string; role: string; title: string; description: string };
  roles: Record<string, DetectRole>;
}
export type HookName = 'firewall' | 'install' | 'wire' | 'grant' | 'health' | 'discover' | 'adopt' | 'upgrade_pre' | 'upgrade_post' | 'remove' | 'options' | 'checks';
export interface ModuleManifest {
  id: string;
  /** Название модуля для сообщений: «Remnawave». */
  title?: string;
  version: string;
  roles: Record<string, RoleSpec>;
  /** Готовые наборы сервисов для мастера нового сервера; роли этого же модуля. */
  presets?: { title: string; roles: string[] }[];
  requires?: Requirement[];
  provides?: Provision[];
  config_schema?: string;
  detect?: DetectSpec;
  hooks?: Partial<Record<HookName, string>>;
  /** Хук grant модуля понимает перевыпуск (grant.rotate, revoke) и возвращает uuid токенов. Без этого кнопки нет. */
  grant_rotation?: boolean;
  /** Таймаут хука модуля, секунды (по умолчанию в runHook 60). */
  hooks_timeout_s?: number;
  monitoring?: { hook_secret?: string; probe_targets?: string[]; web_role?: string; web_port_key?: string };
  images?: string;
  compatibility?: string;
  /** Источники новых версий образов: ядро не знает имён проектов, всё объявляет модуль. */
  updates?: { sources: { image: string; github: string; tag_prefix?: string; release_prefix?: string; version_from?: 'releases' | 'tags'; compat_key?: string }[] };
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
  /** Копия параметров модуля с подставленными default из config_schema (без схемы: копия как есть). */
  configWithDefaults(id: string, config: Record<string, unknown> | undefined): Record<string, unknown>;
  /** Разобранная config_schema роли. */
  roleConfigSchema(id: string, role: string): Record<string, unknown> | undefined;
  /** Ошибки параметров экземпляра роли по её config_schema. */
  validateRoleConfig(id: string, role: string, config: unknown): ErrorObject[];
  /** Копия параметров экземпляра роли с подставленными default. */
  roleConfigWithDefaults(id: string, role: string, config: Record<string, unknown> | undefined): Record<string, unknown>;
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

/** Поле обязательно на всём пути и без default (Ajv подставил бы его в пустую форму): иначе стек запустится со ссылкой на Variable, которой нет. */
function requiredAlong(schema: Record<string, unknown>, path: string[]): boolean {
  let node = schema;
  return path.every((key) => {
    const ok = Array.isArray(node.required) && node.required.includes(key);
    node = (node.properties as Record<string, Record<string, unknown>> | undefined)?.[key] ?? {};
    return ok && !('default' in node);
  });
}

function fmt(e: ErrorObject): string {
  const where = e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]') || '(корень)';
  if (e.keyword === 'additionalProperties') return `${where}: лишнее поле "${(e.params as { additionalProperty: string }).additionalProperty}"`;
  if (e.keyword === 'if') return `${where}: ports допустимы только при network_mode: host (R3); остальные роли публикуются через expose и ingress`;
  if (e.keyword === 'required') return `${where}: нет обязательного поля "${(e.params as { missingProperty: string }).missingProperty}"`;
  return `${where}: ${e.message}`;
}

/** Названия для сообщений: 'remnawave' и 'remnawave.panel'; без title остаётся идентификатор. */
export const moduleNames = (registry: ModuleRegistry): Record<string, string> =>
  Object.fromEntries(registry.list().flatMap((m) => [[m.id, m.title ?? m.id], ...Object.entries(m.roles).map(([r, x]) => [`${m.id}.${r}`, x.title ?? `${m.id}.${r}`])]));

export function loadModules(dir: string): ModuleRegistry {
  const errors: string[] = [];
  const modules = new Map<string, ModuleManifest>();
  const owners = new Map<string, { module: ModuleManifest; role: RoleSpec }>();
  const configs = new Map<string, { schema: Record<string, unknown>; validate: ValidateFunction }>();
  // useDefaults меняет проверяемые данные, поэтому проверяется всегда копия
  const ajv = createAjv(true, true);
  const roleConfigs = new Map<string, { schema: Record<string, unknown>; validate: ValidateFunction }>();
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
    const formSecrets = new Map<string, { field: string; required: boolean }>();
    if (m.config_schema) {
      const abs = checkFile('config_schema', m.config_schema);
      if (abs) {
        try {
          const parsed = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
          const secrets = writeOnlyInSchema(parsed);
          for (const f of secrets) {
            if (f.schema.type !== 'string') err('config_schema', `writeOnly-поле ${f.path.join('.')} должно иметь type: string`);
            // секреты словаря ('*') зависят от данных, в stack.secrets их заранее не назвать
            if (!f.path.includes('*')) formSecrets.set(secretName(f.path), { field: f.path.join('.'), required: requiredAlong(parsed, f.path) });
          }
          const problems = writeOnlyProblems(parsed, new Set(secrets.map((f) => f.schema)));
          for (const p of problems.other) err('config_schema', p);
          for (const at of problems.unseen) {
            err('config_schema', `writeOnly в ${at} Orbit не распознает (секрет попал бы в базу открытым текстом): допустимы только properties и additionalProperties`);
          }
          configs.set(m.id, { schema: parsed, validate: ajv.compile(parsed) });
        } catch (e) {
          err('config_schema', `невалидная JSON Schema: ${(e as Error).message}`);
        }
      }
    }
    for (const [rn, role] of Object.entries(m.roles)) {
      const files = role.stack?.files ?? [];
      files.forEach((f, i) => checkFile(`roles.${rn}.stack.files[${i}].template`, f.template));
      if (files.some((f) => f.on_change === 'reload') && !role.stack?.reload) err(`roles.${rn}.stack`, 'есть файл с on_change: reload, но нет stack.reload');
      // requires[].secret снимает проверку только со своего секрета
      const granted = new Set([...(role.requires ?? []), ...(m.requires ?? [])].flatMap((r) => (r.secret ? [r.secret] : [])).concat(role.stack?.core_secrets ?? []));
      if (!m.hooks?.install && !m.hooks?.wire) {
        for (const s of role.stack?.secrets ?? []) {
          const form = formSecrets.get(s);
          if (granted.has(s) || form?.required) continue;
          err(`roles.${rn}.stack.secrets`, form
            ? `поле ${form.field} (секрет "${s}") должно быть обязательным и без default, или уберите секрет из stack.secrets`
            : `секрет "${s}" некому выдать: у модуля нет хука install или wire (и нет requires[].secret: "${s}")`);
        }
      }
      for (const s of role.data?.secrets ?? []) if (!role.stack?.secrets?.includes(s)) err(`roles.${rn}.data.secrets`, `секрет "${s}" не объявлен в stack.secrets роли`);
      const own = new Set([...(role.stack?.secrets ?? []), ...(role.stack?.hook_secrets ?? [])]);
      for (const f of ['checks_secrets', 'update_secrets'] as const) {
        for (const s of role[f] ?? []) if (!own.has(s)) err(`roles.${rn}.${f}`, `секрет "${s}" не объявлен в stack.secrets или stack.hook_secrets роли`);
      }
      const password = role.login?.password_secret;
      if (password && !own.has(password)) err(`roles.${rn}.login.password_secret`, `секрет "${password}" не объявлен в stack.secrets или stack.hook_secrets роли`);
      if (files.filter((f) => f.compose).length > 1) err(`roles.${rn}.stack.files`, 'compose: true указан у нескольких файлов, нужен не более чем один');
      const paths = new Set<string>();
      for (const f of files) {
        if (paths.has(f.path)) err(`roles.${rn}.stack.files`, `путь "${f.path}" повторяется`);
        paths.add(f.path);
      }
      [role.expose ?? []].flat().forEach((e, i) => {
        if (e.kind === 'ws' && e.routes?.length) err(`roles.${rn}.expose[${i}].routes`, 'маршруты допустимы только у expose вида http и webhook');
        const seen = new Set<string>();
        for (const r of e.routes ?? []) {
          if (seen.has(r.path)) err(`roles.${rn}.expose[${i}].routes`, `путь "${r.path}" повторяется`);
          seen.add(r.path);
          const target = m.roles[r.role];
          if (!target) err(`roles.${rn}.expose[${i}].routes`, `роль "${r.role}" не объявлена в модуле "${m.id}"`);
          else if ([target.expose ?? []].flat().length === 0) err(`roles.${rn}.expose[${i}].routes`, `у роли "${r.role}" нет expose: порт для маршрута "${r.path}" взять негде`);
        }
      });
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
    for (const [rn, role] of Object.entries(m.roles)) {
      if (role.checks) checkFile(`roles.${rn}.checks`, role.checks);
      if (role.stack?.env_template) checkFile(`roles.${rn}.stack.env_template`, role.stack.env_template);
      if (role.config_schema) {
        const abs = checkFile(`roles.${rn}.config_schema`, role.config_schema);
        if (abs) {
          try {
            const parsed = JSON.parse(readFileSync(abs, 'utf8')) as Record<string, unknown>;
            const problems = writeOnlyProblems(parsed);
            if (problems.unseen.length) err(`roles.${rn}.config_schema`, 'writeOnly поддерживается только в config_schema модуля, не роли');
            for (const p of problems.other) err(`roles.${rn}.config_schema`, p);
            roleConfigs.set(`${m.id}/${rn}`, { schema: parsed, validate: ajv.compile(parsed) });
          } catch (e) {
            err(`roles.${rn}.config_schema`, `невалидная JSON Schema: ${(e as Error).message}`);
          }
        }
      }
    }
    (m.presets ?? []).forEach((p, i) => {
      for (const r of p.roles) if (!m.roles[r]) err(`presets[${i}].roles`, `роль "${r}" не объявлена в модуле "${m.id}"`);
    });
    for (const [rn, spec] of Object.entries(m.detect?.roles ?? {})) {
      if (!m.roles[rn]) err(`detect.roles.${rn}`, `роль не объявлена в модуле "${m.id}"`);
      for (const name of Object.keys(spec.paths ?? {})) if (!m.roles[rn]?.backup?.files?.includes(name)) err(`detect.roles.${rn}.paths`, `"${name}" нет в backup.files роли`);
      for (const e of spec.env ?? []) {
        if (e.secret && !m.roles[rn]?.stack?.secrets?.includes(e.name)) err(`detect.roles.${rn}.env`, `секрет "${e.name}" не объявлен в stack.secrets роли`);
        try { new RegExp(e.pattern); } catch { err(`detect.roles.${rn}.env`, `"${e.name}": неверное регулярное выражение`); }
      }
    }
    const ask = m.detect?.secret;
    const holder = ask && m.roles[ask.role]?.stack;
    if (ask && ![...(holder?.secrets ?? []), ...(holder?.hook_secrets ?? [])].includes(ask.name)) err('detect.secret', `секрет "${ask.name}" не объявлен у роли "${ask.role}"`);
    for (const [h, rel] of Object.entries(m.hooks ?? {})) checkFile(`hooks.${h}`, rel);
    if (m.grant_rotation && !m.hooks?.grant) err('grant_rotation', 'объявлен перевыпуск, но нет хука hooks.grant');
    for (const k of ['images', 'compatibility'] as const) if (m[k]) checkFile(k, m[k]);
    modules.set(m.id, m);
  }
  // firewall.from = role:<роль>: роль должна быть известна (роль модуля, ingress или встроенная)
  const knownRoles = new Set([...Object.keys(BUILTIN_ROLES), INGRESS_ROLE, ...[...modules.values()].flatMap((m) => Object.keys(m.roles))]);
  for (const m of modules.values()) {
    for (const [rn, role] of Object.entries(m.roles)) {
      (role.firewall ?? []).forEach((f, i) => {
        const ref = f.from.startsWith('role:') ? f.from.slice(5) : null;
        if (ref !== null && !knownRoles.has(ref)) errors.push(`modules/${m.id}/module.yaml: roles.${rn}.firewall[${i}].from: роль "${ref}" неизвестна`);
      });
    }
  }
  if (errors.length) throw new ModuleLoadError(errors);
  type Compiled = { validate: ValidateFunction } | undefined;
  const check = (c: Compiled, config: unknown): { data: unknown; errors: ErrorObject[] } => {
    const data = structuredClone(config ?? {});
    return { data, errors: c && !c.validate(data) ? [...(c.validate.errors ?? [])] : [] };
  };
  const defaulted = (c: Compiled, config: Record<string, unknown> | undefined) => check(c, config).data as Record<string, unknown>;
  return {
    get: (id) => modules.get(id),
    list: () => [...modules.values()],
    roleOwner: (r) => owners.get(r),
    dirOf: (id) => join(root, id),
    configSchema: (id) => configs.get(id)?.schema,
    validateConfig: (id, config) => check(configs.get(id), config).errors,
    configWithDefaults: (id, config) => defaulted(configs.get(id), config),
    roleConfigSchema: (id, role) => roleConfigs.get(`${id}/${role}`)?.schema,
    validateRoleConfig: (id, role, config) => check(roleConfigs.get(`${id}/${role}`), config).errors,
    roleConfigWithDefaults: (id, role, config) => defaulted(roleConfigs.get(`${id}/${role}`), config),
  };
}
