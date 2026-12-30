import type { RoleSpec } from '../modules/registry.ts';

/** Роли ядра: их объявляет Orbit, а не модуль. Остальные роли берутся из модулей. */
export const BUILTIN_ROLES: Record<string, RoleSpec> = {
  // имя роли приходит от пользователя: constructor не должен найтись в прототипе
  __proto__: null as never,
  controller: {
    description: 'Orbit, Komodo Core и ingress контроллера',
    expose: [
      // /api/backup/: одноразовые ссылки контейнера бэкапа на серверах (ключ, передача копий), без allow-списка администратора
      // /ws/periphery: агенты Komodo приходят с неизвестных заранее адресов и проходят проверку парой ключей
      { port: 8080, kind: 'http', domain_key: 'controller', open_paths: ['/hooks/', '/api/backup/'], open_ports: [{ path: '/ws/periphery', port: 9120 }], large_uploads: true },
      // отдельный домен остался у установок, агенты которых подключены к нему
      { port: 9120, kind: 'ws', domain_key: 'komodo', domain_optional: true },
    ],
  },
};
