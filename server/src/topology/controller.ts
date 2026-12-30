// Топология контроллера: Orbit, Komodo, их ingress nginx (модуль ingress-nginx) и Gatus контроллера (модуль monitoring-gatus).
// Одна функция для CLI установщика и для черновика Orbit, чтобы файлы совпадали байт в байт.
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { emptyTopology, type Topology } from './types.ts';
import type { InstalledDomains } from './validate.ts';

export interface ControllerOptions {
  /** Имя сервера контроллера в Komodo (и id в топологии). */
  serverName: string;
  orbitDomain: string;
  /** Отдельный домен Komodo; не задан: агенты подключаются через домен Orbit. */
  komodoDomain?: string;
  adminAllow?: string[];
  certMode: 'acme_http01' | 'custom';
  acmeEmail?: string;
  acmeServer?: 'letsencrypt' | 'letsencrypt_test';
  /** false: на хосте нет IPv6 (/proc/net/if_inet6), nginx не должен слушать [::]; по умолчанию true. */
  ipv6?: boolean;
}

export function controllerTopology(o: ControllerOptions): Topology {
  const t = emptyTopology(o.adminAllow);
  t.servers = [{ id: o.serverName, roles: ['controller', 'ingress', 'monitoring'], ingress: 'nginx' }];
  t.domains = { controller: o.orbitDomain, ...(o.komodoDomain ? { komodo: o.komodoDomain } : {}) };
  t.modules = {
    'ingress-nginx': {
      config: {
        cert_mode: o.certMode,
        ...(o.acmeEmail ? { acme_email: o.acmeEmail } : {}),
        ...(o.certMode === 'acme_http01' ? { acme_server: o.acmeServer ?? 'letsencrypt' } : {}),
        ipv6: o.ipv6 !== false,
        extra_config: {},
      },
    },
    'monitoring-gatus': { config: {} },
  };
  return t;
}

/** Домен Komodo из окружения, если он отличается от домена Orbit (установка с двумя доменами). */
export function separateKomodoDomain(config: Config): string | undefined {
  const host = new URL(config.komodoPublicUrl).hostname;
  return config.orbitDomain && host !== config.orbitDomain ? host : undefined;
}

/** Домены установки для validateTopology; без ORBIT_DOMAIN (dev) сверять не с чем. */
export const installedDomains = (config: Config): InstalledDomains | undefined =>
  (config.orbitDomain ? { controller: config.orbitDomain, komodo: separateKomodoDomain(config) } : undefined);

/** Параметры из окружения Orbit (задаёт установщик) и адреса администратора, если заданы; null: ingress установщиком не ставился. */
export function controllerOptions(config: Config, adminAllow?: string[]): ControllerOptions | null {
  if (!config.controller || !config.orbitDomain) return null;
  return { ...config.controller, orbitDomain: config.orbitDomain, komodoDomain: separateKomodoDomain(config), adminAllow };
}

/** Черновик контроллера, если Orbit ещё ничего не применял и черновика нет; true, если создан. */
export function ensureControllerDraft(db: Db, options: ControllerOptions | null, author = 'setup'): boolean {
  if (!options) return false;
  const has = (id: string) => !!db.prepare('SELECT 1 FROM drafts WHERE id = ?').get(id);
  if (has('topology') || has('applied')) return false;
  db.prepare('INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?)').run('topology', JSON.stringify(controllerTopology(options)), author, new Date().toISOString());
  addRevision(db, author, 'Автоматически создан черновик топологии контроллера (ingress nginx установщика)');
  return true;
}
