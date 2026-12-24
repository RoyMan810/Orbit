// Теги и метки образов пробы и бэкапа для images.yml. Значения берутся из отрисованных compose тем же
// renderRole, что и в работе Orbit: алгоритм хеша и порядок файлов здесь не повторяются.
import { resolve } from 'node:path';
import { loadModules } from '../server/src/modules/registry.ts';
import { renderRole } from '../server/src/render/render.ts';
import { emptyTopology } from '../server/src/topology/types.ts';

const registry = loadModules(resolve(import.meta.dirname, '../modules'));
// адреса из диапазонов для документации: на хеш топология не влияет
const topology = {
  ...emptyTopology(['198.51.100.7']),
  servers: [{ id: 'main', address: '203.0.113.10', roles: ['monitoring', 'backup'] }],
  modules: { 'monitoring-gatus': { config: {} }, backup: { config: {} } },
  domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com' },
};

for (const [name, role] of [['probe', 'monitoring'], ['backup', 'backup']]) {
  const compose = renderRole(topology, registry, 'main', role)!.files.find((f) => f.path === 'compose.yaml')!.contents;
  const tag = compose.match(new RegExp(`image: orbit-${name}:([0-9a-f]{12})\\b`))?.[1];
  const sha = compose.match(new RegExp(`orbit\\.${name}\\.sha256: ([0-9a-f]{64})\\b`))?.[1];
  if (!tag || !sha?.startsWith(tag)) throw new Error(`orbit-${name}: в compose нет согласованных тега и метки`);
  console.log(`${name}_tag=${tag}\n${name}_sha=${sha}`);
}
