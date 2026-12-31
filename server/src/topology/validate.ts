import { isIP } from 'node:net';
import { posix } from 'node:path';
import { createAjv } from '../ajv.ts';
import { nextRun } from '../backup/cron.ts';
import { msg } from '../util.ts';
import { exposePort, type ExposeSpec, type ModuleRegistry, type RoleSpec } from '../modules/registry.ts';
import { asList, autoRoles, capabilityProvider, effectiveRoles, grantNeeds, placedRoles } from '../render/context.ts';
import { BUILTIN_ROLES } from './builtin.ts';
import { configForCheck } from './secrets.ts';
import schema from './topology.schema.json' with { type: 'json' };
import { EXTERNAL_INGRESS, isAdopted, LOAD_METRICS, type Issue, type IssueRule, type Topology } from './types.ts';

const validateShape = createAjv().compile(schema);

const INGRESS_ROLE = 'ingress';
const WEB_PORTS = new Set(['80/tcp', '443/tcp']);

interface Placed {
  server: string;
  si: number;
  ri: number;
  name: string;
  role: RoleSpec;
  /** Модуль-владелец; у встроенных ролей ядра его нет. */
  moduleId?: string;
}

/** IPv4, IPv6 или имя хоста (метки a-z0-9 и дефис через точку, до 253 знаков; последняя метка не только из цифр, иначе это кривой IPv4). */
const validAddress = (a: string) =>
  (isIP(a) !== 0 && !a.includes('%')) || (a.length <= 253 && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(a) && !/(^|\.)\d+$/.test(a));

/** Адрес для requires_address: не loopback, не unspecified, без зоны IPv6 (такой адрес с других хостов недостижим). */
const reachableAddress = (a: string): boolean => {
  if (a.includes('%')) return false;
  const v = isIP(a);
  if (v === 0) return !/^localhost\.?$/i.test(a);
  if (v === 4) return !/^(127\.|0\.0\.0\.0$)/.test(a);
  // URL нормализует IPv6, в том числе IPv4-mapped: ::ffff:127.0.0.1 → [::ffff:7f00:1]
  return !/^\[(::1?|::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0))\]$/.test(new URL(`http://[${a}]`).hostname);
};

/** Источники SSH сервера: per_server.ssh.allow_from, затем firewall.ssh.allow_from, затем admin_allow_from. */
export const sshSources = (t: Topology, id: string): string[] => t.firewall.per_server?.[id]?.ssh?.allow_from ?? t.firewall.ssh?.allow_from ?? t.firewall.admin_allow_from;
/** Порт SSH сервера: per_server, затем общий, иначе 22. */
export const sshPort = (t: Topology, id: string): number => t.firewall.per_server?.[id]?.ssh?.port ?? t.firewall.ssh?.port ?? 22;


const AREAS: Record<string, string> = { domains: 'Домен', servers: 'Сервер', links: 'Каскад', firewall: 'Правила доступа', modules: 'Настройки модуля', backups: 'Бэкапы', monitoring: 'Мониторинг', maintenance: 'Окно обновления', notifications: 'Уведомления' };

/** Названия полей топологии для ошибок формы: рядом с ошибкой пропуска поля нет, а при импорте файла нет и формы. */
const FIELDS: Record<string, string> = {
  version: 'версия', servers: 'серверы', modules: 'модули', domains: 'домены', links: 'каскады', firewall: 'правила доступа',
  id: 'имя', address: 'адрес', roles: 'роли', ingress: 'веб-сервер', adopted: 'принятые установки', adopted_static: 'принятые сайты', role_config: 'параметры роли',
  project: 'проект', run_directory: 'каталог проекта', files: 'файлы Compose', level: 'уровень управления', containers: 'контейнеры', database: 'база данных', container: 'контейнер', user: 'пользователь', image: 'образ', paths: 'пути к данным', role: 'роль', root: 'каталог сайта',
  auto_update: 'автообновление', allow_latest: 'разрешить latest', config: 'настройки модуля',
  kind: 'вид связи', from: 'откуда', to: 'куда', outbound: 'протокол', bridge_port: 'порт каскада', expected_exit_ip: 'ожидаемый адрес выхода', thresholds: 'пороги', failure: 'сбоев до тревоги', success: 'успехов до восстановления', service_user: 'пользователь проверки',
  ssh: 'SSH', port: 'порт', proto: 'протокол', allow_from: 'разрешённые адреса', admin_allow_from: 'адреса администратора', per_server: 'правила серверов', manage: 'управление файрволом', delete_foreign: 'удаляемые правила', close_published: 'закрытые порты',
  schedule: 'расписание', retention: 'сколько копий хранить', daily: 'ежедневные копии', weekly: 'еженедельные копии', monthly: 'ежемесячные копии', pre_update: 'копии перед обновлением', local_dir: 'каталог копий', telegram: 'копии в Telegram',
  update_window_minutes: 'окно обновления', points: 'точки наблюдения', interval_seconds: 'интервал проверок', resources: 'пороги нагрузки', cpu: 'процессор', mem: 'память', disk: 'диск', warning: 'предупредить', critical: 'срочно', deadman_url: 'адрес внешнего контроля Orbit',
};

/** Ошибка схемы словами интерфейса: без имён полей и шаблонов из кода. */
function plain(e: { keyword: string; params: unknown }): string {
  const p = e.params as { limit?: number };
  switch (e.keyword) {
    case 'anyOf': return 'нужен IP-адрес или подсеть.';
    case 'pattern':
    case 'format': return 'формат значения не подходит.';
    case 'minimum': return `нужно значение не меньше ${p.limit}.`;
    case 'maximum': return `нужно значение не больше ${p.limit}.`;
    case 'minLength': return `нужно символов не меньше ${p.limit}.`;
    case 'maxLength': return `нужно символов не больше ${p.limit}.`;
    case 'minItems':
    case 'minProperties': return `нужно значений не меньше ${p.limit}.`;
    case 'maxItems': return `нужно значений не больше ${p.limit}.`;
    case 'uniqueItems': return 'значения повторяются.';
    case 'type': return 'значение не того вида.';
    case 'enum':
    case 'const': return 'выберите значение из списка.';
    default: return 'значение заполнено неверно.';
  }
}

/** Название поля по схеме параметров модуля или роли. */
function schemaTitle(schema: Record<string, unknown> | undefined, instancePath: string): string | undefined {
  let node = schema as { title?: unknown; properties?: Record<string, unknown>; additionalProperties?: unknown; items?: unknown } | undefined;
  for (const key of instancePath.split('/').slice(1)) node = (node?.properties?.[key] ?? (/^\d+$/.test(key) ? node?.items : node?.additionalProperties)) as typeof node;
  return instancePath && typeof node?.title === 'string' ? node.title : undefined;
}

/** Ошибка вместе с полем: у пропущенного и лишнего поля путь ajv указывает на родителя, имя берётся из params. */
function fieldError(e: { keyword: string; instancePath: string; params: unknown }, title: (instancePath: string) => string | undefined): string {
  const p = e.params as { missingProperty?: string; additionalProperty?: string };
  if (e.keyword === 'required') {
    const name = title(`${e.instancePath}/${p.missingProperty}`);
    return name ? `не заполнено «${name}».` : 'не заполнено обязательное поле.';
  }
  // лишний ключ написал сам пользователь: это его значение, а не имя из кода
  if (e.keyword === 'additionalProperties') return `лишняя настройка «${String(p.additionalProperty).slice(0, 40)}».`;
  const name = title(e.instancePath);
  return name ? `«${name}» — ${plain(e)}` : plain(e);
}

function schemaIssues(t: unknown): Issue[] {
  validateShape(t);
  // ошибки веток anyOf шумят (по одной на формат): оставляем итоговую ошибку anyOf
  const seen = new Set<string>();
  return (validateShape.errors ?? []).filter((e) => !e.schemaPath.includes('/anyOf/')).filter((e) => e.keyword !== 'anyOf' || (!seen.has(e.instancePath) && seen.add(e.instancePath))).map((e) => {
    const at = e.instancePath.split('/').slice(1);
    const path = at.join('.').replace(/\.(\d+)/g, '[$1]') || '(корень)';
    const area = AREAS[at[0]];
    const server = at[0] === 'servers' ? (t as { servers?: { id?: unknown }[] }).servers?.[Number(at[1])]?.id : undefined;
    // ключ в domains задаёт пользователь: по словарю он не ищется
    const text = fieldError(e, (p) => {
      const key = p.split('/').pop()!;
      return at[0] !== 'domains' && Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
    });
    return {
      rule: 'schema' as const,
      severity: 'error' as const,
      path,
      message: area ? `${area}: ${text}` : text[0].toUpperCase() + text.slice(1),
      hint: 'Исправьте значение.',
      ...(typeof server === 'string' ? { server } : {}),
    };
  });
}

const SYSTEM_DIR = /^\/(?:(?:bin|boot|dev|etc|home|lib\w*|media|mnt|opt|proc|root|run|sbin|srv|sys|tmp|usr|var)\/)?$/;

export interface InstalledDomains {
  controller: string;
  /** Только если он отличается от домена Orbit. */
  komodo?: string;
}

/**
 * Чистая проверка топологии по объявлениям модулей (R1-R7). Без БД и сети.
 * installed: домены, заданные при установке. Вход в Orbit и агенты серверов привязаны к ним, поэтому сменить их в топологии нельзя.
 */
export function validateTopology(t: Topology, registry: ModuleRegistry, installed?: InstalledDomains): Issue[] {
  const shape = schemaIssues(t);
  if (shape.length) return shape; // дальше доверять структуре нельзя

  const issues: Issue[] = [];
  const add = (rule: IssueRule, path: string, message: string, hint = '', server?: string) => issues.push({ rule, severity: 'error', path, message, hint, ...(server ? { server } : {}) });
  const warn = (rule: IssueRule, path: string, message: string, hint: string, server?: string) => issues.push({ rule, severity: 'warning', path, message, hint, ...(server ? { server } : {}) });

  /** Название роли из манифеста; имя из кода остаётся, только если манифест названия не даёт. */
  const titleOf = (name: string, moduleId?: string): string => {
    if (name === 'controller') return 'Контроллер Orbit';
    if (name === INGRESS_ROLE && !moduleId) return 'Веб-сервер';
    const role = moduleId ? registry.get(moduleId)?.roles[name] : registry.roleOwner(name)?.role;
    return role?.title ?? name;
  };
  const moduleTitle = (id: string) => registry.get(id)?.title ?? id;
  /** Название сайта по ключу домена: название роли, которая на нём работает. */
  const siteTitle = (key: string): string => {
    if (key === 'komodo') return 'Komodo';
    if (key === 'controller') return titleOf('controller');
    for (const m of registry.list()) {
      for (const [name, role] of Object.entries(m.roles)) if (asList<ExposeSpec>(role.expose).some((e) => e.domain_key === key)) return titleOf(name, m.id);
    }
    return key;
  };

  const fmtPath = (e: { instancePath: string }) => e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]');

  if (t.backups?.schedule !== undefined) {
    try {
      if (!nextRun(t.backups.schedule, new Date())) throw new Error('в ближайший год не сработает ни разу');
    } catch (e) {
      add('schema', 'backups.schedule', 'Неверное расписание бэкапов.', `${msg(e)}. Пять полей: минуты, часы, день, месяц, день недели; 0 3 * * * запускает каждый день в 03:00.`);
    }
  }

  const placed: Placed[] = [];
  const bySi: Placed[][] = t.servers.map(() => []);
  const seenIds = new Set<string>();

  // обязательные поля нужны, чтобы развернуть роль; принятую роль администратор развернул сам
  const notRequired = (e: { keyword: string }) => e.keyword !== 'required' && e.keyword !== 'if';
  const onlyAdopted = (id: string) => {
    const own = t.servers.flatMap((s) => s.roles.filter((r) => registry.roleOwner(r)?.module.id === id).map((r) => isAdopted(s, r)));
    return own.length > 0 && own.every(Boolean);
  };

  // модули из modules: неизвестные id и параметры по config_schema
  for (const [id, m] of Object.entries(t.modules)) {
    if (!registry.get(id)) {
      add('R1', `modules.${id}`, `Модуль ${id} не установлен.`, 'Поставьте версию Orbit, в которой он есть, или загрузите конфигурацию без него.');
      continue;
    }
    const schema = registry.configSchema(id);
    const sec = schema ? configForCheck(schema, m.config ?? {}) : null;
    const found = registry.validateConfig(id, sec?.plain ?? m.config ?? {});
    const errors = onlyAdopted(id) ? found.filter(notRequired) : found;
    // writeOnly: маркер = значение задано; required по такому полю проверяем сами, `if` (if/then) из-за него пропускаем
    const secretErrors = errors.map((e) => sec?.required(e as never));
    for (const r of secretErrors) {
      if (r && !r.set) {
        const label = typeof r.field.schema.title === 'string' ? `«${r.field.schema.title}»` : 'секретное значение';
        add('schema', `modules.${id}.config.${r.field.path.join('.')}`, `${moduleTitle(id)}: не задано ${label}.`, 'Введите значение в поле: оно сохранится как секрет и больше не покажется.');
      }
    }
    for (const [i, e] of errors.entries()) {
      if (secretErrors[i] || (e.keyword === 'if' && secretErrors.some(Boolean))) continue;
      const where = fmtPath(e);
      add('schema', `modules.${id}.config${where ? '.' + where : ''}`, `${moduleTitle(id)}: ${fieldError(e, (p) => schemaTitle(registry.configSchema(id), p))}`, 'Исправьте настройку модуля.');
    }
  }

  t.servers.forEach((s, si) => {
    if (seenIds.has(s.id)) add('R6', `servers[${si}].id`, 'Два сервера с одним именем.', 'Переименуйте один из них.', s.id);
    seenIds.add(s.id);

    const seenRoles = new Set<string>();
    s.roles.forEach((name, ri) => {
      const path = `servers[${si}].roles[${ri}]`;
      if (seenRoles.has(name)) return add('R1', path, `${titleOf(name)}: роль назначена дважды.`, 'Уберите повтор.', s.id);
      seenRoles.add(name);
      let role: RoleSpec | undefined = BUILTIN_ROLES[name];
      let moduleId: string | undefined;
      if (!role && name === INGRESS_ROLE) {
        // роль ingress берём у модуля выбранного типа; без типа или с неизвестным типом это R4
        if (!s.ingress) return add('R4', path, 'Не выбран тип веб-сервера.', 'Выберите тип, например nginx.', s.id);
        moduleId = `ingress-${s.ingress}`;
        role = registry.get(moduleId)?.roles[INGRESS_ROLE];
        if (!role) return; // неизвестный тип ingress сообщается ниже
      } else if (!role) {
        const owner = registry.roleOwner(name);
        role = owner?.role;
        moduleId = owner?.module.id;
      }
      if (role?.placement === 'has-backup') return add('R1', path, `${titleOf(name)}: Orbit ставит эту роль сам.`, 'Уберите роль: она появится, когда включены бэкапы и есть что копировать.', s.id);
      if (role?.placement === 'link-from') return add('R1', path, `${titleOf(name)}: Orbit ставит эту роль сам на вход каскада.`, 'Уберите роль и добавьте каскад, который начинается на этом сервере.', s.id);
      if (!role) return add('R1', path, `Роль ${name} неизвестна.`, 'Уберите её на странице сервера.', s.id);
      // ingress включается полем сервера, остальные модули должны быть в modules
      if (moduleId && name !== INGRESS_ROLE && !Object.hasOwn(t.modules, moduleId)) {
        add('R1', path, `${titleOf(name, moduleId)}: модуль ${moduleTitle(moduleId)} не включён.`, 'Уберите сервис на странице сервера и добавьте его снова.', s.id);
      }
      const p = { server: s.id, si, ri, name, role, moduleId };
      placed.push(p);
      bySi[si].push(p);
    });

    // автоматические роли (link-from): ri за пределами s.roles
    for (const name of autoRoles(t, registry, s.id)) {
      const owner = registry.roleOwner(name);
      if (!owner || seenRoles.has(name)) continue;
      const p = { server: s.id, si, ri: s.roles.length, name, role: owner.role, moduleId: owner.module.id };
      placed.push(p);
      bySi[si].push(p);
    }

    // requires_role: роль работает только рядом с другой ролью того же сервера
    for (const p of bySi[si]) {
      const need = p.role.requires_role;
      if (need && !bySi[si].some((x) => x.name === need)) add('R1', `servers[${si}].roles`, `Не хватает роли: ${titleOf(need)}.`, `Без неё не работает ${titleOf(p.name, p.moduleId)}. Добавьте её или уберите зависимую роль.`, s.id);
    }
    // адрес: нужен ролям с requires_address, любой заданный адрес должен быть корректным
    const needAddr = bySi[si].filter((p) => p.role.requires_address);
    const addr = s.address ?? '';
    const unreachable = !!addr && needAddr.length > 0 && validAddress(addr) && !reachableAddress(addr);
    if (addr ? !validAddress(addr) || unreachable : needAddr.length) {
      const what = !addr ? 'Не задан адрес сервера.' : unreachable ? 'По этому адресу сервер недоступен с других серверов.' : 'Адрес сервера не IP и не доменное имя.';
      const who = needAddr.length ? `Адрес нужен для: ${needAddr.map((p) => titleOf(p.name, p.moduleId)).join(', ')}. ` : '';
      add('R1', `servers[${si}].address`, what, `${who}Укажите внешний IP-адрес или доменное имя, например 203.0.113.5.`, s.id);
    }

    // параметры экземпляров ролей: роль должна стоять на этом сервере, значения проверяются по схеме роли
    const cfgs = s.role_config ?? {};
    for (const rn of Object.keys(cfgs)) {
      if (!bySi[si].some((x) => x.name === rn)) add('R1', `servers[${si}].role_config.${rn}`, `${titleOf(rn)}: параметры заданы, а роли на сервере нет.`, 'Добавьте роль или удалите её параметры.', s.id);
    }
    // каждая роль со схемой, даже без заданных параметров: обязательные поля ловятся здесь, а не хуком при применении
    for (const p of bySi[si]) {
      if (!p.moduleId) continue;
      const rn = p.name;
      const path = `servers[${si}].role_config.${rn}`;
      const cfg = cfgs[rn];
      if (!registry.roleConfigSchema(p.moduleId, rn)) {
        if (cfg && Object.keys(cfg).length) add('schema', path, `${titleOf(rn, p.moduleId)}: у роли нет параметров, а они заданы.`, 'Удалите параметры роли.', s.id);
        continue;
      }
      for (const e of registry.validateRoleConfig(p.moduleId, rn, structuredClone(cfg ?? {}))) {
        if (isAdopted(s, rn) && !notRequired(e)) continue;
        const where = fmtPath(e);
        add('schema', `${path}${where ? '.' + where : ''}`, `${titleOf(rn, p.moduleId)}: ${fieldError(e, (x) => schemaTitle(registry.roleConfigSchema(p.moduleId!, rn), x))}`, 'Исправьте параметр роли.', s.id);
      }
    }
  });

  // ---- R1/R4: ingress на серверах с expose; R5: порты
  t.servers.forEach((s, si) => {
    const mine = bySi[si];
    const exposing = mine.filter((p) => asList(p.role.expose).length > 0);
    const hasIngress = s.roles.includes(INGRESS_ROLE);
    const external = s.ingress === EXTERNAL_INGRESS;
    if (external) {
      if (hasIngress) add('R4', `servers[${si}].ingress`, 'Выбран внешний веб-сервер, но назначена и роль веб-сервера.', 'На портах 80 и 443 может работать только один. Уберите роль или выберите тип из списка.', s.id);
      if (!s.adopted?.length && !s.adopted_static?.length) add('R4', `servers[${si}].ingress`, 'Внешний веб-сервер бывает только у принятой установки.', 'Выберите тип веб-сервера из списка.', s.id);
    }
    if (exposing.length && !hasIngress && !external) {
      add('R4', `servers[${si}].roles`, 'Для сайтов этого сервера нужен веб-сервер.', `Сайты: ${exposing.map((p) => titleOf(p.name, p.moduleId)).join(', ')}. Добавьте веб-сервер или перенесите эти роли на сервер с ним.`, s.id);
    }
    if (s.ingress && !external && !hasIngress) {
      add('R4', `servers[${si}].ingress`, 'Выбран тип веб-сервера, а самого веб-сервера нет.', 'Добавьте роль веб-сервера или уберите тип.', s.id);
    }
    if (s.ingress && !external && !registry.get(`ingress-${s.ingress}`)) {
      add('R4', `servers[${si}].ingress`, `Веб-сервер ${s.ingress} не поддерживается.`, 'Выберите тип из списка.', s.id);
    }

    // expose.routes: роль-цель должна стоять на том же сервере (upstream только 127.0.0.1); у принятой роли пути направляет ingress администратора
    for (const p of exposing.filter((x) => !isAdopted(s, x.name))) {
      for (const r of new Set(asList<ExposeSpec>(p.role.expose).flatMap((e) => (e.routes ?? []).map((x) => x.role)))) {
        if (!s.roles.includes(r)) add('R4', `servers[${si}].roles`, `Не хватает роли: ${titleOf(r)}.`, `${titleOf(p.name, p.moduleId)} направляет в неё часть адресов сайта. Разместите обе на одном сервере.`, s.id);
      }
    }

    // занятые порты: ключ port/proto -> роли
    const taken = new Map<string, { role: string; configKey?: string; moduleId?: string; roleLevel?: boolean }[]>();
    const take = (key: string, role: string, configKey?: string, moduleId?: string, roleLevel?: boolean) => {
      if (!taken.has(key)) taken.set(key, []);
      taken.get(key)!.push({ role, configKey, moduleId, roleLevel });
    };
    for (const p of mine) {
      for (const port of p.role.ports ?? []) {
        if ('config_key' in port) {
          const own = s.role_config?.[p.name]?.[port.config_key];
          const v = typeof own === 'number' ? own : p.moduleId ? t.modules[p.moduleId]?.config?.[port.config_key] : undefined;
          const num = typeof v === 'number' ? v : port.default;
          const roleProps = p.moduleId ? (registry.roleConfigSchema(p.moduleId, p.name)?.properties as Record<string, unknown> | undefined) : undefined;
          take(`${num}/${port.proto}`, p.name, port.config_key, p.moduleId, !!roleProps && port.config_key in roleProps);
        } else take(`${port.port}/${port.proto}`, p.name);
      }
      for (const e of asList<ExposeSpec>(p.role.expose)) {
        const num = exposePort(e, s.role_config?.[p.name], p.moduleId ? t.modules[p.moduleId]?.config : undefined);
        if (typeof e.port === 'number') take(`${num}/tcp`, p.name);
        else {
          const roleProps = p.moduleId ? (registry.roleConfigSchema(p.moduleId, p.name)?.properties as Record<string, unknown> | undefined) : undefined;
          take(`${num}/tcp`, p.name, e.port.config_key, p.moduleId ?? undefined, !!roleProps && e.port.config_key in roleProps);
        }
      }
    }
    // bridge_port каскада занимает порт на сервере to (vless: tcp, hysteria2: udp)
    for (const l of t.links) if (l.to === s.id) take(`${l.bridge_port}/${l.outbound === 'vless' ? 'tcp' : 'udp'}`, `каскад ${l.id}`);
    const label = (u: { role: string; moduleId?: string }) => (u.role.startsWith('каскад ') ? u.role : titleOf(u.role, u.moduleId));
    const knobPlace = (u: { role: string; configKey?: string; moduleId?: string; roleLevel?: boolean }) => {
      const schema = u.roleLevel ? registry.roleConfigSchema(u.moduleId!, u.role) : registry.configSchema(u.moduleId!);
      const name = schemaTitle(schema, `/${u.configKey}`);
      return (name ? `«${name}» ` : '') + (u.roleLevel ? `в параметрах роли ${titleOf(u.role, u.moduleId)}` : `в настройках модуля ${moduleTitle(u.moduleId!)}`);
    };
    for (const [key, users] of taken) {
      if (users.length > 1) {
        const knob = users.find((u) => u.configKey);
        const hint = knob ? `Смените порт ${knobPlace(knob)} или перенесите одну из ролей на другой сервер.` : 'Смените порт одной из ролей или перенесите её на другой сервер.';
        add('R5', `servers[${si}].roles`, `Порт ${key} занят дважды.`, `Это ${users.map(label).join(' и ')}. ${hint}`, s.id);
      } else if (external && key === '443/tcp' && t.links.some((l) => users[0].role === `каскад ${l.id}`)) {
        // каскад приходит на 443 внешнего ingress, тот сам передаёт его Xray
        continue;
      } else if (WEB_PORTS.has(key) && users[0].role !== INGRESS_ROLE) {
        const knob = users[0].configKey ? ` ${knobPlace(users[0])}` : '';
        add('R5', `servers[${si}].roles`, `Порт ${key} принадлежит веб-серверу.`, `Его занимает ${label(users[0])}. Смените порт${knob} или перенесите на другой сервер.`, s.id);
      }
    }
  });

  // ---- принятые установки
  t.servers.forEach((s, si) => {
    const roles = new Set<string>();
    const projects = new Set<string>();
    const dirs = new Set<string>();
    const containers = new Set<string>();
    const dataPaths = new Set<string>();
    s.adopted?.forEach((a, ai) => {
      const path = `servers[${si}].adopted[${ai}]`;
      if (projects.has(a.project)) add('R6', `${path}.project`, 'Один проект принят дважды.', `Проект ${a.project}: оставьте одну запись.`, s.id);
      projects.add(a.project);
      const dir = posix.normalize(`${a.run_directory}/`);
      if (dirs.has(dir)) add('R6', `${path}.run_directory`, 'Один каталог указан у двух проектов.', `${a.run_directory}: у каждого проекта свой каталог.`, s.id);
      dirs.add(dir);
      const names = Object.keys(a.roles);
      if (a.level === 'manage' && names.length > 1) add('R1', `${path}.level`, 'Управление недоступно: в проекте несколько ролей.', 'Выберите уровень «Наблюдение».', s.id);
      for (const name of names) {
        const rolePath = `${path}.roles.${name}`;
        const owner = registry.roleOwner(name);
        if (!s.roles.includes(name)) add('R1', rolePath, `${titleOf(name)}: принята, а на сервере такой роли нет.`, 'Добавьте роль или уберите её из принятой установки.', s.id);
        else if (name === INGRESS_ROLE || !owner || owner.role.placement || !owner.role.stack) add('R1', rolePath, `${titleOf(name)}: эту роль принять нельзя.`, 'Принимаются роли модулей, назначаемые вручную. Уберите её из принятой установки.', s.id);
        if (roles.has(name)) add('R1', rolePath, `${titleOf(name)}: указана в двух проектах.`, 'Оставьте роль в одном проекте.', s.id);
        roles.add(name);
        a.roles[name].containers.forEach((c, ci) => {
          if (containers.has(c)) add('R6', `${rolePath}.containers[${ci}]`, 'Один контейнер указан дважды.', `Контейнер ${c} принадлежит одной роли одного проекта.`, s.id);
          containers.add(c);
        });
        const { database, paths } = a.roles[name];
        if (database && !a.roles[name].containers.includes(database.container)) add('R6', `${rolePath}.database.container`, `${titleOf(name)}: контейнер базы данных от другой роли.`, 'Укажите контейнер базы этой же роли: восстановление перезаписывает её данные.', s.id);
        const known = [...(owner?.role.backup?.files ?? []), ...(owner?.role.backup?.compare_files ?? [])];
        for (const [key, p] of Object.entries(paths ?? {})) {
          const real = posix.normalize(`${p}/`);
          if (!known.includes(key)) add('R6', `${rolePath}.paths["${key}"]`, `${titleOf(name)}: указаны лишние данные.`, 'Уберите лишний путь из принятой установки.', s.id);
          // каталог данных при восстановлении заменяется целиком; остальное (.env) только читается и у ролей одного проекта общее
          if (!owner?.role.backup?.files?.includes(key)) continue;
          if (SYSTEM_DIR.test(real)) add('R6', `${rolePath}.paths["${key}"]`, 'Системный каталог не может хранить данные роли.', `${p}: восстановление заменяет каталог целиком. Укажите каталог самой установки.`, s.id);
          if (dataPaths.has(real)) add('R6', `${rolePath}.paths["${key}"]`, 'Один путь к данным указан дважды.', `${p}: восстановление заменяет каталог целиком, у каждых данных свой путь.`, s.id);
          dataPaths.add(real);
        }
      }
    });
  });

  // ---- роли, установленные готовыми файлами
  t.servers.forEach((s, si) => {
    const taken = new Set((s.adopted ?? []).flatMap((a) => Object.keys(a.roles)));
    s.adopted_static?.forEach((a, ai) => {
      const path = `servers[${si}].adopted_static[${ai}]`;
      const owner = registry.roleOwner(a.role);
      if (s.ingress !== EXTERNAL_INGRESS) add('R4', path, `${titleOf(a.role)}: установлена файлами, а веб-сервер не внешний.`, 'Раздавать файлы некому: выберите внешний веб-сервер или уберите запись.', s.id);
      if (!s.roles.includes(a.role)) add('R1', `${path}.role`, `${titleOf(a.role)}: принята, а на сервере такой роли нет.`, 'Добавьте роль или уберите запись.', s.id);
      else if (!owner || !asList<ExposeSpec>(owner.role.expose).some((e) => e.domain_key)) add('R1', `${path}.role`, `${titleOf(a.role)}: принять файлами нельзя.`, 'У этой роли нет сайта со своим доменом. Уберите запись.', s.id);
      if (taken.has(a.role)) add('R1', `${path}.role`, `${titleOf(a.role)}: принята дважды.`, 'Оставьте одну запись.', s.id);
      taken.add(a.role);
    });
  });

  // ---- R6: домены, id серверов, связи, зависимости
  const byDomain = new Map<string, string[]>();
  for (const [key, d] of Object.entries(t.domains)) {
    const k = d.trim().toLowerCase();
    byDomain.set(k, [...(byDomain.get(k) ?? []), key]);
  }
  for (const [d, keys] of byDomain) {
    if (keys.length > 1) {
      // домены установки менять нельзя: ошибка встаёт у того сайта, чей домен можно исправить
      const own = keys.filter((k) => k !== 'controller' && k !== 'komodo');
      add('R6', `domains.${own.at(-1) ?? keys[1]}`, 'Один домен задан двум сайтам.', `${d}: ${keys.map(siteTitle).join(' и ')}. Каждому сайту нужен свой домен, измените один.`);
    }
  }
  const reported = new Set<string>();
  for (const p of placed) {
    for (const e of asList<ExposeSpec>(p.role.expose)) {
      if (!e.domain_key || reported.has(e.domain_key)) continue;
      const fixed = p.moduleId ? undefined : installed?.[e.domain_key as keyof InstalledDomains];
      if (Object.hasOwn(t.domains, e.domain_key)) {
        if (!fixed || t.domains[e.domain_key].trim().toLowerCase() === fixed) continue;
        reported.add(e.domain_key);
        add('R6', `domains.${e.domain_key}`, `${siteTitle(e.domain_key)}: домен задан при установке, менять нельзя.`, `С другим пропадут вход в Orbit и связь с серверами. Верните ${fixed}.`);
        continue;
      }
      if (e.domain_optional && !fixed) continue;
      // принятая служба webhook могла и не публиковаться (бот в режиме polling): домен не требуется, проверки по нему нет
      if (e.kind === 'webhook' && isAdopted(t.servers[p.si], p.name)) continue;
      reported.add(e.domain_key);
      add('R6', `domains.${e.domain_key}`, `Не задан домен: ${titleOf(p.name, p.moduleId)}.`, 'Укажите домен сайта.', p.server);
    }
  }

  // один domain_key обслуживает ровно одно размещение (две роли или одна роль на двух серверах)
  const byKey = new Map<string, Placed[]>();
  for (const p of placed) {
    for (const k of new Set(asList<ExposeSpec>(p.role.expose).flatMap((e) => (e.domain_key ? [e.domain_key] : [])))) byKey.set(k, [...(byKey.get(k) ?? []), p]);
  }
  for (const [k, ps] of byKey) {
    if (ps.length > 1) {
      const where = ps.map((p) => `${titleOf(p.name, p.moduleId)} (${p.server})`).join(' и ');
      add('R6', `servers[${ps[1].si}].roles[${ps[1].ri}]`, `Один домен на два размещения: ${siteTitle(k)}.`, `${where}. Оставьте одно или разведите по разным доменам.`);
    }
  }

  // сайты admin_only без списка открыты только серверам топологии: администратор их не увидит
  if (t.firewall.admin_allow_from.length === 0) {
    const closed = new Set(placed.flatMap((p) => asList<ExposeSpec>(p.role.expose).flatMap((e) => (e.admin_only && e.domain_key && t.domains[e.domain_key] ? [e.domain_key] : []))));
    for (const k of closed) warn('R6', `domains.${k}`, 'Сайт не откроется: список ваших адресов пуст.', `${siteTitle(k)}: добавьте свой адрес в адреса администратора или уберите домен.`);
  }

  // схема проверяет подсеть IPv6 грубо (abcd/64 проходит), а значение уходит в правила ufw и allow nginx
  const cidrs = (path: string, list?: string[], server?: string) => list?.forEach((a, i) => {
    if (isIP(a.split('/')[0]) === 0 || a.includes('%')) add('schema', `${path}[${i}]`, 'Это не IP-адрес и не подсеть.', `${a}: исправьте, например 203.0.113.5 или 2001:db8::/48.`, server);
  });
  cidrs('firewall.admin_allow_from', t.firewall.admin_allow_from);
  cidrs('firewall.ssh.allow_from', t.firewall.ssh?.allow_from);
  for (const [id, fw] of Object.entries(t.firewall.per_server ?? {})) cidrs(`firewall.per_server.${id}.ssh.allow_from`, fw.ssh?.allow_from, id);

  for (const [id, fw] of Object.entries(t.firewall.per_server ?? {})) {
    const seenPorts = new Set<string>();
    fw.close_published?.forEach((c, i) => {
      const path = `firewall.per_server.${id}.close_published[${i}]`;
      const port = `${c.port}/${c.proto}`;
      cidrs(`${path}.allow_from`, c.allow_from, id);
      if (seenPorts.has(port)) add('R6', path, `Порт ${port} закрыт в списке дважды.`, 'Оставьте одну запись.', id);
      seenPorts.add(port);
      if ((c.allow_from ?? t.firewall.admin_allow_from).some((a) => /\/0+$/.test(a))) {
        add('R6', `${path}.allow_from`, `Порт ${port} открыт всем, закрывать нечего.`, c.allow_from ? 'Укажите конкретные адреса.' : 'Задайте порту свои адреса или уберите подсеть /0 из адресов администратора.', id);
      }
      if (c.port === 80 || c.port === 443) warn('R6', path, `Порт ${port} будет закрыт: сайты и VPN на нём перестанут открываться.`, 'Уберите порт из списка, если он обслуживает посетителей.', id);
    });
  }

  for (const id of Object.keys(t.firewall.per_server ?? {})) {
    if (!seenIds.has(id)) add('R6', `firewall.per_server.${id}`, 'Правила доступа заданы для несуществующего сервера.', `Сервера ${id} нет: удалите запись или выберите сервер из списка.`);
  }

  // сервер под управлением UFW
  t.servers.forEach((s) => {
    const fw = t.firewall.per_server?.[s.id];
    const path = `firewall.per_server.${s.id}`;
    if (!fw?.manage) {
      if (fw?.close_published?.length) warn('R6', `${path}.close_published`, 'Порты Docker не закроются: Orbit не управляет файрволом.', 'Включите управление файрволом или очистите список.', s.id);
      if (fw?.delete_foreign?.length) warn('R6', `${path}.delete_foreign`, 'Чужие правила не удалятся: Orbit не управляет файрволом.', 'Включите управление файрволом или очистите список.', s.id);
      return;
    }
    if (sshSources(t, s.id).length === 0) {
      add('R6', `${path}.ssh.allow_from`, 'Не указано, откуда разрешён SSH.', 'После включения файрвола вход по SSH пропадёт. Укажите свой адрес или разрешите всем.', s.id);
    }
    if (sshSources(t, s.id).some((a) => /\/0+$/.test(a))) {
      warn('R6', `${path}.ssh.allow_from`, 'SSH открыт для всех', 'Оставьте вход только по ключу или укажите свой адрес.', s.id);
    }
    // правилам этого сервера нужны адреса других серверов (role:, managed, server:) как IP; link-exit берёт обязательный expected_exit_ip связи
    const placedHere = placed.filter((p) => p.server === s.id);
    const froms = placedHere.flatMap((p) => (p.role.firewall ?? []).map((f) => ({ f: f.from, skip: f.skip_without_address === true })));
    const refs = new Set<string>();
    for (const { f, skip } of froms) {
      if (f === 'managed') t.servers.forEach((o) => o.id !== s.id && refs.add(o.id));
      else if (f.startsWith('role:')) t.servers.forEach((o) => o.id !== s.id && effectiveRoles(t, registry, o).includes(f.slice(5)) && !(skip && !o.address) && refs.add(o.id));
      else if (f.startsWith('server:')) {
        const id = f.slice(7);
        if (!seenIds.has(id)) add('R6', `${path}`, 'Правило доступа ссылается на несуществующий сервер.', `Сервера ${id} нет: выберите сервер из списка.`, s.id);
        else if (id !== s.id) refs.add(id);
      }
    }
    for (const id of refs) {
      const o = t.servers.find((x) => x.id === id)!;
      if (!o.address || isIP(o.address) === 0) {
        add('R6', `servers[${t.servers.indexOf(o)}].address`, 'Нужен IP-адрес сервера.', `Без него не создать правила доступа для сервера ${s.id}${o.address ? `. Сейчас указано имя ${o.address}` : ''}.`, id);
      }
    }
  });

  const linkIds = new Set<string>();
  t.links.forEach((l, li) => {
    if (linkIds.has(l.id)) add('R6', `links[${li}].id`, 'Два каскада с одним именем.', `${l.id}: переименуйте один.`);
    linkIds.add(l.id);
    for (const end of ['from', 'to'] as const) {
      if (!seenIds.has(l[end])) add('R6', `links[${li}].${end}`, 'Каскад ведёт на несуществующий сервер.', `Сервера ${l[end]} нет: выберите сервер из списка.`);
    }
  });

  // поставщики: возможности размещённых ролей и модулей, у которых размещена хотя бы одна роль
  const provided = new Set<string>();
  const activeModules = new Set(placed.flatMap((p) => (p.moduleId ? [p.moduleId] : [])));
  for (const p of placed) for (const c of p.role.provides ?? []) provided.add(c.capability);
  for (const id of activeModules) for (const c of registry.get(id)?.provides ?? []) provided.add(c.capability);
  // shortcut: сравниваются только имена возможностей, min-версии не проверяются; пока нет compat.yaml
  const needs: { cap: string; who: string; path: string; server: string }[] = [];
  for (const p of placed) {
    for (const r of p.role.requires ?? []) needs.push({ cap: r.capability, who: titleOf(p.name, p.moduleId), path: `servers[${p.si}].roles[${p.ri}]`, server: p.server });
  }
  const firstOf = new Map<string, Placed>();
  for (const p of placed) if (p.moduleId && !firstOf.has(p.moduleId)) firstOf.set(p.moduleId, p);
  for (const id of activeModules) {
    for (const r of registry.get(id)?.requires ?? []) {
      const first = firstOf.get(id)!;
      needs.push({ cap: r.capability, who: moduleTitle(id), path: `servers[${first.si}].roles[${first.ri}]`, server: first.server });
    }
  }
  /** Название того, кто даёт возможность: сначала роль, затем модуль. */
  const supplier = (cap: string): string | undefined => {
    for (const m of registry.list()) for (const [name, role] of Object.entries(m.roles)) if (role.provides?.some((c) => c.capability === cap)) return titleOf(name, m.id);
    const owner = registry.list().find((m) => m.provides?.some((c) => c.capability === cap));
    return owner && moduleTitle(owner.id);
  };
  for (const n of needs) {
    if (provided.has(n.cap)) continue;
    const from = supplier(n.cap);
    add('R6', n.path, from ? `Не хватает роли: ${from}.` : `Некому выполнить зависимость: ${n.who}.`, from ? `Без неё не работает ${n.who}. Добавьте её на один из серверов или уберите зависимую роль.` : 'Уберите зависимую роль.', n.server);
  }

  // секрет потребителя выдаёт хук grant поставщика; без хука значение взять негде
  const all = placedRoles(t, registry);
  const grantSeen = new Set<string>();
  for (const p of placed) {
    if (!p.moduleId) continue;
    for (const n of grantNeeds(registry, p.moduleId, p.role)) {
      const prov = capabilityProvider(all, registry, n.capability, p.server);
      const key = `${p.moduleId}/${n.secret}`;
      if (!prov?.moduleId || registry.get(prov.moduleId)?.hooks?.grant || grantSeen.has(key)) continue;
      grantSeen.add(key);
      add('R6', `servers[${p.si}].roles[${p.ri}]`, `${titleOf(p.name, p.moduleId)}: ${moduleTitle(prov.moduleId)} не может выдать нужный токен.`, 'Выберите другого поставщика или уберите эту роль.', p.server);
    }
  }

  // ---- R8: точки наблюдения
  // пустой список: точки по умолчанию, серверы с ролью monitoring (как в движке инцидентов)
  const explicit = t.monitoring?.points ?? [];
  const points = explicit.length ? explicit : t.servers.filter((_, si) => bySi[si].some((p) => p.name === 'monitoring')).map((s) => s.id);
  points.forEach((id, i) => {
    const si = t.servers.findIndex((s) => s.id === id);
    if (si < 0) add('R6', `monitoring.points[${i}]`, 'Точка наблюдения на несуществующем сервере.', `Сервера ${id} нет: уберите точку.`);
    else if (!bySi[si].some((p) => p.name === 'monitoring')) add('R6', `monitoring.points[${i}]`, 'Точка наблюдения на сервере без мониторинга.', 'Добавьте серверу мониторинг или уберите точку.', id);
  });
  if (explicit.length === 1) warn('R8', 'monitoring.points', 'Точка наблюдения одна: сбои могут остаться незамеченными.', 'Добавьте вторую точку на независимом сервере.');
  points.forEach((id, i) => {
    const si = t.servers.findIndex((s) => s.id === id);
    const bad = si >= 0 && bySi[si].find((p) => p.role.avoid_monitoring_point);
    if (si >= 0 && t.links.length && !t.servers[si].address) warn('R8', `servers[${si}].address`, 'Без адреса сервера не идут проверки каскадов с этой точки.', 'Укажите адрес сервера.', id);
    if (bad) warn('R8', `monitoring.points[${i}]`, 'Сбой этого сервера отключит и наблюдение.', `Здесь же ${titleOf(bad.name, bad.moduleId)}. Вынесите точку на отдельный сервер, а на случай отказа всех точек задайте адрес внешнего контроля Orbit.`, id);
  });

  for (const [key, title] of LOAD_METRICS) {
    const pair = t.monitoring?.resources?.[key];
    if (pair && pair.critical <= pair.warning) add('schema', `monitoring.resources.${key}.critical`, `${title}: порог «Срочно» не больше порога «Предупредить».`, 'Увеличьте порог «Срочно» или уменьшите порог «Предупредить».');
  }

  // ---- R7: каскады
  const incoming = new Set(t.links.map((l) => l.to));
  t.links.forEach((l, li) => {
    if (l.from === l.to) add('R7', `links[${li}]`, 'Каскад замыкает сервер на себя.', 'Выберите два разных сервера.');
    else if (incoming.has(l.from)) {
      add('R7', `links[${li}]`, 'Каскады цепочкой не поддерживаются.', `Сервер ${l.from} уже выход другого каскада. Оставьте каскад из двух серверов.`);
    }
  });

  return issues;
}
