import type { RoleSpec } from '../modules/registry.ts';

/** Роли ядра: их объявляет Orbit, а не модуль. Остальные роли берутся из модулей. */
export const BUILTIN_ROLES: Record<string, RoleSpec> = {
  controller: {
    description: 'Orbit, Komodo Core и ingress контроллера',
    expose: [
      { port: 8080, kind: 'http', domain_key: 'controller', open_paths: ['/hooks/'] },
      { port: 9120, kind: 'ws', domain_key: 'komodo' },
    ],
  },
  monitoring: { description: 'Gatus: проверки и оповещения' },
};
