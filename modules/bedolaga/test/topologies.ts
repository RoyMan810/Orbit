// Топологии для тестов модуля bedolaga: T1 (всё на одном сервере с контроллером) и T2 (панель отдельно от бота и кабинета).
import { resolve } from 'node:path';
import { loadModules } from '../../../server/src/modules/registry.ts';
import { emptyTopology, type Topology } from '../../../server/src/topology/types.ts';

const domains = { controller: 'orbit.example.com', komodo: 'komodo.example.com', panel: 'panel.example.com', subscription: 'sub.example.com', bot: 'bot.example.com', cabinet: 'cabinet.example.com' };
const ingressCfg = { cert_mode: 'custom' };
const bedolaga = (extra: Record<string, unknown> = {}) => ({ config: { bot_token: { $secret: 'set', rev: 1 }, admin_ids: '111,222', ...extra } });

/** Реестр из каталога modules/: настоящие bedolaga, remnawave и ingress-nginx. */
export const registry = () => loadModules(resolve(import.meta.dirname, '../..'));

/** T1: контроллер, ingress, панель, бот и кабинет на одном сервере; порт бота 8088 (8080 занимает Orbit). */
export function t1(withSub = false): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'panel', ...(withSub ? ['subscription-page'] : []), 'bot', 'cabinet'], ingress: 'nginx' }],
    modules: { remnawave: { config: {} }, bedolaga: bedolaga({ web_api_port: 8088 }), 'ingress-nginx': { config: ingressCfg } },
    domains,
  };
}

/** T2: main с контроллером и панелью, бот и кабинет на отдельном сервере с собственным ingress (порт бота по умолчанию 8080). */
export function t2(mode: 'polling' | 'webhook' = 'polling'): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'panel'], ingress: 'nginx' },
      { id: 'bot1', address: '203.0.113.31', roles: ['ingress', 'bot', 'cabinet'], ingress: 'nginx' },
    ],
    modules: { remnawave: { config: {} }, bedolaga: bedolaga({ run_mode: mode }), 'ingress-nginx': { config: ingressCfg } },
    domains,
  };
}

export const fixtures: Record<string, () => Topology> = { t1: () => t1(false), 't1-sub': () => t1(true), t2: () => t2('polling'), 't2-webhook': () => t2('webhook') };
