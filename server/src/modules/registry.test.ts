import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules, ModuleLoadError } from './registry.ts';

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
});
