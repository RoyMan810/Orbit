import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellQuote } from '../util.ts';
import Handlebars from 'handlebars';
import { parse } from 'yaml';
import type { ModuleRegistry } from '../modules/registry.ts';
import { isAdopted, type Topology } from '../topology/types.ts';
import { buildContext, effectiveRoles, placedRoles, variableName } from './context.ts';

export interface RenderedFile {
  path: string;
  contents: string;
}

/** Стек Komodo: имя `<serverId>-<role>`, файлы на хосте в run_directory (ADR 0003). */
export interface RenderedStack {
  name: string;
  server: string;
  role: string;
  module: string;
  run_directory: string;
  project_name: string;
  /** Путь compose-файла относительно run_directory. */
  compose_path: string;
  files: RenderedFile[];
  /** Строки `ИМЯ=значение` (секреты как `[[VARIABLE]]`: Komodo подставит их и запишет .env). Из stack.env_template или по stack.secrets. */
  environment: string;
  /** Имена секретных Variables Komodo. */
  secrets: string[];
  /** Команда shell перед compose up (config.pre_deploy.command); пусто, если не нужна. */
  pre_deploy: string;
  /** Команда shell после compose up (config.post_deploy.command); пусто, если не нужна. */
  post_deploy: string;
}

/** Закреплённая версия образа (таблица image_pins): подменяет строку образа из images.lock в отрисованном compose. */
export interface ImagePin {
  module: string;
  image: string;
  tag: string;
  digest: string;
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);

/** Строки `image: repo:tag@sha256:...` с тем же repo заменяются закреплением. */
export function applyPins(contents: string, pins: ImagePin[]): string {
  return pins.reduce((acc, p) => acc.replace(new RegExp(`(\\bimage:\\s*)${escRe(p.image)}:[^\\s@]+@sha256:[0-9a-f]{64}`, 'g'), `$1${p.image}:${p.tag}@${p.digest}`), contents);
}

export interface DesiredState {
  servers: Record<string, { stacks: RenderedStack[] }>;
}

export class RenderError extends Error {
  moduleId: string;
  role: string;
  template: string;
  constructor(moduleId: string, role: string, template: string, cause: string) {
    super(`Ошибка рендера ${moduleId}/${role}, шаблон ${template}: ${cause}`);
    this.name = 'RenderError';
    this.moduleId = moduleId;
    this.role = role;
    this.template = template;
  }
}

// изолированный экземпляр: только встроенные хелперы
const hbs = Handlebars.create();
// кавычки для shell: значение остаётся одним словом, что бы в нём ни было
// base64 для многострочных значений в pre_deploy: команда сворачивается в одну строку
hbs.registerHelper('b64', (v: unknown) => Buffer.from(String(v), 'utf8').toString('base64'));
hbs.registerHelper('sh', (v: unknown) => shellQuote(String(v)));
// образ, публикуемый Orbit (проба, бэкап): строка образ:тег@digest из orbit_images в images.lock модуля.
// Отдельно от images: версию задаёт релиз Orbit, в обновления, ревизии и экспорт он не входит.
hbs.registerHelper('orbit_image', (name: unknown, opts: { data: { root: { module: { dir: string } } } }) => {
  const lock = parse(readFileSync(join(opts.data.root.module.dir, 'images.lock'), 'utf8')) as { orbit_images?: Record<string, string> };
  const ref = lock.orbit_images?.[String(name)];
  if (!ref) throw new Error(`в images.lock нет orbit_images.${String(name)}`);
  return ref;
});
hbs.registerHelper('eq', (a: unknown, b: unknown) => a === b);

/** null: у роли нет стека (встроенные роли и роли без stack). */
export function renderRole(topology: Topology, registry: ModuleRegistry, serverId: string, roleName: string, pins: ImagePin[] = []): RenderedStack | null {
  const p = placedRoles(topology, registry).find((x) => x.server.id === serverId && x.name === roleName);
  const spec = p?.role.stack;
  if (!p?.moduleId || !spec) return null;
  const ctx = buildContext(topology, registry, serverId, roleName);
  const modulePins = pins.filter((x) => x.module === p.moduleId);
  const dir = registry.dirOf(p.moduleId);
  const files = spec.files.map((f) => {
    try {
      const src = readFileSync(join(dir, f.template), 'utf8');
      const contents = hbs.compile(src, { strict: true, noEscape: true })(ctx);
      return { path: f.path, contents: modulePins.length ? applyPins(contents, modulePins) : contents };
    } catch (e) {
      throw new RenderError(p.moduleId!, roleName, f.template, (e as Error).message);
    }
  });
  const secrets = spec.secrets ?? [];
  const oneLine = (tpl: string | undefined, name: string) => {
    if (!tpl) return '';
    try {
      // одна строка: пробелы и переводы строк шаблона сворачиваются
      return hbs.compile(tpl, { strict: true, noEscape: true })(ctx).replace(/\s*\n\s*/g, ' ').trim();
    } catch (e) {
      throw new RenderError(p.moduleId!, roleName, name, (e as Error).message);
    }
  };
  const pre_deploy = oneLine(spec.pre_deploy, 'stack.pre_deploy');
  const post_deploy = oneLine(spec.post_deploy, 'stack.post_deploy');
  let environment = secrets.map((s) => `${s}=[[${variableName(p.moduleId!, s)}]]`).join('\n');
  if (spec.env_template) {
    try {
      environment = hbs.compile(readFileSync(join(dir, spec.env_template), 'utf8'), { strict: true, noEscape: true })(ctx).trim();
    } catch (e) {
      throw new RenderError(p.moduleId, roleName, spec.env_template, (e as Error).message);
    }
  }
  // ссылки [[ИМЯ]] только на секреты этого стека: чужая Variable (например ORBIT_*) недоступна модулю
  const declared = new Set(secrets.map((s) => variableName(p.moduleId!, s)));
  for (const [where, text] of [...files.map((f) => [f.path, f.contents] as const), ['environment', environment] as const]) {
    for (const m of text.matchAll(/\[\[([A-Za-z0-9_]+)\]\]/g)) {
      if (!declared.has(m[1])) throw new RenderError(p.moduleId, roleName, where, `[[${m[1]}]] не объявлен в stack.secrets стека (доступны только свои секреты роли)`);
    }
  }
  return {
    name: `${serverId}-${roleName}`,
    server: serverId,
    role: roleName,
    module: p.moduleId,
    run_directory: spec.run_directory,
    project_name: spec.project_name,
    compose_path: (spec.files.find((f) => f.compose) ?? spec.files[0]).path,
    files,
    environment,
    secrets: secrets.map((s) => variableName(p.moduleId!, s)),
    pre_deploy,
    post_deploy,
  };
}

/** Стеки по шаблонам Orbit. Принятых ролей здесь нет: иначе план, обновления или удаление стеков тронули бы чужую установку. */
export function renderTopology(topology: Topology, registry: ModuleRegistry, pins: ImagePin[] = []): DesiredState {
  const servers: DesiredState['servers'] = {};
  for (const s of topology.servers) {
    const stacks: RenderedStack[] = [];
    for (const r of effectiveRoles(topology, registry, s).filter((x) => !isAdopted(s, x))) {
      const st = renderRole(topology, registry, s.id, r, pins);
      if (st) stacks.push(st);
    }
    servers[s.id] = { stacks };
  }
  return { servers };
}

/** Шаблон Handlebars вне стеков (скрипты модулей, например firewall-ufw): те же хелперы, строгий режим. */
export function renderTemplate(file: string, ctx: unknown): string {
  return hbs.compile(readFileSync(file, 'utf8'), { strict: true, noEscape: true })(ctx);
}
