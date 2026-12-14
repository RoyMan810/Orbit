import { Ajv } from 'ajv';
import type { ExposeSpec, ModuleRegistry, RoleSpec } from '../modules/registry.ts';
import { BUILTIN_ROLES } from './builtin.ts';
import schema from './topology.schema.json' with { type: 'json' };
import type { Issue, IssueRule, Topology } from './types.ts';

const validateShape = new Ajv({ allErrors: true }).compile(schema);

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

const asList = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);

function schemaIssues(t: unknown): Issue[] {
  validateShape(t);
  return (validateShape.errors ?? []).map((e) => {
    const path = e.instancePath.split('/').slice(1).join('.').replace(/\.(\d+)/g, '[$1]') || '(корень)';
    const extra = e.keyword === 'additionalProperties' ? ` "${(e.params as { additionalProperty: string }).additionalProperty}"` : '';
    const missing = e.keyword === 'required' ? ` "${(e.params as { missingProperty: string }).missingProperty}"` : '';
    return {
      rule: 'schema' as const,
      path,
      message: `Неверная форма топологии: ${e.keyword === 'additionalProperties' ? 'лишнее поле' + extra : e.keyword === 'required' ? 'нет обязательного поля' + missing : (e.message ?? 'ошибка')}`,
      hint: 'Исправьте значение поля в форме топологии.',
    };
  });
}

/** Чистая проверка топологии по объявлениям модулей (ТЗ 6, R1-R7). Без БД и сети. */
export function validateTopology(t: Topology, registry: ModuleRegistry): Issue[] {
  const shape = schemaIssues(t);
  if (shape.length) return shape; // дальше доверять структуре нельзя

  const issues: Issue[] = [];
  const add = (rule: IssueRule, path: string, message: string, hint: string) => issues.push({ rule, path, message, hint });

  const placed: Placed[] = [];
  const seenIds = new Set<string>();

  t.servers.forEach((s, si) => {
    if (seenIds.has(s.id)) add('R6', `servers[${si}].id`, `Идентификатор сервера "${s.id}" повторяется.`, 'У каждого сервера свой уникальный id.');
    seenIds.add(s.id);

    const seenRoles = new Set<string>();
    s.roles.forEach((name, ri) => {
      const path = `servers[${si}].roles[${ri}]`;
      if (seenRoles.has(name)) return add('R1', path, `Роль "${name}" указана на сервере "${s.id}" дважды.`, 'Уберите повтор.');
      seenRoles.add(name);
      // роль ingress берём у модуля выбранного типа: модули ingress-* объявляют её каждый
      const ingressRole = name === INGRESS_ROLE && s.ingress ? registry.get(`ingress-${s.ingress}`)?.roles[INGRESS_ROLE] : undefined;
      const owner = registry.roleOwner(name);
      const builtin = BUILTIN_ROLES[name];
      const role = builtin ?? ingressRole ?? owner?.role;
      if (!role) return add('R1', path, `Роль "${name}" неизвестна: её не объявляет ни ядро, ни один модуль.`, 'Выберите роль из списка модулей.');
      const moduleId = builtin ? undefined : name === INGRESS_ROLE ? `ingress-${s.ingress}` : owner?.module.id;
      // ingress включается полем сервера, остальные модули должны быть в modules
      if (moduleId && name !== INGRESS_ROLE && !(moduleId in t.modules)) {
        add('R1', path, `Роль "${name}" принадлежит модулю "${moduleId}", а он не включён.`, `Включите модуль "${moduleId}" в разделе модулей или уберите роль.`);
      }
      placed.push({ server: s.id, si, ri, name, role, moduleId });
    });
  });

  // ---- R1/R4: ingress на серверах с expose; R5: порты
  t.servers.forEach((s, si) => {
    const mine = placed.filter((p) => p.si === si);
    const exposing = mine.filter((p) => asList(p.role.expose).length > 0);
    const hasIngress = mine.some((p) => p.name === INGRESS_ROLE);
    if (exposing.length && !hasIngress) {
      add('R4', `servers[${si}].roles`, `Роли ${exposing.map((p) => `"${p.name}"`).join(', ')} публикуются по HTTP, но на сервере "${s.id}" нет роли ingress.`, 'Добавьте роль ingress и выберите её тип или вынесите эти роли на сервер с ingress.');
    }
    if (hasIngress && !s.ingress) {
      add('R4', `servers[${si}].ingress`, `На сервере "${s.id}" есть роль ingress, но не выбран тип ingress.`, 'Укажите тип ingress, например nginx.');
    }
    if (s.ingress && !registry.get(`ingress-${s.ingress}`)) {
      add('R4', `servers[${si}].ingress`, `Тип ingress "${s.ingress}" не поддерживается: нет модуля ingress-${s.ingress}.`, 'Выберите тип ingress из установленных модулей.');
    }

    // занятые порты: ключ port/proto -> роли
    const taken = new Map<string, { role: string; configKey?: string; moduleId?: string }[]>();
    const take = (key: string, role: string, configKey?: string, moduleId?: string) => {
      if (!taken.has(key)) taken.set(key, []);
      taken.get(key)!.push({ role, configKey, moduleId });
    };
    for (const p of mine) {
      for (const port of p.role.ports ?? []) {
        if ('config_key' in port) {
          const v = p.moduleId ? t.modules[p.moduleId]?.config?.[port.config_key] : undefined;
          const num = typeof v === 'number' ? v : port.default;
          take(`${num}/${port.proto}`, p.name, port.config_key, p.moduleId);
        } else take(`${port.port}/${port.proto}`, p.name);
      }
      for (const e of asList<ExposeSpec>(p.role.expose)) take(`${e.port}/tcp`, p.name);
    }
    for (const [key, users] of taken) {
      const owners = users.map((u) => `"${u.role}"`).join(' и ');
      if (users.length > 1) {
        const knob = users.find((u) => u.configKey);
        const hint = knob
          ? `Смените порт роли "${knob.role}" (параметр ${knob.moduleId}.config.${knob.configKey}) или вынесите одну из ролей на другой сервер.`
          : 'Смените порт одной из ролей или вынесите одну из них на другой сервер.';
        add('R5', `servers[${si}].roles`, `Порт ${key} на сервере "${s.id}" занимают сразу роли ${owners}.`, hint);
      } else if (WEB_PORTS.has(key) && users[0].role !== INGRESS_ROLE) {
        const knob = users[0].configKey ? ` (параметр ${users[0].moduleId}.config.${users[0].configKey})` : '';
        add('R5', `servers[${si}].roles`, `Порт ${key} на сервере "${s.id}" занимает роль "${users[0].role}", а 80 и 443 принадлежат ingress.`, `Смените порт роли${knob} или вынесите её на другой сервер.`);
      }
    }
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
      if (!e.domain_key || e.domain_key in t.domains || reported.has(e.domain_key)) continue;
      reported.add(e.domain_key);
      add('R6', `domains.${e.domain_key}`, `Для роли "${p.name}" (сервер "${p.server}") не задан домен "${e.domain_key}".`, `Укажите домен для ключа "${e.domain_key}" в разделе доменов.`);
    }
  }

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
  // shortcut: сравниваются только имена возможностей, min-версии не проверяются; до M3, когда появится compat.yaml
  const needs: { cap: string; who: string; path: string }[] = [];
  for (const p of placed) {
    for (const r of p.role.requires ?? []) needs.push({ cap: r.capability, who: `роли "${p.name}"`, path: `servers[${p.si}].roles[${p.ri}]` });
  }
  for (const id of activeModules) {
    for (const r of registry.get(id)?.requires ?? []) {
      const first = placed.find((p) => p.moduleId === id)!;
      needs.push({ cap: r.capability, who: `модуля "${id}"`, path: `servers[${first.si}].roles[${first.ri}]` });
    }
  }
  for (const n of needs) {
    if (!provided.has(n.cap)) {
      add('R6', n.path, `Для ${n.who} нужна возможность "${n.cap}", но её никто не предоставляет.`, `Добавьте на один из серверов роль, которая даёт "${n.cap}" (например, роль панели), или уберите зависимую роль.`);
    }
  }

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
