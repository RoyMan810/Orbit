import { resolve } from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  consoleDir: string;
  /** Каталог модулей (modules/<id>/module.yaml). */
  modulesDir: string;
  /** Адрес Komodo для Orbit: https://KOMODO_HOST или http:// только на loopback (контроллер ходит в Komodo мимо ingress). */
  komodoUrl: string;
  /** Адрес Komodo для агентов и UI (https://<домен Komodo>); по умолчанию равен komodoUrl, при loopback komodoUrl обязателен. */
  komodoPublicUrl: string;
  /** Каталог секретов установщика (wizard-code, bootstrap-admin, komodo-service.json). */
  secretsDir: string;
  /** Домен Orbit (ORBIT_DOMAIN): по нему проверяется Origin изменяющих запросов; без домена проверка выключена (только dev). */
  orbitDomain: string;
  /** Адреса администратора, переданные установщиком. */
  adminAllow: string[];
  /** Сведения об ingress контроллера, поставленном установщиком (ТЗ 4.1); null: установщик свой nginx не ставил. */
  controller: { serverName: string; certMode: 'acme_http01' | 'custom'; acmeEmail?: string; acmeServer?: 'letsencrypt' | 'letsencrypt_test'; ipv6?: boolean } | null;
  /** Полное имя образа Orbit (ORBIT_IMAGE из compose установщика); null: установка старше этой переменной. */
  orbitImage: string | null;
  logLevel: string;
}

// Конфиг из окружения; при ошибке бросает понятное исключение.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rawPort = env.ORBIT_PORT ?? '8080';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ORBIT_PORT: ожидается целое 1..65535, получено "${rawPort}"`);
  }
  const host = env.ORBIT_LISTEN_HOST || '127.0.0.1';
  const komodoUrl = (env.KOMODO_URL ?? '').replace(/\/+$/, '');
  const loopbackHttp = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(:\d+)?$/i.test(komodoUrl);
  if (!komodoUrl.startsWith('https://') && !loopbackHttp) {
    throw new Error('KOMODO_URL: обязателен, https://KOMODO_HOST (http:// только для 127.0.0.1, [::1], localhost)');
  }
  const publicRaw = (env.KOMODO_PUBLIC_URL ?? '').replace(/\/+$/, '');
  if (loopbackHttp && !publicRaw) throw new Error('KOMODO_PUBLIC_URL: обязателен, если KOMODO_URL указывает на loopback (агентам нельзя отдавать loopback-адрес)');
  const komodoPublicUrl = publicRaw || komodoUrl;
  if (!komodoPublicUrl.startsWith('https://')) throw new Error('KOMODO_PUBLIC_URL: только https://');
  const orbitDomain = (env.ORBIT_DOMAIN ?? '').trim();
  if (!orbitDomain && env.NODE_ENV === 'production') throw new Error('ORBIT_DOMAIN: обязателен в production');
  const certMode = env.ORBIT_CERT_MODE?.trim() as 'acme_http01' | 'custom' | undefined;
  const serverName = env.ORBIT_CONTROLLER_SERVER?.trim();
  if (certMode && certMode !== 'acme_http01' && certMode !== 'custom') throw new Error('ORBIT_CERT_MODE: acme_http01 или custom');
  const acmeServer = env.ORBIT_ACME_SERVER?.trim();
  if (acmeServer && acmeServer !== 'letsencrypt' && acmeServer !== 'letsencrypt_test') throw new Error('ORBIT_ACME_SERVER: letsencrypt или letsencrypt_test');
  return {
    controller: certMode && serverName ? { serverName, certMode, acmeEmail: env.ORBIT_ACME_EMAIL?.trim() || undefined, acmeServer: (acmeServer || undefined) as 'letsencrypt' | 'letsencrypt_test' | undefined, ipv6: env.ORBIT_IPV6?.trim() !== '0' } : null,
    orbitDomain,
    orbitImage: env.ORBIT_IMAGE?.trim() || null,
    komodoUrl,
    komodoPublicUrl,
    secretsDir: resolve(env.ORBIT_SECRETS_DIR || './secrets'),
    adminAllow: (env.ORBIT_ADMIN_ALLOW ?? '').split(',').map((a) => a.trim()).filter(Boolean),
    // под vitest логи молчат
    logLevel: env.ORBIT_LOG_LEVEL || (process.env.VITEST ? 'silent' : 'info'),
    host,
    port,
    dataDir: resolve(env.ORBIT_DATA_DIR || './data'),
    modulesDir: resolve(env.ORBIT_MODULES_DIR || resolve(import.meta.dirname, '../../modules')),
    consoleDir: resolve(env.ORBIT_CONSOLE_DIR || resolve(import.meta.dirname, '../../console/dist')),
  };
}
