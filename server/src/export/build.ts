// Файлы экспорта (CR-43, ADR 0009): topology.yaml и settings.yaml, version: 1. Чистые функции: те же форматы читает импорт.
// Секреты не выгружаются: writeOnly-поле остаётся маркером {$secret: set, rev}, deadman_url отметкой {$secret: set}.
import { stringify } from 'yaml';
import type { ModuleRegistry } from '../modules/registry.ts';
import { isMarker, secretFields, setAt } from '../topology/secrets.ts';
import type { Topology } from '../topology/types.ts';
import type { RevisionVersions } from '../updates/pins.ts';

export const DEADMAN_SET = { $secret: 'set' } as const;

export interface ExportSettings {
  versions: RevisionVersions;
  telegram: { chat_id: string | null; topic_id: number | null; topics: Record<string, number | null> };
  notifications: { backup_success: boolean };
  /** Только окна администратора. */
  windows: { title: string; starts_at: string; duration_minutes: number; repeat: string; scope: string[] }[];
  /** Справочно: импорт их не применяет. */
  admin_allow: string[];
  age_public: string | null;
}

const FIRST = ['version', 'id'];
const rank = (k: string) => (FIRST.indexOf(k) + 1 || FIRST.length + 1);
/** Постоянный порядок ключей на любой глубине; заодно копия, поэтому в YAML нет якорей. */
function canon(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(canon);
  if (!x || typeof x !== 'object') return x;
  return Object.fromEntries(Object.entries(x)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1))
    .map(([k, v]) => [k, canon(v)]));
}
const toYaml = (x: unknown) => stringify(canon(x), { lineWidth: 0 });

/** Разделы топологии, которые выгружаются: новое поле модели само в Git не попадёт. */
const SECTIONS = ['version', 'servers', 'modules', 'domains', 'links', 'firewall', 'backups', 'maintenance', 'monitoring'] as const;

export function topologyYaml(t: Topology, registry: ModuleRegistry): string {
  const out: Record<string, unknown> = Object.fromEntries(SECTIONS.map((k) => [k, structuredClone(t[k])]));
  for (const [id, m] of Object.entries((out.modules ?? {}) as Topology['modules'])) {
    const schema = registry.configSchema(id);
    // без схемы не узнать, какие поля секретные
    if (!schema) delete m.config;
    if (!schema || !m.config) continue;
    for (const f of secretFields(schema, m.config)) {
      if (f.value !== undefined) setAt(m.config, f.path, isMarker(f.value) ? { $secret: 'set', rev: f.value.rev } : undefined);
    }
  }
  if (t.notifications) {
    out.notifications = { panel_notifications: t.notifications.panel_notifications, deadman_url: t.notifications.deadman_url ? DEADMAN_SET : null };
  }
  return toYaml(out);
}

export const settingsYaml = (s: ExportSettings): string => toYaml({ version: 1, ...s });
