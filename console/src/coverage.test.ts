// У каждого поля топологии и параметров модулей есть ровно одно место в консоли: новое поле без записи в fieldHome.ts роняет этот тест.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../../server/src/modules/registry.ts';
import { AUTO, FIELD_HOME, moduleHome, NOT_EDITABLE, roleHome } from './fieldHome.ts';

const root = resolve(import.meta.dirname, '../..');
type Schema = { $ref?: string; definitions?: Record<string, Schema>; properties?: Record<string, Schema>; items?: Schema; additionalProperties?: Schema | boolean };
const schema = JSON.parse(readFileSync(resolve(root, 'server/src/topology/topology.schema.json'), 'utf8')) as Schema;

/** Пути конечных полей; элементы списков и ключи словарей обозначены звёздочкой. */
function leaves(node: Schema, path: string[] = []): string[] {
  if (node.$ref) return leaves(schema.definitions![node.$ref.split('/').pop()!], path);
  if (node.properties) return Object.entries(node.properties).flatMap(([k, v]) => leaves(v, [...path, k]));
  const inner = node.items ?? (typeof node.additionalProperties === 'object' ? node.additionalProperties : undefined);
  return inner ? leaves(inner, [...path, '*']) : [path.join('.')];
}

describe('одно место на каждое поле', () => {
  it('topology.schema.json: таблица называет все поля и ни одного лишнего', () => {
    expect(Object.keys(FIELD_HOME).sort()).toEqual(leaves(schema).sort());
    for (const home of Object.values(FIELD_HOME)) expect(home === AUTO || home === NOT_EDITABLE || home.startsWith('/')).toBe(true);
  });

  it('config_schema всех модулей: у параметров есть экран', () => {
    const registry = loadModules(resolve(root, 'modules'));
    const lost: string[] = [];
    let checked = 0;
    for (const m of registry.list()) {
      const roles = Object.entries(m.roles).map(([name, r]) => ({ name, placement: r.placement }));
      const own = registry.configSchema(m.id);
      if (own) { checked++; if (!moduleHome({ roles })) lost.push(m.id); }
      for (const r of roles) if (registry.roleConfigSchema(m.id, r.name)) { checked++; if (!roleHome(r)) lost.push(`${m.id}.${r.name}`); }
    }
    expect(checked).toBeGreaterThan(0);
    expect(lost).toEqual([]);
  });

  it('сертификаты: подписи и пояснения без имён из кода', () => {
    const registry = loadModules(resolve(root, 'modules'));
    for (const id of ['ingress-nginx', 'ingress-caddy']) {
      const shown: string[] = [];
      const walk = (n: unknown): void => {
        if (!n || typeof n !== 'object') return;
        const o = n as Record<string, unknown>;
        for (const k of ['title', 'description']) if (typeof o[k] === 'string') shown.push(o[k] as string);
        // значение списка без подписи показывается как есть
        if (Array.isArray(o.enum)) shown.push(...(o.enum as string[]));
        Object.values(o).forEach(walk);
      };
      walk(registry.configSchema(id));
      expect(shown.filter((s) => /cert_mode|acme_|letsencrypt|^custom$|^acme$|Variable|certs\/|listen \[/.test(s))).toEqual([]);
    }
  });

  it('модуль без видимой карточки и без своего экрана места не имеет', () => {
    expect(moduleHome({ roles: [{ name: 'backup', placement: 'has-backup' }] })).toBeUndefined();
    expect(roleHome({ name: 'probe', placement: 'link-from' })).toBeUndefined();
    expect(roleHome({ name: 'ingress' })).toBeUndefined();
  });
});
