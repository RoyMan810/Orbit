// Разбор файлов импорта (CR-44, ADR 0009). Всё входящее недоверенное: YAML без тегов и alias, схема, R1-R8.
// Секреты из файлов не сохраняются: в writeOnly-полях остаётся только метка «был задан».
import { isAlias, isNode, parseDocument, visit } from 'yaml';
import { createAjv } from '../ajv.ts';
import type { ExportSettings } from '../export/build.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { TOPIC_KEYS } from '../notifier/topics.ts';
import { getAt, secretFields, setAt } from '../topology/secrets.ts';
import type { Issue, Topology } from '../topology/types.ts';
import { validateTopology } from '../topology/validate.ts';
import { readLock } from '../updates/pins.ts';

export const MAX_FILE_BYTES = 512 * 1024;

export class ImportError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues?: Issue[];
  constructor(code: string, message: string, status = 422, issues?: Issue[]) {
    super(message);
    this.code = code;
    this.status = status;
    this.issues = issues;
  }
}

/** Тексты ошибок разборщика не пересказываются: в них строки файла. */
export function parseYaml(text: string, name: string): unknown {
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new ImportError('too_large', `Файл ${name} больше ${MAX_FILE_BYTES / 1024} КБ.`);
  const bad = (why: string) => new ImportError('bad_yaml', `Файл ${name}: ${why}.`);
  try {
    const doc = parseDocument(text, { schema: 'core', resolveKnownTags: false, prettyErrors: false });
    const problem = doc.errors[0] ?? doc.warnings[0];
    if (problem) throw bad(`это не YAML (${problem.code}, позиция ${problem.pos[0]})`);
    visit(doc, (_key, node) => {
      if (isAlias(node)) throw bad('ссылки (alias) не допускаются');
      if (isNode(node) && node.tag) throw bad('теги YAML не допускаются');
    });
    return doc.toJS({ maxAliasCount: 0 });
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw bad('не разобран (слишком вложен или ссылки без значения)');
  }
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Значения writeOnly-полей выбрасываются: маркер приводится к {$secret, rev: 0}, открытый текст тоже. */
function stripSecrets(t: Topology, registry: ModuleRegistry): void {
  for (const [id, m] of Object.entries(isObj(t.modules) ? t.modules : {})) {
    if (!isObj(m) || !isObj(m.config)) continue;
    const schema = registry.configSchema(id);
    // без схемы не узнать, что секретно; так же поступает экспорт
    if (!schema) { delete m.config; continue; }
    const config = m.config as Record<string, unknown>;
    for (const f of secretFields(schema, config)) {
      const v = getAt(config, f.path);
      if (v !== undefined) setAt(config, f.path, v === '' || v === null ? undefined : { $secret: 'set', rev: 0 });
    }
  }
}

export function parseTopologyFile(text: string, registry: ModuleRegistry): Topology {
  const t = parseYaml(text, 'topology.yaml') as Topology;
  if (!isObj(t)) throw new ImportError('bad_topology', 'Файл topology.yaml не похож на топологию Orbit.');
  // deadman_url секрет: из файла не берётся ни в каком виде
  if (isObj(t.notifications)) delete t.notifications.deadman_url;
  stripSecrets(t, registry);
  const errors = validateTopology(t, registry).filter((i) => i.severity === 'error');
  if (errors.length) throw new ImportError('bad_topology', `Топология из файла не прошла проверку: ${errors[0].message}`, 422, errors);
  return t;
}

const str = { type: 'string', maxLength: 500 } as const;
const version = { type: 'object', additionalProperties: false, required: ['tag', 'digest'], properties: { tag: { type: 'string', pattern: '^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$' }, digest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' } } };
const topicId = { type: ['integer', 'null'], minimum: 1 };
const settingsShape = createAjv().compile({
  type: 'object', additionalProperties: false, required: ['version', 'versions', 'telegram', 'notifications', 'windows', 'admin_allow'],
  properties: {
    version: { const: 1 },
    versions: { type: 'object', additionalProperties: false, required: ['modules'], properties: {
      modules: { type: 'object', additionalProperties: { type: 'object', additionalProperties: version } },
      // принятые установки не импортируются
      adopted: { type: 'object' },
    } },
    // chat_id: тот же формат, что принимают «Настройки»
    telegram: { type: 'object', additionalProperties: false, properties: {
      chat_id: { type: ['string', 'null'], pattern: '^(-?[0-9]{1,20}|@[A-Za-z0-9_]{3,64})$' }, topic_id: topicId,
      topics: { type: 'object', additionalProperties: false, properties: Object.fromEntries(TOPIC_KEYS.map((k) => [k, topicId])) },
    } },
    notifications: { type: 'object', additionalProperties: false, properties: { backup_success: { type: 'boolean' } } },
    windows: { type: 'array', maxItems: 200, items: { type: 'object', additionalProperties: false, required: ['title', 'starts_at', 'duration_minutes', 'repeat', 'scope'], properties: {
      title: str, starts_at: { type: 'string', pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?Z$' }, duration_minutes: { type: 'integer', minimum: 1, maximum: 10080 },
      repeat: { enum: ['none', 'daily', 'weekly'] }, scope: { type: 'array', maxItems: 200, items: str },
    } } },
    admin_allow: { type: 'array', maxItems: 200, items: str },
    age_public: { type: ['string', 'null'], maxLength: 200 },
  },
});

export function parseSettingsFile(text: string, registry: ModuleRegistry): ExportSettings {
  const s = parseYaml(text, 'settings.yaml') as ExportSettings;
  if (!settingsShape(s)) {
    const e = settingsShape.errors![0];
    throw new ImportError('bad_settings', `Файл settings.yaml не прошёл проверку: поле ${e.instancePath || '(корень)'}.`);
  }
  for (const [module, images] of Object.entries(s.versions.modules)) {
    if (!registry.get(module)) throw new ImportError('bad_settings', `settings.yaml: модуля "${module}" нет среди установленных.`);
    const lock = readLock(registry, module);
    for (const image of Object.keys(images as object)) {
      if (!lock.some((i) => i.image === image)) throw new ImportError('bad_settings', `settings.yaml: образа "${image}" нет в images.lock модуля ${module}.`);
    }
  }
  return s;
}
