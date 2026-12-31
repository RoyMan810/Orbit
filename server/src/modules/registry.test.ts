import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exposePort, loadModules, ModuleLoadError } from './registry.ts';

const realDir = resolve(import.meta.dirname, '../../test/fixtures/modules');

// Создаёт каталог модулей; files: имя модуля -> {относительный путь: содержимое}
function fixture(files: Record<string, Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'orbit-mods-'));
  for (const [mod, fs] of Object.entries(files)) {
    for (const [p, c] of Object.entries(fs)) {
      mkdirSync(join(root, mod, p, '..'), { recursive: true });
      writeFileSync(join(root, mod, p), c);
    }
  }
  return root;
}
const errorsOf = (dir: string): string[] => {
  try {
    loadModules(dir);
  } catch (e) {
    expect(e).toBeInstanceOf(ModuleLoadError);
    return (e as ModuleLoadError).errors;
  }
  throw new Error('ожидалась ModuleLoadError');
};
const base = (extra = '', id = 'foo', role = 'bar') =>
  `id: ${id}\nversion: 1.0.0\nroles:\n  ${role}:\n    stack:\n      run_directory: /opt/x\n      project_name: x\n      files:\n        - {template: t.hbs, path: c.yml}\n${extra}`;

describe('loadModules', () => {
  it('загружает test-dummy', () => {
    const reg = loadModules(realDir);
    const m = reg.get('test-dummy');
    expect(m?.provides).toEqual([{ capability: 'dummy.api' }]);
    expect(reg.roleOwner('dummy-agent')?.role.ports).toEqual([{ port: 7000, proto: 'tcp' }]);
    expect(reg.list().length).toBeGreaterThan(0);
  });

  it('порт из параметров и requires на уровне роли', () => {
    const reg = loadModules(realDir);
    expect(reg.roleOwner('test-node')?.role.ports).toEqual([{ config_key: 'node_port', default: 2222, proto: 'tcp' }]);
    expect(reg.roleOwner('test-sub')?.role.requires).toEqual([{ capability: 'test.api' }]);
  });

  it('порт без номера и config_key отклоняется', () => {
    const y = base().replace('    stack:', '    ports:\n      - {proto: tcp}\n    stack:');
    expect(errorsOf(fixture({ foo: { 'module.yaml': y, 't.hbs': '' } })).length).toBeGreaterThan(0);
  });

  it('routes: неизвестная роль и роль без expose', () => {
    const y = (extra: string) => base('').replace('    stack:', `    expose: {port: 3000, kind: http, routes: [{path: /api/, role: ${extra}}]}\n    stack:`);
    expect(errorsOf(fixture({ foo: { 'module.yaml': y('ghost'), 't.hbs': '' } }))).toEqual(['modules/foo/module.yaml: roles.bar.expose[0].routes: роль "ghost" не объявлена в модуле "foo"']);
    expect(() => loadModules(fixture({ foo: { 'module.yaml': y('bar'), 't.hbs': '' } }))).not.toThrow();
  });

  it('routes: ws, повтор и недопустимые пути', () => {
    const y = (kind: string, paths: string[]) => base('').replace('    stack:', `    expose: {port: 3000, kind: ${kind}, routes: [${paths.map((p) => `{path: "${p}", role: bar}`).join(', ')}]}\n    stack:`);
    const errs = (kind: string, paths: string[]) => errorsOf(fixture({ foo: { 'module.yaml': y(kind, paths), 't.hbs': '' } }));
    expect(errs('ws', ['/api/'])).toEqual(['modules/foo/module.yaml: roles.bar.expose[0].routes: маршруты допустимы только у expose вида http и webhook']);
    expect(errs('http', ['/api/', '/api/'])).toEqual(['modules/foo/module.yaml: roles.bar.expose[0].routes: путь "/api/" повторяется']);
    for (const p of ['/', '/a;b/', '/a{b}/', '/a"b/', '/a$b/', '/a b/', '/api', '/../', '/a/./', '/a/../b/']) expect(errs('http', [p]).length, p).toBeGreaterThan(0);
    expect(() => loadModules(fixture({ foo: { 'module.yaml': y('webhook', ['/api/v1.0/', '/a_b-c~/'.replace('_', '')]), 't.hbs': '' } }))).not.toThrow();
  });

  it('writeOnly: в схеме роли и не строкового типа в схеме модуля', () => {
    const roleY = base('').replace('    stack:', '    config_schema: r.json\n    stack:');
    const wo = (type: string) => JSON.stringify({ type: 'object', properties: { k: { type, writeOnly: true } } });
    expect(errorsOf(fixture({ foo: { 'module.yaml': roleY, 't.hbs': '', 'r.json': wo('string') } }))).toEqual(['modules/foo/module.yaml: roles.bar.config_schema: writeOnly поддерживается только в config_schema модуля, не роли']);
    expect(errorsOf(fixture({ foo: { 'module.yaml': base('config_schema: s.json\n'), 't.hbs': '', 's.json': wo('integer') } }))).toEqual(['modules/foo/module.yaml: config_schema: writeOnly-поле k должно иметь type: string']);
    expect(() => loadModules(fixture({ foo: { 'module.yaml': base('config_schema: s.json\n'), 't.hbs': '', 's.json': wo('string') } }))).not.toThrow();
  });

  it('id не совпадает с каталогом', () => {
    const d = fixture({ foo: { 'module.yaml': base('', 'other'), 't.hbs': '' } });
    expect(errorsOf(d)).toEqual(['modules/foo/module.yaml: id: "other" не совпадает с именем каталога "foo"']);
  });

  it('лишнее поле', () => {
    const d = fixture({ foo: { 'module.yaml': base('zzz: 1\n'), 't.hbs': '' } });
    expect(errorsOf(d)).toEqual(['modules/foo/module.yaml: (корень): лишнее поле "zzz"']);
  });

  it('нет шаблона', () => {
    const d = fixture({ foo: { 'module.yaml': base() } });
    expect(errorsOf(d)).toEqual(['modules/foo/module.yaml: roles.bar.stack.files[0].template: файл не найден']);
  });

  it('путь через ..', () => {
    const y = base().replace('t.hbs', '../x.hbs');
    const d = fixture({ foo: { 'module.yaml': y } });
    expect(errorsOf(d)[0]).toContain('выходит за каталог модуля');
  });

  it('дубль роли в двух модулях', () => {
    const d = fixture({
      foo: { 'module.yaml': base(), 't.hbs': '' },
      baz: { 'module.yaml': base('', 'baz'), 't.hbs': '' },
    });
    expect(errorsOf(d)).toEqual(['modules/foo/module.yaml: roles.bar: роль уже объявлена в модуле "baz" (R1)']);
  });

  it('невалидная config_schema', () => {
    const d = fixture({ foo: { 'module.yaml': base('config_schema: s.json\n'), 't.hbs': '', 's.json': '{"type":"nonsense"}' } });
    expect(errorsOf(d)[0]).toContain('config_schema: невалидная JSON Schema');
  });

  it('собирает несколько ошибок в одно исключение', () => {
    const d = fixture({
      foo: { 'module.yaml': base('zzz: 1\n') },
      baz: { 'module.yaml': base('', 'oops') },
    });
    expect(errorsOf(d).length).toBeGreaterThanOrEqual(3);
  });

  it('несуществующий каталог модулей', () => {
    expect(errorsOf(join(tmpdir(), 'orbit-no-such-dir'))[0]).toContain('Каталог модулей не найден');
  });

  it('пустой каталог и файлы в корне допустимы', () => {
    const d = fixture({});
    expect(loadModules(d).list()).toEqual([]);
    writeFileSync(join(d, 'README.md'), 'x');
    expect(loadModules(d).list()).toEqual([]);
  });

  it('две ingress-фикстуры грузятся вместе, владельца у ingress нет', () => {
    const reg = loadModules(realDir);
    expect(reg.get('ingress-test')?.roles.ingress).toBeDefined();
    expect(reg.get('ingress-test2')?.roles.ingress).toBeDefined();
    expect(reg.roleOwner('ingress')).toBeUndefined();
  });

  it('роль ingress у модуля не ingress-*, роль ядра', () => {
    const host = (role: string) => base('', 'foo', role).replace('    stack:', '    network_mode: host\n    stack:');
    expect(errorsOf(fixture({ foo: { 'module.yaml': base('', 'foo', 'ingress'), 't.hbs': '' } } ))[0]).toContain('только модулям ingress-*');
    expect(errorsOf(fixture({ foo: { 'module.yaml': host('controller'), 't.hbs': '' } }))[0]).toContain('занято ядром');
  });

  it('config_schema с ui:* и format не роняет загрузку и проверяет значения', () => {
    const s = JSON.stringify({ type: 'object', properties: { host: { type: 'string', format: 'hostname', 'ui:widget': 'text' } } });
    const reg = loadModules(fixture({ foo: { 'module.yaml': base('config_schema: s.json\n'), 't.hbs': '', 's.json': s } }));
    expect(reg.configSchema('foo')).toMatchObject({ type: 'object' });
    expect(reg.validateConfig('foo', { host: 'a.example.com' })).toEqual([]);
    expect(reg.validateConfig('foo', { host: 'a b' })).toHaveLength(1);
    expect(reg.validateConfig('nope', {})).toEqual([]);
  });

  it('ports только при network_mode: host', () => {
    const y = base().replace('    stack:', '    ports:\n      - {port: 80, proto: tcp}\n    stack:');
    expect(errorsOf(fixture({ foo: { 'module.yaml': y, 't.hbs': '' } })).join('\n')).toContain('ports допустимы только при network_mode: host');
    const ok = y.replace('    ports:', '    network_mode: host\n    ports:');
    expect(loadModules(fixture({ foo: { 'module.yaml': ok, 't.hbs': '' } })).list()).toHaveLength(1);
  });

  it('пути файлов стека: .., абсолютный, дубли, два compose', () => {
    const one = (f: string) => errorsOf(fixture({ foo: { 'module.yaml': base().replace('{template: t.hbs, path: c.yml}', f), 't.hbs': '' } }));
    expect(one('{template: t.hbs, path: ../c.yml}')[0]).toContain('files[0].path');
    expect(one('{template: t.hbs, path: /etc/c.yml}')[0]).toContain('files[0].path');
    expect(one('{template: t.hbs, path: a/../c.yml}')[0]).toContain('files[0].path');
    const two = base().replace('        - {template: t.hbs, path: c.yml}', '        - {template: t.hbs, path: c.yml, compose: true}\n        - {template: t.hbs, path: c.yml, compose: true}');
    expect(errorsOf(fixture({ foo: { 'module.yaml': two, 't.hbs': '' } }))).toEqual([
      'modules/foo/module.yaml: roles.bar.stack.files: compose: true указан у нескольких файлов, нужен не более чем один',
      'modules/foo/module.yaml: roles.bar.stack.files: путь "c.yml" повторяется',
    ]);
  });

  it('симлинк наружу отклоняется', () => {
    const d = fixture({ foo: { 'module.yaml': base(), 'out/x': '' } });
    const outside = fixture({ x: { 't.hbs': 'secret' } });
    try {
      symlinkSync(join(outside, 'x', 't.hbs'), join(d, 'foo', 't.hbs'));
    } catch {
      return; // нет прав на симлинки (Windows без developer mode)
    }
    expect(errorsOf(d)[0]).toContain('символическую ссылку');
  });
});

describe('loadModules: проверки взаимосвязи полей', () => {
  it('on_change: reload без stack.reload', () => {
    const dir = fixture({ foo: { 'module.yaml': base().replace('path: c.yml}', 'path: c.yml, on_change: reload}'), 't.hbs': '' } });
    expect(errorsOf(dir).join('\n')).toContain('нет stack.reload');
  });
  it('секрет роли без хука install и wire', () => {
    const dir = fixture({ foo: { 'module.yaml': base().replace('      files:', '      secrets: [TOKEN]\n      files:'), 't.hbs': '' } });
    expect(errorsOf(dir).join('\n')).toContain('нет хука install или wire');
  });
  it('requires[].secret снимает проверку только со своего секрета', () => {
    const yaml = base().replace('      files:', '      secrets: [TOKEN, OTHER]\n      files:').replace('roles:', 'requires:\n  - {capability: x.api, secret: TOKEN, scopes: [a]}\nroles:');
    const msg = errorsOf(fixture({ foo: { 'module.yaml': yaml, 't.hbs': '' } })).join('\n');
    expect(msg).toContain('"OTHER"');
    expect(msg).not.toContain('"TOKEN"');
  });
});

describe('exposePort', () => {
  const e = { port: { config_key: 'p', default: 8080 }, kind: 'http' } as const;
  it('число как есть; параметр: роль, затем модуль, затем default', () => {
    expect(exposePort({ port: 3000, kind: 'http' })).toBe(3000);
    expect(exposePort(e)).toBe(8080);
    expect(exposePort(e, undefined, { p: 9000 })).toBe(9000);
    expect(exposePort(e, { p: 9100 }, { p: 9000 })).toBe(9100);
  });
});

describe('loadModules: firewall', () => {
  const mod = (from: string) =>
    fixture({ foo: { 'module.yaml': base().replace('    stack:', `    firewall:\n      - {port: 80, proto: tcp, from: "${from}"}\n    stack:`), 't.hbs': '' } });
  it('допустимые from и config_key', () => {
    for (const f of ['any', 'admin', 'managed', 'role:controller', 'role:ingress', 'role:bar', 'server:main']) expect(() => loadModules(mod(f)), f).not.toThrow();
  });
  it('неизвестная роль и неверный from', () => {
    expect(errorsOf(mod('role:ghost'))).toEqual(['modules/foo/module.yaml: roles.bar.firewall[0].from: роль "ghost" неизвестна']);
    expect(errorsOf(mod('nowhere')).length).toBeGreaterThan(0);
  });
  it('модуль без ролей допустим, поле firewall модуля отвергается', () => {
    const ok = fixture({ ufw: { 'module.yaml': 'id: ufw\nversion: 1.0.0\nroles: {}\nprovides:\n  - {capability: firewall.ufw}\n' } });
    expect(loadModules(ok).get('ufw')?.roles).toEqual({});
    expect(errorsOf(fixture({ ufw: { 'module.yaml': 'id: ufw\nversion: 1.0.0\nroles: {}\n' } })).length).toBeGreaterThan(0);
    expect(errorsOf(fixture({ ufw: { 'module.yaml': 'id: ufw\nversion: 1.0.0\nroles: {}\nprovides: []\n' } })).length).toBeGreaterThan(0);
    const bad = fixture({ ufw: { 'module.yaml': 'id: ufw\nversion: 1.0.0\nroles: {}\nprovides:\n  - {capability: firewall.ufw}\nfirewall: []\n' } });
    expect(errorsOf(bad)[0]).toContain('лишнее поле "firewall"');
  });
});

describe('loadModules: секреты формы и data', () => {
  const withSecrets = (stackExtra: string, roleExtra = '', top = 'config_schema: s.json\n') =>
    base(`      ${stackExtra}\n${roleExtra}${top}`);
  const load = (y: string, schema: unknown = {}) => fixture({ foo: { 'module.yaml': y, 't.hbs': '', 's.json': JSON.stringify(schema) } });
  const form = { type: 'object', required: ['page_password', 'db'], properties: { page_password: { type: 'string', writeOnly: true }, db: { type: 'object', required: ['pass'], properties: { pass: { type: 'string', writeOnly: true } } } } };

  it('секрет из формы не требует хука install или wire', () => {
    expect(() => loadModules(load(withSecrets('secrets: [PAGE_PASSWORD, DB_PASS]'), form))).not.toThrow();
  });
  it('секрет, которого нет в форме, выдать по-прежнему некому; словарь имён не даёт', () => {
    const dict = { type: 'object', properties: { certs: { type: 'object', additionalProperties: { type: 'object', properties: { key: { type: 'string', writeOnly: true } } } } } };
    for (const [name, schema] of [['OTHER', form], ['CERTS_KEY', dict]] as const) {
      expect(errorsOf(load(withSecrets(`secrets: [${name}]`), schema))).toEqual([`modules/foo/module.yaml: roles.bar.stack.secrets: секрет "${name}" некому выдать: у модуля нет хука install или wire (и нет requires[].secret: "${name}")`]);
    }
  });

  it.each([
    ['поле', { ...form, required: ['db'] }, 'page_password', 'PAGE_PASSWORD'],
    ['родитель', { ...form, required: ['page_password'] }, 'db.pass', 'DB_PASS'],
    ['default у поля', { ...form, properties: { ...form.properties, page_password: { ...form.properties.page_password, default: 'x' } } }, 'page_password', 'PAGE_PASSWORD'],
    ['default у родителя', { ...form, properties: { ...form.properties, db: { ...form.properties.db, default: { pass: 'x' } } } }, 'db.pass', 'DB_PASS'],
  ])('без хуков необязательный секрет формы (%s) не считается выданным', (_n, schema, field, name) => {
    expect(errorsOf(load(withSecrets(`secrets: [${name}]`), schema))).toEqual([`modules/foo/module.yaml: roles.bar.stack.secrets: поле ${field} (секрет "${name}") должно быть обязательным и без default, или уберите секрет из stack.secrets`]);
  });

  const wo = { type: 'string', writeOnly: true };
  const moduleErrors = (schema: object) => errorsOf(load(base('config_schema: s.json\n'), { type: 'object', ...schema })).join('\n');
  it.each([
    ['на найденное поле', { properties: { main: wo, spare: { $ref: '#/properties/main' } } }],
    ['на корень', { properties: { key: wo, kids: { type: 'array', items: { $ref: '#' } } } }],
    ['в default', { default: { writeOnly: true, type: 'string' }, properties: { a: { $ref: '#/default' } } }],
  ])('$ref в схеме с writeOnly отклоняется (%s)', (_n, schema) => {
    expect(moduleErrors(schema)).toContain('$ref в properties');
  });
  it('$ref без writeOnly и свойство с именем $ref допустимы; чужая схема нет', () => {
    const ok = (schema: object) => () => loadModules(load(base('config_schema: s.json\n'), { type: 'object', ...schema }));
    expect(ok({ definitions: { s: { type: 'string' } }, properties: { a: { $ref: '#/definitions/s' } } })).not.toThrow();
    expect(ok({ properties: { $ref: { type: 'string' }, k: wo } })).not.toThrow();
    expect(moduleErrors({ properties: { a: { $ref: 'other.json#/x' } } })).toContain('только ссылки внутри схемы');
  });
  it('$ref не обходит запрет writeOnly в схеме роли', () => {
    const y = base('').replace('    stack:', '    config_schema: r.json\n    stack:');
    const schema = { type: 'object', default: { writeOnly: true, type: 'string' }, properties: { a: { $ref: '#/default' } } };
    expect(errorsOf(fixture({ foo: { 'module.yaml': y, 't.hbs': '', 'r.json': JSON.stringify(schema) } }))[0]).toContain('writeOnly поддерживается только в config_schema модуля');
  });
  it('writeOnly не boolean отклоняется', () => {
    expect(moduleErrors({ properties: { a: { type: 'string', writeOnly: 'true' } } })).toContain('config_schema: writeOnly в properties.a должно быть true или false');
  });

  it.each([
    ['items', { properties: { a: { type: 'array', items: wo } } }, 'properties.a.items'],
    ['allOf', { allOf: [{ properties: { a: wo } }] }, 'allOf.0.properties.a'],
    ['anyOf', { properties: { a: { anyOf: [wo] } } }, 'properties.a.anyOf.0'],
    ['oneOf', { oneOf: [{ properties: { a: wo } }] }, 'oneOf.0.properties.a'],
    ['then', { if: { required: ['a'] }, then: { properties: { a: wo } } }, 'then.properties.a'],
    ['definitions и $ref', { definitions: { s: wo }, properties: { a: { $ref: '#/definitions/s' } } }, 'definitions.s'],
    ['patternProperties', { patternProperties: { '^x': wo } }, 'patternProperties.^x'],
    ['dependencies', { dependencies: { a: { properties: { b: wo } } } }, 'dependencies.a.properties.b'],
    ['корень', { writeOnly: true }, '(корень)'],
  ])('writeOnly там, где его не увидит Orbit (%s), отклоняется', (_n, schema, at) => {
    expect(errorsOf(load(base('config_schema: s.json\n'), { type: 'object', ...schema }))).toContain(
      `modules/foo/module.yaml: config_schema: writeOnly в ${at} Orbit не распознает (секрет попал бы в базу открытым текстом): допустимы только properties и additionalProperties`,
    );
  });
  it('свойство с именем writeOnly и значение default не ключевое слово', () => {
    const schema = { type: 'object', properties: { writeOnly: { type: 'boolean' }, a: { type: 'object', default: { writeOnly: true } } }, definitions: { writeOnly: { type: 'string' } } };
    expect(() => loadModules(load(base('config_schema: s.json\n'), schema))).not.toThrow();
  });

  it('data: секреты объявлены в stack.secrets роли', () => {
    const data = (s: string) => `    data: {volumes: [v], secrets: [${s}]}\n`;
    const reg = loadModules(load(withSecrets('secrets: [PAGE_PASSWORD]', data('PAGE_PASSWORD')), form));
    expect(reg.roleOwner('bar')?.role.data).toEqual({ volumes: ['v'], secrets: ['PAGE_PASSWORD'] });
    expect(errorsOf(load(withSecrets('secrets: [PAGE_PASSWORD]', data('NOPE')), form))).toEqual(['modules/foo/module.yaml: roles.bar.data.secrets: секрет "NOPE" не объявлен в stack.secrets роли']);
    expect(errorsOf(load(withSecrets('secrets: [PAGE_PASSWORD]', '    data: {volumes: ["a b"], secrets: [PAGE_PASSWORD]}\n'), form)).length).toBeGreaterThan(0);
  });
});

describe('login и presets', () => {
  const role = (extra: string) => base().replace('    stack:', `${extra}    stack:`).replace('      files:', '      hook_secrets: [PASS]\n      files:');
  const load = (yaml: string) => fixture({ foo: { 'module.yaml': yaml, 't.hbs': '' } });
  const login = (s: string) => `    login: {username_key: user, password_secret: ${s}}\n`;

  it('объявленные секрет и роли принимаются', () => {
    const m = loadModules(load(`${role(login('PASS'))}presets:\n  - {title: Набор, roles: [bar]}\n`)).get('foo')!;
    expect(m.roles.bar.login).toEqual({ username_key: 'user', password_secret: 'PASS' });
    expect(m.presets).toEqual([{ title: 'Набор', roles: ['bar'] }]);
  });
  it('login.password_secret не объявлен у роли', () => {
    expect(errorsOf(load(role(login('NOPE'))))).toEqual(['modules/foo/module.yaml: roles.bar.login.password_secret: секрет "NOPE" не объявлен в stack.secrets или stack.hook_secrets роли']);
  });
  it('presets называет чужую роль', () => {
    expect(errorsOf(load(`${role('')}presets:\n  - {title: Набор, roles: [bar, ghost]}\n`))).toEqual(['modules/foo/module.yaml: presets[0].roles: роль "ghost" не объявлена в модуле "foo"']);
  });
});
