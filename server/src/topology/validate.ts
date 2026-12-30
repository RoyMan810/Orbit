import { isIP } from 'node:net';
import { posix } from 'node:path';
import { ajvText, createAjv } from '../ajv.ts';
import { nextRun } from '../backup/cron.ts';
import { msg } from '../util.ts';
import { exposePort, type ExposeSpec, type ModuleRegistry, type RoleSpec } from '../modules/registry.ts';
import { asList, autoRoles, capabilityProvider, effectiveRoles, grantNeeds, placedRoles } from '../render/context.ts';
import { BUILTIN_ROLES } from './builtin.ts';
import { configForCheck } from './secrets.ts';
import schema from './topology.schema.json' with { type: 'json' };
import { EXTERNAL_INGRESS, isAdopted, type Issue, type IssueRule, type Topology } from './types.ts';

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


function schemaIssues(t: unknown): Issue[] {
  validateShape(t);
  // ошибки веток anyOf шумят (по одной на формат): оставляем итоговую ошибку anyOf
  const seen = new Set<string>();
  return (validateShape.errors ?? []).filter((e) => !e.schemaPath.includes('/anyOf/')).filter((e) => e.keyword !== 'anyOf' || (!seen.has(e.instancePath) && seen.add(e.instancePath))).map((e) => {
    const path = e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]') || '(корень)';
    return {
      rule: 'schema' as const,
      severity: 'error' as const,
      path,
      message: `Неверная форма топологии: ${e.keyword === 'anyOf' ? 'значение должно быть IPv4/IPv6-адресом или подсетью CIDR' : ajvText(e)}`,
      hint: 'Исправьте значение поля в форме топологии.',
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
  const add = (rule: IssueRule, path: string, message: string, hint: string) => issues.push({ rule, severity: 'error', path, message, hint });

  const fmtPath = (e: { instancePath: string }) => e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]');

  if (t.backups?.schedule !== undefined) {
    try {
      if (!nextRun(t.backups.schedule, new Date())) throw new Error('в ближайший год не сработает ни разу');
    } catch (e) {
      add('schema', 'backups.schedule', `Неверное расписание бэкапов: ${msg(e)}.`, 'Укажите пять полей cron: минуты, часы, день месяца, месяц, день недели. Например 0 3 * * * = каждый день в 03:00.');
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
      add('R1', `modules.${id}`, `Модуль "${id}" не найден среди установленных.`, 'Уберите модуль или выберите из списка модулей.');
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
        const label = typeof r.field.schema.title === 'string' ? r.field.schema.title : r.field.path.join('.');
        add('schema', `modules.${id}.config.${r.field.path.join('.')}`, `Задайте «${label}» в форме модуля ${id}.`, 'Введите значение в поле формы модуля: оно сохраняется как секрет и больше не показывается.');
      }
    }
    for (const [i, e] of errors.entries()) {
      if (secretErrors[i] || (e.keyword === 'if' && secretErrors.some(Boolean))) continue;
      const where = fmtPath(e);
      add('schema', `modules.${id}.config${where ? '.' + where : ''}`, `Неверный параметр модуля "${id}": ${ajvText(e)}.`, 'Исправьте значение в параметрах модуля.');
    }
  }

  t.servers.forEach((s, si) => {
    if (seenIds.has(s.id)) add('R6', `servers[${si}].id`, `Идентификатор сервера "${s.id}" повторяется.`, 'У каждого сервера свой уникальный id.');
    seenIds.add(s.id);

    const seenRoles = new Set<string>();
    s.roles.forEach((name, ri) => {
      const path = `servers[${si}].roles[${ri}]`;
      if (seenRoles.has(name)) return add('R1', path, `Роль "${name}" указана на сервере "${s.id}" дважды.`, 'Уберите повтор.');
      seenRoles.add(name);
      let role: RoleSpec | undefined = BUILTIN_ROLES[name];
      let moduleId: string | undefined;
      if (!role && name === INGRESS_ROLE) {
        // роль ingress берём у модуля выбранного типа; без типа или с неизвестным типом это R4
        if (!s.ingress) return add('R4', path, `На сервере "${s.id}" есть роль ingress, но не выбран тип ingress.`, 'Укажите тип ingress, например nginx.');
        moduleId = `ingress-${s.ingress}`;
        role = registry.get(moduleId)?.roles[INGRESS_ROLE];
        if (!role) return; // неизвестный тип ingress сообщается ниже
      } else if (!role) {
        const owner = registry.roleOwner(name);
        role = owner?.role;
        moduleId = owner?.module.id;
      }
      if (role?.placement === 'has-backup') return add('R1', path, `Роль "${name}" ставится ядром автоматически на серверы с данными для бэкапа и на контроллер; вручную её назначить нельзя.`, 'Уберите роль с сервера: она появится сама, когда модуль backup включён.');
      if (role?.placement === 'link-from') return add('R1', path, `Роль "${name}" ставится ядром автоматически на серверы, стоящие входом связи (links[].from); вручную её назначить нельзя.`, 'Уберите роль с сервера: добавьте связь с этим сервером в поле from.');
      if (!role) return add('R1', path, `Роль "${name}" неизвестна: её не объявляет ни ядро, ни один модуль.`, 'Выберите роль из списка модулей.');
      // ingress включается полем сервера, остальные модули должны быть в modules
      if (moduleId && name !== INGRESS_ROLE && !Object.hasOwn(t.modules, moduleId)) {
        add('R1', path, `Роль "${name}" принадлежит модулю "${moduleId}", а он не включён.`, `Включите модуль "${moduleId}" в разделе модулей или уберите роль.`);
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
      if (need && !bySi[si].some((x) => x.name === need)) add('R1', `servers[${si}].roles`, `Роль "${p.name}" на сервере "${s.id}" требует роль "${need}" на том же сервере.`, `Добавьте серверу роль ${need} или уберите роль ${p.name}.`);
    }
    // адрес: нужен ролям с requires_address, любой заданный адрес должен быть корректным
    const needAddr = bySi[si].filter((p) => p.role.requires_address);
    const addr = s.address ?? '';
    const unreachable = !!addr && needAddr.length > 0 && validAddress(addr) && !reachableAddress(addr);
    if (addr ? !validAddress(addr) || unreachable : needAddr.length) {
      const bad = addr ? `${needAddr.length ? ', но' : ''} "${addr}" ${unreachable ? 'это localhost, loopback, неопределённый адрес или IPv6 с зоной: с других серверов он недостижим' : 'не IPv4, IPv6 и не имя хоста'}` : ', но он не указан';
      const msg = needAddr.length ? `${needAddr.map((p) => `Роль "${p.name}" модуля ${p.moduleId}`).join(', ')} требует адрес сервера "${s.id}"${bad}.` : `Адрес сервера "${s.id}":${bad}.`;
      add('R1', `servers[${si}].address`, msg, 'Укажите публичный IPv4, IPv6 или имя хоста сервера, например 203.0.113.5 или node1.example.com.');
    }

    // параметры экземпляров ролей: роль должна стоять на этом сервере, значения проверяются по схеме роли
    const cfgs = s.role_config ?? {};
    for (const rn of Object.keys(cfgs)) {
      if (!bySi[si].some((x) => x.name === rn)) add('R1', `servers[${si}].role_config.${rn}`, `Параметры роли "${rn}" заданы, но этой роли нет на сервере "${s.id}".`, 'Добавьте роль на сервер или удалите её параметры.');
    }
    // каждая роль со схемой, даже без заданных параметров: обязательные поля ловятся здесь, а не хуком при применении
    for (const p of bySi[si]) {
      if (!p.moduleId) continue;
      const rn = p.name;
      const path = `servers[${si}].role_config.${rn}`;
      const cfg = cfgs[rn];
      if (!registry.roleConfigSchema(p.moduleId, rn)) {
        if (cfg && Object.keys(cfg).length) add('schema', path, `У роли "${rn}" нет параметров, а они заданы.`, 'Удалите параметры роли.');
        continue;
      }
      for (const e of registry.validateRoleConfig(p.moduleId, rn, structuredClone(cfg ?? {}))) {
        if (isAdopted(s, rn) && !notRequired(e)) continue;
        const where = fmtPath(e);
        add('schema', `${path}${where ? '.' + where : ''}`, `Неверный параметр роли "${rn}" на сервере "${s.id}": ${ajvText(e)}.`, 'Исправьте значение в параметрах роли.');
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
      if (hasIngress) add('R4', `servers[${si}].ingress`, `На сервере "${s.id}" выбран внешний ingress и есть роль ingress: на портах 80 и 443 может быть только один ingress.`, 'Уберите роль ingress или выберите тип ingress из модулей.');
      if (!s.adopted?.length && !s.adopted_static?.length) add('R4', `servers[${si}].ingress`, `На сервере "${s.id}" выбран внешний ingress, а принятой установки нет.`, 'Внешний ingress допустим только у принятой установки: выберите тип ingress из модулей.');
    }
    if (exposing.length && !hasIngress && !external) {
      add('R4', `servers[${si}].roles`, `Роли ${exposing.map((p) => `"${p.name}"`).join(', ')} публикуются по HTTP, но на сервере "${s.id}" нет роли ingress.`, 'Добавьте роль ingress и выберите её тип или вынесите эти роли на сервер с ingress.');
    }
    if (s.ingress && !external && !hasIngress) {
      add('R4', `servers[${si}].ingress`, `На сервере "${s.id}" выбран тип ingress "${s.ingress}", но роли ingress нет.`, 'Добавьте роль ingress или уберите тип ingress.');
    }
    if (s.ingress && !external && !registry.get(`ingress-${s.ingress}`)) {
      add('R4', `servers[${si}].ingress`, `Тип ingress "${s.ingress}" не поддерживается: нет модуля ingress-${s.ingress}.`, 'Выберите тип ingress из установленных модулей.');
    }

    // expose.routes: роль-цель должна стоять на том же сервере (upstream только 127.0.0.1); у принятой роли пути направляет ingress администратора
    for (const p of exposing.filter((x) => !isAdopted(s, x.name))) {
      for (const r of new Set(asList<ExposeSpec>(p.role.expose).flatMap((e) => (e.routes ?? []).map((x) => x.role)))) {
        if (!s.roles.includes(r)) add('R4', `servers[${si}].roles`, `Роль "${p.name}" на сервере "${s.id}" направляет часть путей в роль "${r}", но её на этом сервере нет.`, `Разместите роль ${r} на том же сервере.`);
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
    const knobPath = (u: { role: string; configKey?: string; moduleId?: string; roleLevel?: boolean }, si: number) =>
      u.roleLevel ? `servers[${si}].role_config.${u.role}.${u.configKey}` : `${u.moduleId}.config.${u.configKey}`;
    for (const [key, users] of taken) {
      const owners = users.map((u) => `"${u.role}"`).join(' и ');
      if (users.length > 1) {
        const knob = users.find((u) => u.configKey);
        const hint = knob
          ? `Смените порт роли "${knob.role}" (параметр ${knobPath(knob, si)}) или вынесите одну из ролей на другой сервер.`
          : 'Смените порт одной из ролей (для каскада: bridge_port) или вынесите одну из них на другой сервер.';
        add('R5', `servers[${si}].roles`, `Порт ${key} на сервере "${s.id}" занимают сразу роли ${owners}.`, hint);
      } else if (external && key === '443/tcp' && t.links.some((l) => users[0].role === `каскад ${l.id}`)) {
        // каскад приходит на 443 внешнего ingress, тот сам передаёт его Xray
        continue;
      } else if (WEB_PORTS.has(key) && users[0].role !== INGRESS_ROLE) {
        const knob = users[0].configKey ? ` (параметр ${knobPath(users[0], si)})` : '';
        add('R5', `servers[${si}].roles`, `Порт ${key} на сервере "${s.id}" занимает "${users[0].role}", а 80 и 443 принадлежат ingress.`, `Смените порт${knob} или вынесите на другой сервер.`);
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
      if (projects.has(a.project)) add('R6', `${path}.project`, `Проект "${a.project}" на сервере "${s.id}" принят дважды.`, 'Оставьте одну запись на compose-проект.');
      projects.add(a.project);
      const dir = posix.normalize(`${a.run_directory}/`);
      if (dirs.has(dir)) add('R6', `${path}.run_directory`, `Каталог "${a.run_directory}" на сервере "${s.id}" указан у двух проектов.`, 'У каждого проекта свой каталог.');
      dirs.add(dir);
      const names = Object.keys(a.roles);
      if (a.level === 'manage' && names.length > 1) add('R1', `${path}.level`, `Проект "${a.project}" содержит несколько ролей: уровень «Управление» для него недоступен.`, 'Выберите уровень «Наблюдение».');
      for (const name of names) {
        const rolePath = `${path}.roles.${name}`;
        const owner = registry.roleOwner(name);
        if (!s.roles.includes(name)) add('R1', rolePath, `Роли "${name}" из принятой установки нет на сервере "${s.id}".`, 'Добавьте роль серверу или уберите её из принятой установки.');
        else if (name === INGRESS_ROLE || !owner || owner.role.placement || !owner.role.stack) add('R1', rolePath, `Роль "${name}" нельзя принять: нужна роль модуля со своим стеком, назначаемая вручную.`, 'Уберите роль из принятой установки.');
        if (roles.has(name)) add('R1', rolePath, `Роль "${name}" на сервере "${s.id}" указана в двух проектах.`, 'Оставьте роль в одном проекте.');
        roles.add(name);
        a.roles[name].containers.forEach((c, ci) => {
          if (containers.has(c)) add('R6', `${rolePath}.containers[${ci}]`, `Контейнер "${c}" на сервере "${s.id}" указан дважды.`, 'Контейнер принадлежит одной роли одного проекта.');
          containers.add(c);
        });
        const { database, paths } = a.roles[name];
        if (database && !a.roles[name].containers.includes(database.container)) add('R6', `${rolePath}.database.container`, `Контейнер БД "${database.container}" не входит в контейнеры роли "${name}" на сервере "${s.id}".`, 'Укажите контейнер БД этой же роли: восстановление перезаписывает её данные.');
        const known = [...(owner?.role.backup?.files ?? []), ...(owner?.role.backup?.compare_files ?? [])];
        for (const [key, p] of Object.entries(paths ?? {})) {
          const real = posix.normalize(`${p}/`);
          if (!known.includes(key)) add('R6', `${rolePath}.paths["${key}"]`, `У роли "${name}" нет данных "${key}".`, `Допустимы: ${known.join(', ') || 'нет'}.`);
          // каталог данных при восстановлении заменяется целиком; остальное (.env) только читается и у ролей одного проекта общее
          if (!owner?.role.backup?.files?.includes(key)) continue;
          if (SYSTEM_DIR.test(real)) add('R6', `${rolePath}.paths["${key}"]`, `Системный каталог "${p}" не может быть данными роли "${name}".`, 'Укажите каталог самой установки.');
          if (dataPaths.has(real)) add('R6', `${rolePath}.paths["${key}"]`, `Путь "${p}" на сервере "${s.id}" указан дважды.`, 'У каждых данных свой путь.');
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
      if (s.ingress !== EXTERNAL_INGRESS) add('R4', path, `Роль "${a.role}" на сервере "${s.id}" установлена файлами, а ingress не внешний: раздавать их некому.`, 'Выберите внешний ingress или уберите запись.');
      if (!s.roles.includes(a.role)) add('R1', `${path}.role`, `Роли "${a.role}" из принятой установки нет на сервере "${s.id}".`, 'Добавьте роль серверу или уберите запись.');
      else if (!owner || !asList<ExposeSpec>(owner.role.expose).some((e) => e.domain_key)) add('R1', `${path}.role`, `Роль "${a.role}" нельзя принять файлами: у неё нет сайта со своим доменом.`, 'Уберите запись.');
      if (taken.has(a.role)) add('R1', `${path}.role`, `Роль "${a.role}" на сервере "${s.id}" принята дважды.`, 'Оставьте одну запись на роль.');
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
      add('R6', `domains.${keys[1]}`, `Домен ${d} задан сразу для ключей ${keys.map((k) => `"${k}"`).join(' и ')}.`, 'Каждому сайту нужен свой домен: измените один из них.');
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
        add('R6', `domains.${e.domain_key}`, `Домен "${e.domain_key}" задан при установке контроллера (${fixed}): с другим пропадут вход в Orbit или связь с серверами.`, `Верните ${fixed}.`);
        continue;
      }
      if (e.domain_optional && !fixed) continue;
      // принятая служба webhook могла и не публиковаться (бот в режиме polling): домен не требуется, проверки по нему нет
      if (e.kind === 'webhook' && isAdopted(t.servers[p.si], p.name)) continue;
      reported.add(e.domain_key);
      add('R6', `domains.${e.domain_key}`, `Для роли "${p.name}" (сервер "${p.server}") не задан домен "${e.domain_key}".`, `Укажите домен для ключа "${e.domain_key}" в разделе доменов.`);
    }
  }

  // один domain_key обслуживает ровно одно размещение (две роли или одна роль на двух серверах)
  const byKey = new Map<string, Placed[]>();
  for (const p of placed) {
    for (const k of new Set(asList<ExposeSpec>(p.role.expose).flatMap((e) => (e.domain_key ? [e.domain_key] : [])))) byKey.set(k, [...(byKey.get(k) ?? []), p]);
  }
  for (const [k, ps] of byKey) {
    if (ps.length > 1) {
      add('R6', `servers[${ps[1].si}].roles[${ps[1].ri}]`, `Домен "${k}" не может обслуживать сразу ${ps.map((p) => `роль "${p.name}" на сервере "${p.server}"`).join(' и ')}.`, 'Оставьте роль с этим доменом на одном сервере или разведите роли по разным доменам.');
    }
  }

  // сайты admin_only без списка открыты только серверам топологии: администратор их не увидит
  if (t.firewall.admin_allow_from.length === 0) {
    const closed = new Set(placed.flatMap((p) => asList<ExposeSpec>(p.role.expose).flatMap((e) => (e.admin_only && e.domain_key && t.domains[e.domain_key] ? [e.domain_key] : []))));
    for (const k of closed) issues.push({ rule: 'R6', severity: 'warning', path: `domains.${k}`, message: `Сайт домена "${k}" открыт только адресам администратора, а их список пуст: вам он не откроется.`, hint: 'Укажите свой адрес в списке адресов администратора на экране «Топология» или уберите домен.' });
  }

  // схема проверяет подсеть IPv6 грубо (abcd/64 проходит), а значение уходит в правила ufw и allow nginx
  const cidrs = (path: string, list?: string[]) => list?.forEach((a, i) => {
    if (isIP(a.split('/')[0]) === 0 || a.includes('%')) add('schema', `${path}[${i}]`, `"${a}" не IPv4/IPv6-адрес и не подсеть CIDR.`, 'Исправьте адрес, например 203.0.113.5 или 2001:db8::/48.');
  });
  cidrs('firewall.admin_allow_from', t.firewall.admin_allow_from);
  cidrs('firewall.ssh.allow_from', t.firewall.ssh?.allow_from);
  for (const [id, fw] of Object.entries(t.firewall.per_server ?? {})) cidrs(`firewall.per_server.${id}.ssh.allow_from`, fw.ssh?.allow_from);

  for (const [id, fw] of Object.entries(t.firewall.per_server ?? {})) {
    const seenPorts = new Set<string>();
    fw.close_published?.forEach((c, i) => {
      const path = `firewall.per_server.${id}.close_published[${i}]`;
      const port = `${c.port}/${c.proto}`;
      cidrs(`${path}.allow_from`, c.allow_from);
      if (seenPorts.has(port)) add('R6', path, `Порт ${port} сервера "${id}" указан в списке закрытых дважды.`, 'Оставьте одну запись.');
      seenPorts.add(port);
      if ((c.allow_from ?? t.firewall.admin_allow_from).some((a) => /\/0+$/.test(a))) {
        add('R6', `${path}.allow_from`, `Порт ${port}: подсеть /0 разрешает всех, закрывать нечего.`, c.allow_from ? 'Укажите конкретные адреса.' : 'Задайте порту allow_from или уберите /0 из адресов администратора.');
      }
      if (c.port === 80 || c.port === 443) issues.push({ rule: 'R6', severity: 'warning', path, message: `Порт ${port} сервера "${id}" будет закрыт: публичные сайты и VPN на нём перестанут открываться.`, hint: 'Уберите порт из списка, если он обслуживает посетителей.' });
    });
  }

  for (const id of Object.keys(t.firewall.per_server ?? {})) {
    if (!seenIds.has(id)) add('R6', `firewall.per_server.${id}`, `Правила файрвола заданы для несуществующего сервера "${id}".`, 'Выберите сервер из списка серверов топологии или удалите запись.');
  }

  // сервер под управлением UFW
  t.servers.forEach((s) => {
    const fw = t.firewall.per_server?.[s.id];
    const path = `firewall.per_server.${s.id}`;
    if (!fw?.manage) {
      if (fw?.close_published?.length) issues.push({ rule: 'R6', severity: 'warning', path: `${path}.close_published`, message: `Закрытие портов Docker сервера "${s.id}" не применяется: Orbit не управляет его файрволом.`, hint: 'Включите управление файрволом сервера или очистите список.' });
      if (fw?.delete_foreign?.length) issues.push({ rule: 'R6', severity: 'warning', path: `${path}.delete_foreign`, message: `Для сервера "${s.id}" заданы чужие правила на удаление, но Orbit не управляет его файрволом.`, hint: 'Включите управление файрволом сервера или очистите список.' });
      return;
    }
    if (sshSources(t, s.id).length === 0) {
      add('R6', `${path}.ssh.allow_from`, `Для сервера "${s.id}" не заданы адреса, с которых разрешён SSH: после включения файрвола доступ по SSH пропадёт.`, 'Выберите на экране «Файрвол», откуда разрешён SSH: с указанных адресов или с любого адреса.');
    }
    if (sshSources(t, s.id).some((a) => /\/0+$/.test(a))) {
      issues.push({ rule: 'R6', severity: 'warning', path: `${path}.ssh.allow_from`, message: `SSH сервера "${s.id}" открыт с любого адреса.`, hint: 'Вход по SSH должен быть только по ключу. Если у вас постоянный адрес, укажите его.' });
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
        if (!seenIds.has(id)) add('R6', `${path}`, `Правило файрвола ссылается на несуществующий сервер "${id}".`, 'Выберите сервер из списка серверов топологии.');
        else if (id !== s.id) refs.add(id);
      }
    }
    for (const id of refs) {
      const o = t.servers.find((x) => x.id === id)!;
      if (!o.address || isIP(o.address) === 0) {
        add('R6', `servers[${t.servers.indexOf(o)}].address`, `Для правил файрвола сервера "${s.id}" нужен IP-адрес сервера "${id}", а там ${o.address ? `"${o.address}" (имя хоста)` : 'адрес не указан'}.`, 'Укажите IPv4 или IPv6 адрес сервера.');
      }
    }
  });

  const linkIds = new Set<string>();
  t.links.forEach((l, li) => {
    if (linkIds.has(l.id)) add('R6', `links[${li}].id`, `Идентификатор связи "${l.id}" повторяется.`, 'У каждой связи свой id.');
    linkIds.add(l.id);
    for (const end of ['from', 'to'] as const) {
      if (!seenIds.has(l[end])) add('R6', `links[${li}].${end}`, `Конец связи "${l.id}" (${end}) указывает на несуществующий сервер "${l[end]}".`, 'Выберите сервер из списка серверов топологии.');
    }
  });

  // поставщики: возможности размещённых ролей и модулей, у которых размещена хотя бы одна роль
  const provided = new Set<string>();
  const activeModules = new Set(placed.flatMap((p) => (p.moduleId ? [p.moduleId] : [])));
  for (const p of placed) for (const c of p.role.provides ?? []) provided.add(c.capability);
  for (const id of activeModules) for (const c of registry.get(id)?.provides ?? []) provided.add(c.capability);
  // shortcut: сравниваются только имена возможностей, min-версии не проверяются; пока нет compat.yaml
  const needs: { cap: string; who: string; path: string }[] = [];
  for (const p of placed) {
    for (const r of p.role.requires ?? []) needs.push({ cap: r.capability, who: `роли "${p.name}"`, path: `servers[${p.si}].roles[${p.ri}]` });
  }
  const firstOf = new Map<string, Placed>();
  for (const p of placed) if (p.moduleId && !firstOf.has(p.moduleId)) firstOf.set(p.moduleId, p);
  for (const id of activeModules) {
    for (const r of registry.get(id)?.requires ?? []) {
      const first = firstOf.get(id)!;
      needs.push({ cap: r.capability, who: `модуля "${id}"`, path: `servers[${first.si}].roles[${first.ri}]` });
    }
  }
  for (const n of needs) {
    if (!provided.has(n.cap)) {
      add('R6', n.path, `Для ${n.who} нужна возможность "${n.cap}", но её никто не предоставляет.`, `Добавьте на один из серверов роль, которая даёт "${n.cap}" (например, роль панели), или уберите зависимую роль.`);
    }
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
      add('R6', `servers[${p.si}].roles[${p.ri}]`, `Роли "${p.name}" нужен секрет ${n.secret}, но модуль "${prov.moduleId}", предоставляющий "${n.capability}", не умеет его выдавать (нет хука grant).`, `Выберите поставщика с хуком grant или уберите зависимость роли "${p.name}" от "${n.capability}".`);
    }
  }

  // ---- R8: точки наблюдения
  // пустой список: точки по умолчанию, серверы с ролью monitoring (как в движке инцидентов)
  const explicit = t.monitoring?.points ?? [];
  const points = explicit.length ? explicit : t.servers.filter((_, si) => bySi[si].some((p) => p.name === 'monitoring')).map((s) => s.id);
  points.forEach((id, i) => {
    const si = t.servers.findIndex((s) => s.id === id);
    if (si < 0) add('R6', `monitoring.points[${i}]`, `Точка наблюдения "${id}" не найдена среди серверов.`, 'Выберите сервер из списка серверов топологии.');
    else if (!bySi[si].some((p) => p.name === 'monitoring')) add('R6', `monitoring.points[${i}]`, `На сервере "${id}" нет роли monitoring, а он указан точкой наблюдения.`, 'Добавьте серверу роль monitoring или уберите его из точек.');
  });
  const warn = (path: string, message: string, hint: string) => issues.push({ rule: 'R8', severity: 'warning', path, message, hint });
  if (explicit.length === 1) warn('monitoring.points', 'Точка наблюдения одна: если она недоступна, сбои не будут замечены.', 'Добавьте вторую точку на независимом сервере.');
  points.forEach((id, i) => {
    const si = t.servers.findIndex((s) => s.id === id);
    const bad = si >= 0 && bySi[si].find((p) => p.role.avoid_monitoring_point);
    if (si >= 0 && t.links.length && !t.servers[si].address) warn(`servers[${si}].address`, `У точки наблюдения "${id}" не задан адрес: проверки каскадов C1 и C2 с неё не идут.`, 'Укажите адрес этого сервера на экране «Топология».');
    if (bad) warn(`monitoring.points[${i}]`, `Точка наблюдения "${id}" стоит на сервере с ролью ${bad.name}: сбой сервера отключит и наблюдение.`, 'Вынесите точку на отдельный сервер, а на случай недоступности всех точек задайте внешний сервис «мёртвого человека» (notifications.deadman_url).');
  });

  // ---- R7: каскады
  const incoming = new Set(t.links.map((l) => l.to));
  t.links.forEach((l, li) => {
    if (l.from === l.to) add('R7', `links[${li}]`, `Связь "${l.id}" замыкает сервер "${l.from}" на себя.`, 'Концы каскада должны быть разными серверами.');
    else if (incoming.has(l.from)) {
      add('R7', `links[${li}]`, `Связь "${l.id}" образует цепочку: сервер "${l.from}" одновременно выход одного каскада и вход другого.`, 'Цепочки из трёх и более серверов не поддерживаются: оставьте каскад из двух серверов.');
    }
  });

  return issues;
}
