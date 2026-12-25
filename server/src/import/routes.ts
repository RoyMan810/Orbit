// API импорта конфигурации (CR-44, ADR 0009). Все маршруты под /api/*: нужна сессия администратора.
// Состояние (GET /api/import): {active: false} | {active: true, source: files|export|git, started_at, has_settings, choices}
// POST   /api/import           {topology, settings?} | {export: <JSON «Скачать экспорт»>} | {git: true}  начать -> состояние
//        409 import_active|busy; 422 bad_yaml|bad_topology (issues)|bad_settings|too_large; 502 git_failed
// POST   /api/import/candidate {cert_mode?: file|current, roles?: {"сервер/роль": {поле: значение}}, service_users?: {связь: имя}}
//        показать и «Продолжить импорт» -> {topology, errors, secrets, warnings, deferred, adopted, choose}; выбор запоминается.
//        В черновик кандидат кладёт консоль через PUT /api/draft, вписав значения secrets (как при откате).
// GET    /api/import/settings  -> {changes, versions, windows, windows_skipped, shown, hash}; 409 no_settings
// POST   /api/import/settings  {hash, confirm: true, confirm_unverified?} -> различия после применения; 409 plan_stale|unverified|busy
// POST   /api/import/done      «Импорт завершён»: отправка в Git возобновляется -> состояние
// DELETE /api/import           отменить; черновик и применённые настройки не трогает, репозиторий с чужой конфигурацией снова «занят»
// Без импорта все, кроме GET /api/import и POST /api/import, отвечают 409 no_import. Пока импорт идёт, отправка в Git на hold.
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { GitError } from '../export/git.ts';
import type { ExportService } from '../export/service.ts';
import { applyLock } from '../apply/apply.ts';
import { HookError, HookUnknownError } from '../hooks/runner.ts';
import { KomodoError } from '../komodo/client.ts';
import { isUpgrading } from '../updates/controller.ts';
import { anyUpdating } from '../updates/module-update.ts';
import { addRevision } from '../journal.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { runOptionsHook } from '../plan/routes.ts';
import type { ClientFactory } from '../servers.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { controllerOptions, controllerTopology, ensureControllerDraft } from '../topology/controller.ts';
import { appliedTopology, emptyTopology, storedTopology, type Topology } from '../topology/types.ts';
import { buildImportCandidate, controllerRename, type Choices, type Options } from './candidate.ts';
import { applySettings, settingsDiff } from './settings.ts';
import { ImportError, MAX_FILE_BYTES, parseSettingsFile, parseTopologyFile } from './source.ts';
import type { ExportSettings } from '../export/build.ts';

const KEY = 'import.state';

interface State {
  source: 'files' | 'export' | 'git';
  started_at: string;
  /** Разобранные файлы без значений секретов: повторный проход Git не читает. */
  topology: Topology;
  settings: ExportSettings | null;
  choices: Choices;
}

interface Start { topology?: string; settings?: string; export?: { format?: unknown; version?: unknown; files?: Record<string, unknown> }; git?: boolean }

export interface ImportDeps { config: Config; db: Db; registry: ModuleRegistry; makeClient: ClientFactory; exporter: ExportService }

const map = (value: object) => ({ type: 'object', maxProperties: 500, additionalProperties: value });
const scalar = { type: ['string', 'number', 'boolean'], maxLength: 200 };

export function registerImport(app: FastifyInstance, d: ImportDeps) {
  const { config, db, registry, exporter: x } = d;
  const read = (): State | null => JSON.parse(getSetting(db, KEY) || 'null') as State | null;
  const write = (s: State | null) => setSetting(db, KEY, s ? JSON.stringify(s) : '');
  const view = () => {
    const s = read();
    return s ? { active: true, source: s.source, started_at: s.started_at, has_settings: !!s.settings, choices: s.choices } : { active: false };
  };
  const draft = (): Topology => {
    const saved = getSetting(db, 'admin.allow');
    const allow = saved ? (JSON.parse(saved) as string[]) : config.adminAllow;
    // на чистом контроллере черновика ещё нет, а кандидату нужен сервер контроллера
    ensureControllerDraft(db, controllerOptions(config, allow));
    return storedTopology(db, 'topology') ?? emptyTopology(allow);
  };

  /** Ответ на ожидаемые ошибки; маршруты идут по одному под замком экспорта. */
  const run = async (reply: FastifyReply, fn: () => Promise<unknown> | unknown) => {
    try {
      return await x.lock(fn);
    } catch (e) {
      if (e instanceof ImportError) return reply.code(e.status).send({ error: e.code, message: e.message, ...(e.issues ? { issues: e.issues } : {}) });
      if (e instanceof GitError) return reply.code(502).send({ error: 'git_failed', message: e.message });
      throw e;
    }
  };
  const active = (): State => {
    const s = read();
    if (!s) throw new ImportError('no_import', 'Импорт не начат.', 409);
    return s;
  };

  app.get('/api/import', async () => view());

  async function sources(b: Start): Promise<{ source: State['source']; topology: string; settings: string | null }> {
    if ([b.topology, b.export, b.git || undefined].filter((v) => v !== undefined).length !== 1) throw new ImportError('bad_source', 'Укажите один источник: файлы, файл экспорта или Git.', 400);
    if (b.git) {
      const [topology, settings] = await x.readBranch(['topology.yaml', 'settings.yaml'], MAX_FILE_BYTES);
      if (topology === null) throw new ImportError('no_topology', 'В ветке репозитория нет topology.yaml.');
      return { source: 'git', topology, settings };
    }
    if (b.export) {
      const { format, version, files } = b.export;
      const topology = files?.['topology.yaml'];
      const settings = files?.['settings.yaml'] ?? null;
      if (format !== 'orbit-export' || version !== 1 || typeof topology !== 'string' || (settings !== null && typeof settings !== 'string')) throw new ImportError('bad_export', 'Это не файл экспорта Orbit версии 1.');
      return { source: 'export', topology, settings };
    }
    return { source: 'files', topology: b.topology!, settings: b.settings ?? null };
  }

  app.post<{ Body: Start }>(
    '/api/import',
    { bodyLimit: 8 * MAX_FILE_BYTES, schema: { body: { type: 'object', additionalProperties: false, properties: { topology: { type: 'string' }, settings: { type: 'string' }, export: { type: 'object' }, git: { type: 'boolean' } } } } },
    async (request, reply) => run(reply, async () => {
      if (read()) throw new ImportError('import_active', 'Импорт уже идёт: продолжите или отмените его.', 409);
      const files = await sources(request.body);
      const state: State = {
        source: files.source,
        started_at: new Date().toISOString(),
        topology: parseTopologyFile(files.topology, registry),
        settings: files.settings === null ? null : parseSettingsFile(files.settings),
        choices: {},
      };
      // идёт применение или перевыпуск секрета; проверка без await до записи состояния: после неё перевыпуск откажет сам
      if (applyLock.running) throw new ImportError('busy', 'Идёт применение или перевыпуск секрета: импорт можно начать после него.', 409);
      write(state);
      // из репозитория импортировали: это тот же выбор «Импортировать», что при занятом репозитории
      x.patch(state.source === 'git' ? { hold: true, occupied: null, allow: x.pairOf(x.readConfig()) } : { hold: true });
      addRevision(db, request.session!.username, 'Импорт конфигурации начат', { source: state.source });
      return view();
    }),
  );

  app.post<{ Body: Choices | null }>(
    '/api/import/candidate',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { cert_mode: { enum: ['file', 'current'] }, roles: map(map(scalar)), service_users: map({ type: 'string', maxLength: 64 }) } } } },
    async (request, reply) => run(reply, async () => {
      const state = active();
      const jwt = request.session!.jwt;
      const current = draft();
      const applied = appliedTopology(db);
      const choices: Choices = {
        ...state.choices,
        ...request.body,
        roles: { ...state.choices.roles, ...request.body?.roles },
        service_users: { ...state.choices.service_users, ...request.body?.service_users },
      };
      let variables: string[];
      try {
        variables = (await d.makeClient(jwt).listVariables()).map((v) => v.name);
      } catch (e) {
        app.log.warn({ status: e instanceof KomodoError ? e.status : undefined }, 'список Variables не получен');
        throw new ImportError('komodo_unavailable', 'Komodo не ответил, кандидат не построен', 502);
      }
      const options: Options = async (moduleId, role, server) => {
        const manifest = registry.get(moduleId)!;
        try {
          const out = await runOptionsHook({ db, registry, makeClient: d.makeClient, opts: { secretsDir: config.secretsDir } }, applied, manifest, manifest.hooks!.options!, role, server, jwt);
          return { options: out.options ?? {}, problem: out.status === 'ok' ? null : (out.message ?? 'хук options отказал') };
        } catch (e) {
          // тело ответа Komodo не пересказываем
          const problem = e instanceof HookError || e instanceof HookUnknownError ? e.message : e instanceof KomodoError ? `Komodo ответил HTTP ${e.status}` : 'хук options не выполнен';
          return { options: {}, problem };
        }
      };
      write({ ...state, choices });
      x.patch({ hold: true });
      return buildImportCandidate({ file: state.topology, draft: current, applied, registry, variables, choices, options });
    }),
  );

  const settingsInput = () => {
    const { settings, topology } = active();
    if (!settings) throw new ImportError('no_settings', 'В импорте нет settings.yaml.', 409);
    const current = draft();
    const controller = controllerOptions(config, current.firewall.admin_allow_from);
    return { db, registry, file: settings, current: x.settings(), modules: { ...topology.modules, ...current.modules }, rename: controllerRename(topology, current), topologies: { file: topology, draft: current }, controller: controller && controllerTopology(controller) };
  };

  app.get('/api/import/settings', async (_request, reply) => run(reply, () => settingsDiff(settingsInput())));

  app.post<{ Body: { hash: string; confirm: boolean; confirm_unverified?: boolean } }>(
    '/api/import/settings',
    { schema: { body: { type: 'object', additionalProperties: false, required: ['hash', 'confirm'], properties: { hash: { type: 'string' }, confirm: { const: true }, confirm_unverified: { type: 'boolean' } } } } },
    async (request, reply) => run(reply, () => {
      if (applyLock.running || anyUpdating() || isUpgrading(db)) throw new ImportError('busy', 'Идёт применение или обновление: настройки импорта применяются после него.', 409);
      const input = settingsInput();
      const diff = settingsDiff(input);
      if (diff.hash !== request.body.hash) throw new ImportError('plan_stale', 'Настройки изменились, посмотрите различия заново.', 409);
      const unverified = diff.versions.filter((v) => v.apply && !v.verified);
      if (unverified.length && !request.body.confirm_unverified) {
        throw new ImportError('unverified', `Непроверенные версии (${unverified.map((v) => `${v.image}:${v.to.tag}`).join(', ')}): нужен confirm_unverified.`, 409);
      }
      applySettings(input, diff, request.session!.username);
      return settingsDiff(settingsInput());
    }),
  );

  app.post('/api/import/done', async (request, reply) => run(reply, () => {
    active();
    write(null);
    x.patch({ hold: false });
    x.retryNow();
    addRevision(db, request.session!.username, 'Импорт конфигурации завершён');
    return view();
  }));

  app.delete('/api/import', async (request, reply) => run(reply, () => {
    active();
    write(null);
    // разрешение писать поверх конфигурации в репозитории снимается: отменённый импорт не должен её затереть
    x.patch({ hold: false, allow: null, occupied: null });
    x.retryNow();
    addRevision(db, request.session!.username, 'Импорт конфигурации отменён');
    return view();
  }));
}
