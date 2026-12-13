import { resolve } from 'node:path';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  consoleDir: string;
  /** https://KOMODO_HOST */
  komodoUrl: string;
  /** Адрес Komodo для агентов (https://<домен Komodo>); по умолчанию равен komodoUrl. */
  komodoPublicUrl: string;
  /** Домен Orbit (ORBIT_DOMAIN): по нему проверяется Origin изменяющих запросов; без домена проверка выключена (только dev). */
  orbitDomain: string;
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
  if (!komodoUrl.startsWith('https://')) throw new Error('KOMODO_URL: обязателен, только https://KOMODO_HOST');
  const komodoPublicUrl = (env.KOMODO_PUBLIC_URL ?? '').replace(/\/+$/, '') || komodoUrl;
  if (!komodoPublicUrl.startsWith('https://')) throw new Error('KOMODO_PUBLIC_URL: только https://');
  const orbitDomain = (env.ORBIT_DOMAIN ?? '').trim();
  if (!orbitDomain && env.NODE_ENV === 'production') throw new Error('ORBIT_DOMAIN: обязателен в production');
  return {
    orbitDomain,
    komodoUrl,
    komodoPublicUrl,
    host,
    port,
    dataDir: resolve(env.ORBIT_DATA_DIR || './data'),
    consoleDir: resolve(env.ORBIT_CONSOLE_DIR || resolve(import.meta.dirname, '../../console/dist')),
  };
}
