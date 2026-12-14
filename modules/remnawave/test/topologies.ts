// Топологии для тестов модуля: T1 (всё на одном сервере) и T2 (панель и страница на main, ноды отдельно).
import { resolve } from 'node:path';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { emptyTopology, type Topology } from '../../../server/src/topology/types.ts';

export const PROFILE = '11111111-1111-4111-8111-111111111111';
const domains = { controller: 'orbit.example.com', komodo: 'komodo.example.com', panel: 'panel.example.com', subscription: 'sub.example.com' };
const ingressCfg = { cert_mode: 'custom' };

/** Реестр из каталога modules/: настоящие remnawave и ingress-nginx. */
export const registry = () => loadModules(resolve(import.meta.dirname, '../..'));

/** T1: контроллер, ingress, панель, нода и (по withSub) Subscription Page на одном сервере. */
export function t1(withSub = true): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      {
        id: 'main',
        address: '203.0.113.11',
        roles: ['controller', 'ingress', 'panel', 'node', ...(withSub ? ['subscription-page'] : [])],
        ingress: 'nginx',
        role_config: { node: { config_profile: PROFILE } },
      },
    ],
    modules: { remnawave: { config: {} }, 'ingress-nginx': { config: ingressCfg } },
    domains,
  };
}

/** T2: main с контроллером, панелью и страницей; две ноды на отдельных серверах (у второй свой порт и имя). */
export function t2(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'panel', 'subscription-page'], ingress: 'nginx' },
      { id: 'node1', address: '203.0.113.21', roles: ['node'], role_config: { node: { config_profile: PROFILE } } },
      { id: 'node2', address: '203.0.113.22', roles: ['node'], role_config: { node: { config_profile: PROFILE, node_port: 2223, name: 'de-exit' } } },
    ],
    modules: { remnawave: { config: {} }, 'ingress-nginx': { config: ingressCfg } },
    domains,
  };
}

/** T3: Subscription Page на отдельном сервере (проверка «один шаблон, другой адрес панели»). */
export function t3(): Topology {
  const t = t2();
  t.servers[0].roles = ['controller', 'ingress', 'panel'];
  t.servers.push({ id: 'sub', address: '203.0.113.12', roles: ['ingress', 'subscription-page'], ingress: 'nginx' });
  return t;
}

export const fixtures: Record<string, () => Topology> = { t1: () => t1(true), 't1-nosub': () => t1(false), t2, t3 };
