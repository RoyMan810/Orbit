import { resolve } from 'node:path';
import { loadModules } from '../src/modules/registry.ts';
import { emptyTopology, type Topology } from '../src/topology/types.ts';

export const fixtureRegistry = () => loadModules(resolve(import.meta.dirname, 'fixtures/modules'));

/** Топология T1 из фикстур: всё на одном сервере. */
export function singleServer(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'test-panel', 'test-sub'], ingress: 'test' }],
    modules: { 'test-panel': {}, 'test-sub': {} },
    domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com', panel: 'panel.example.com', subscription: 'sub.example.com' },
  };
}
