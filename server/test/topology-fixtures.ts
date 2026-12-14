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

const domains = { controller: 'orbit.example.com', komodo: 'komodo.example.com', panel: 'panel.example.com', subscription: 'sub.example.com' };

/** T2: контроллер с панелью и отдельный сервер подписок. */
export function twoServers(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'test-panel'], ingress: 'test' },
      { id: 'sub', address: '203.0.113.12', roles: ['ingress', 'test-sub'], ingress: 'test' },
    ],
    modules: { 'test-panel': {}, 'test-sub': {} },
    domains,
  };
}

/** 10 серверов: контроллер с панелью, сервер подписок и восемь нод. */
export function tenServers(): Topology {
  const t = twoServers();
  for (let i = 1; i <= 8; i++) t.servers.push({ id: `node${i}`, address: `203.0.113.${20 + i}`, roles: ['test-node'] });
  t.modules['test-node'] = {};
  return t;
}

export const topologyFixtures: Record<string, () => Topology> = { t1: singleServer, t2: twoServers, t10: tenServers };
