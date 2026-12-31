import type { Db } from '../db/index.ts';
// Модель топологии. Секретов здесь нет: токены и пароли живут в секретах Komodo.

/** Значение servers[].ingress: на сервере работает чужой ingress (контейнер или служба хоста). */
export const EXTERNAL_INGRESS = 'external';

export interface AdoptedProject {
  project: string;
  run_directory: string;
  /** Compose-файлы относительно run_directory. */
  files: string[];
  level: 'observe' | 'manage';
  roles: Record<string, AdoptedRole>;
}

/** Найденные при обнаружении контейнеры и данные роли: по ним, а не по манифесту, идут бэкап и восстановление. */
export interface AdoptedRole {
  /** Первый контейнер главный, остальные спутники (БД, кэш). */
  containers: string[];
  database?: { container: string; database: string; user: string; image: string };
  /** Имя из backup.files или backup.compare_files манифеста -> путь на хосте. */
  paths?: Record<string, string>;
}

/** Роль, установленная готовыми файлами без контейнера: только наблюдение по домену. */
export interface AdoptedStatic {
  role: string;
  /** Каталог, который раздаёт внешний ingress. */
  root: string;
}

export interface TopologyServer {
  id: string;
  address?: string;
  roles: string[];
  /** Тип ingress (nginx, caddy): модуль ingress-<тип> должен быть в реестре (R4). EXTERNAL_INGRESS: чужой ingress, Orbit его не меняет. */
  ingress?: string;
  /** Принятые установки. */
  adopted?: AdoptedProject[];
  adopted_static?: AdoptedStatic[];
  /** Параметры экземпляра роли на этом сервере (профиль конфигурации ноды, порт и т. п.); форма: config_schema роли. */
  role_config?: Record<string, Record<string, unknown>>;
}

export interface TopologyModule {
  auto_update?: boolean;
  allow_latest?: boolean;
  /** Параметры модуля; форма задаётся его config_schema. */
  config?: Record<string, unknown>;
}

export interface TopologyLink {
  id: string;
  kind: 'cascade';
  from: string;
  to: string;
  outbound: 'vless' | 'hysteria2';
  bridge_port: number;
  expected_exit_ip: string;
  thresholds?: { failure?: number; success?: number };
  /** Служебный пользователь панели, под которым проверяется каскад (C3). */
  service_user?: string;
}

export interface SshFirewall {
  port?: number;
  allow_from?: string[];
}

export interface ServerFirewall {
  ssh?: SshFirewall;
  /** Orbit управляет UFW этого сервера; по умолчанию нет. */
  manage?: boolean;
  /** Строки raw чужих правил (без метки orbit:), которые администратор разрешил удалить. */
  delete_foreign?: string[];
  /** Опубликованные порты Docker, закрываемые через DOCKER-USER; действует только при manage. */
  close_published?: ClosePort[];
}

export interface ClosePort {
  port: number;
  proto: 'tcp' | 'udp';
  /** Кому порт остаётся открыт (IP или CIDR); не задано: firewall.admin_allow_from. */
  allow_from?: string[];
}

interface LimitPair { warning: number; critical: number }
/** Пороги тревог о нагрузке, проценты: «Предупредить» и «Срочно». */
export interface Limits { cpu: LimitPair; mem: LimitPair; disk: LimitPair }
export const LOAD_METRICS = [['cpu', 'Процессор'], ['mem', 'Память'], ['disk', 'Диск']] as const;

export interface Topology {
  version: 1;
  servers: TopologyServer[];
  modules: Record<string, TopologyModule>;
  domains: Record<string, string>;
  links: TopologyLink[];
  firewall: {
    ssh?: SshFirewall;
    admin_allow_from: string[];
    per_server?: Record<string, ServerFirewall>;
  };
  backups?: {
    schedule?: string;
    retention?: { daily?: number; weekly?: number; monthly?: number; pre_update?: number };
    local_dir?: string;
    telegram?: boolean;
  };
  maintenance?: { update_window_minutes?: number };
  monitoring?: {
    points?: string[];
    interval_seconds?: number;
    thresholds?: { failure?: number; success?: number };
    /** Одни на все серверы; не заданы: Orbit не меняет пороги в Komodo. */
    resources?: Limits;
  };
  notifications?: {
    deadman_url?: string | null;
  };
}

export type IssueRule = 'schema' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7' | 'R8';

export interface Issue {
  rule: IssueRule;
  /** error блокирует сохранение черновика, warning только показывается. */
  severity: 'error' | 'warning';
  /** Путь к полю топологии, например servers[1].roles[0]. */
  path: string;
  message: string;
  /** Что сделать; пустая строка, если делать нечего. */
  hint: string;
  /** Имя сервера: в тексте его нет, в общих списках оно стоит перед ним. */
  server?: string;
}

/** Разбор сохранённой топологии: убирает устаревшие modules.<id>.version (не читалось), maintenance.windows (окна в таблице maintenance_windows) notifications.telegram (чат в настройках Orbit) и notifications.panel_notifications (ни на что не влияло), иначе схема отвергла бы старый черновик. */
export function parseStoredTopology(body: string): Topology {
  const t = JSON.parse(body) as Topology;
  if (t.maintenance) delete (t.maintenance as { windows?: unknown }).windows;
  if (t.notifications) {
    delete (t.notifications as { telegram?: unknown }).telegram;
    delete (t.notifications as { panel_notifications?: unknown }).panel_notifications;
  }
  for (const m of Object.values(t.modules ?? {})) delete (m as { version?: unknown }).version;
  return t;
}

/** Сохранённая топология: применённая ('applied') или черновик ('topology'); null, если её ещё нет. Единственное место чтения из drafts. */
export function storedTopology(db: Db, id: 'applied' | 'topology'): Topology | null {
  const row = db.prepare('SELECT body FROM drafts WHERE id = ?').get(id) as { body: string } | undefined;
  return row ? parseStoredTopology(row.body) : null;
}
/** Единственное место записи в drafts поверх прежнего. */
export function writeDraft(db: Db, id: string, body: unknown, author: string): void {
  db.prepare(
    'INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, author = excluded.author, updated_at = excluded.updated_at',
  ).run(id, JSON.stringify(body), author, new Date().toISOString());
}
/** Когда черновик записали; null, если его ещё нет. По нему вкладка узнаёт, что его сменили без неё. */
export const draftUpdatedAt = (db: Db): string | null => (db.prepare("SELECT updated_at FROM drafts WHERE id = 'topology'").get() as { updated_at: string } | undefined)?.updated_at ?? null;
export const appliedTopology = (db: Db) => storedTopology(db, 'applied');

/** Стек Komodo принятого compose-проекта. */
export const adoptedStackName = (server: string, project: string) => `${server}-adopted-${project}`;

/** Роль сервера принята (проектом или файлами): шаблоны Orbit к ней не применяются. */
export const isAdopted = (s: TopologyServer, role: string): boolean => !!s.adopted?.some((a) => Object.hasOwn(a.roles, role)) || !!s.adopted_static?.some((a) => a.role === role);

export function emptyTopology(adminAllowFrom: string[] = []): Topology {
  return { version: 1, servers: [], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: adminAllowFrom } };
}
