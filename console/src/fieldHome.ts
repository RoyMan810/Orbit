// Где в консоли живёт каждое поле топологии и параметры модулей. Отсюда берут адреса fieldHref и тест coverage.test.ts: второй таблицы нет.

/** Поле заполняет сам Orbit, человек его не меняет. */
export const AUTO = 'auto';
/** Поля нет ни в одной форме консоли: значение приходит только из файла при импорте. */
export const NOT_EDITABLE = 'file';
/** Карточка сервиса на странице сервера. */
export const SERVICE = '/servers/:server#service-:role';

const SERVER = '/servers/:server';
const FIREWALL = '/servers/:server#firewall';
export const CERTIFICATES = '/settings#certificates';
export const MONITORING = '/settings#monitoring';
export const MONITORING_PARAMS = '/settings#ports';
const BACKUPS = '/backups';
const CASCADES = '/cascades';
const ADOPTED = 'servers.*.adopted.*';

/** Ключ: путь поля по topology.schema.json (* вместо номера и ключа словаря). */
export const FIELD_HOME: Record<string, string> = {
  version: AUTO,
  'servers.*.id': SERVER,
  'servers.*.address': `${SERVER}#address`,
  'servers.*.roles.*': SERVER,
  'servers.*.ingress': `${SERVER}#sites`,
  [`${ADOPTED}.project`]: AUTO,
  [`${ADOPTED}.run_directory`]: AUTO,
  [`${ADOPTED}.files.*`]: AUTO,
  [`${ADOPTED}.level`]: SERVER,
  [`${ADOPTED}.roles.*.containers.*`]: AUTO,
  [`${ADOPTED}.roles.*.database.container`]: AUTO,
  [`${ADOPTED}.roles.*.database.database`]: AUTO,
  [`${ADOPTED}.roles.*.database.user`]: AUTO,
  [`${ADOPTED}.roles.*.database.image`]: AUTO,
  [`${ADOPTED}.roles.*.paths.*`]: AUTO,
  'servers.*.adopted_static.*.role': AUTO,
  'servers.*.adopted_static.*.root': AUTO,
  'servers.*.role_config.*': SERVICE,
  // включение модуля: добавление сервиса; у модуля копий — «Делать бэкапы»; параметры: moduleHome
  'modules.*.auto_update': '/updates',
  'modules.*.allow_latest': '/updates',
  'modules.*.config': SERVICE,
  'domains.*': SERVICE,
  'links.*.id': CASCADES,
  'links.*.kind': AUTO,
  'links.*.from': CASCADES,
  'links.*.to': CASCADES,
  'links.*.outbound': CASCADES,
  'links.*.bridge_port': CASCADES,
  'links.*.expected_exit_ip': CASCADES,
  'links.*.thresholds.failure': CASCADES,
  'links.*.thresholds.success': CASCADES,
  'links.*.service_user': CASCADES,
  'firewall.admin_allow_from.*': '/settings#access',
  'firewall.ssh.port': NOT_EDITABLE,
  'firewall.ssh.allow_from.*': NOT_EDITABLE,
  'firewall.per_server.*.ssh.port': NOT_EDITABLE,
  'firewall.per_server.*.ssh.allow_from.*': FIREWALL,
  'firewall.per_server.*.manage': FIREWALL,
  'firewall.per_server.*.delete_foreign.*': FIREWALL,
  'firewall.per_server.*.close_published.*.port': FIREWALL,
  'firewall.per_server.*.close_published.*.proto': FIREWALL,
  'firewall.per_server.*.close_published.*.allow_from.*': FIREWALL,
  'backups.schedule': BACKUPS,
  'backups.retention.daily': BACKUPS,
  'backups.retention.weekly': BACKUPS,
  'backups.retention.monthly': BACKUPS,
  'backups.retention.pre_update': BACKUPS,
  'backups.local_dir': BACKUPS,
  'backups.telegram': BACKUPS,
  'maintenance.update_window_minutes': '/updates',
  'monitoring.points.*': MONITORING,
  'monitoring.interval_seconds': MONITORING,
  'monitoring.thresholds.failure': MONITORING,
  'monitoring.thresholds.success': MONITORING,
  'monitoring.resources.cpu.warning': MONITORING,
  'monitoring.resources.cpu.critical': MONITORING,
  'monitoring.resources.mem.warning': MONITORING,
  'monitoring.resources.mem.critical': MONITORING,
  'monitoring.resources.disk.warning': MONITORING,
  'monitoring.resources.disk.critical': MONITORING,
  'notifications.deadman_url': '/settings#deadman',
};

type Role = { name: string; placement?: string };

/** Экран общих параметров модуля по свойствам манифеста; undefined: показать их негде. */
export function moduleHome(m: { roles: Role[] }): string | undefined {
  if (m.roles.some((r) => r.name === 'ingress')) return CERTIFICATES;
  if (m.roles.some((r) => r.name === 'monitoring')) return MONITORING_PARAMS;
  return m.roles.some((r) => !r.placement) ? FIELD_HOME['modules.*.config'] : undefined;
}
/** Параметры роли: в карточке сервиса; у веб-сервера и ролей, которые Orbit ставит сам, карточки нет. */
export const roleHome = (r: Role): string | undefined => (r.placement || r.name === 'ingress' ? undefined : FIELD_HOME['servers.*.role_config.*']);
