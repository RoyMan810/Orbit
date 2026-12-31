import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { ajvText } from './ajv.ts';
import type { Config } from './config.ts';
import { openDb, type Db } from './db/index.ts';
import { defaultKomodo, registerAuth, type KomodoDeps } from './auth/index.ts';
import { KomodoClient } from './komodo/client.ts';
import { registerLoad } from './monitoring/load.ts';
import { registerServers, type ClientFactory } from './servers.ts';
import { defaultWizardDeps, registerSetup, type WizardDeps } from './setup/index.ts';
import { loadModules, moduleNames } from './modules/registry.ts';
import { installedDomains } from './topology/controller.ts';
import { registerTopology } from './topology/routes.ts';
import { resolveAll, type Resolve } from './topology/domain.ts';
import { registerPlan } from './plan/routes.ts';
import { registerFirewall } from './firewall/routes.ts';
import { registerAdoption } from './adoption/routes.ts';
import { registerAdoptedEnv } from './adoption/env.ts';
import { maskHookUrl, registerIncidents } from './incidents/routes.ts';
import { isPathTraversal } from './incidents/path-guard.ts';
import { startIngressReload } from './scheduler/ingress-reload.ts';
import { startMonitoring } from './monitoring/scheduler.ts';
import { startNotifier } from './notifier/queue.ts';
import { startDeadman } from './notifier/deadman.ts';
import { registerNotifierRoutes } from './notifier/routes.ts';
import { registerBackupSettings } from './setup/backup-settings.ts';
import { registerBackups } from './backup/routes.ts';
import { startBackupScheduler } from './backup/scheduler.ts';
import { registerUpdates } from './updates/routes.ts';
import { registerControllerUpdates, startUpgradeWatcher } from './updates/controller.ts';
import { maskBackupUrl } from './backup/tokens.ts';
import { registerTransfer, startTransferCleanup } from './backup/transfer.ts';
import { registerVerify, startVerifyScheduler } from './backup/verify.ts';
import { registerRestore, startRestore } from './backup/restore.ts';
import { startUpdateChecker } from './updates/scheduler.ts';
import { registerDrift, startDriftChecker } from './adoption/drift-check.ts';
import type { StackApi } from './komodo/client.ts';
import { reconcileInterrupted } from './backup/run.ts';
import { reconcileKey } from './backup/key.ts';
import { startRestoreWatcher, unitActive } from './setup/controller-restore.ts';
import { serviceClient } from './backup/run.ts';
import { createExport } from './export/service.ts';
import { registerExport } from './export/routes.ts';
import { registerSecrets } from './secrets/routes.ts';
import { registerLogin } from './secrets/login.ts';
import { registerImport } from './import/routes.ts';
import { applyLock } from './apply/apply.ts';
import { listJournal, markInterruptedProcedures } from './journal.ts';

// версия релиза живёт только в корневом package.json (в образе он лежит в /app)
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };

const SECURITY_HEADERS = {
  // без 'unsafe-eval': формы Console проверяются интерпретатором схем (console/src/validator.ts), а не AJV
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

export async function buildApp(
  config: Config,
  db: Db = openDb(config.dataDir),
  komodo: KomodoDeps = defaultKomodo,
  makeClient: ClientFactory = (jwt) => new KomodoClient({ baseUrl: config.komodoUrl, auth: { type: 'jwt', jwt } }),
  wizard: WizardDeps = defaultWizardDeps,
  resolveDomain: Resolve = resolveAll,
) {
  // nginx в host-сети: доверяем X-Forwarded-For только от 127.0.0.1.
  const app = Fastify({
    schemaErrorFormatter: ([e]) => new Error(`Неверный запрос${e.instancePath ? `, поле ${e.instancePath.slice(1)}` : ''}: ${ajvText(e)}`),
    trustProxy: '127.0.0.1',
    // тела запросов и cookie не логируются: в них пароли, токены и сессии
    logger: { level: config.logLevel, serializers: { req: (r: { method: string; url: string; hostname?: string; ip?: string }) => ({ method: r.method, url: maskBackupUrl(maskHookUrl(r.url)), host: r.hostname, remoteAddress: r.ip }) },
     redact: ['req.body', 'req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'] },
  });

  // битый модуль роняет запуск с понятной ошибкой
  const registry = loadModules(config.modulesDir);

  markInterruptedProcedures(db);
  // итог восстановления контроллера из бэкапа: журнал, удаление распакованного архива (после перезапуска Orbit уже с восстановленной БД)
  const controllerServer = config.controller?.serverName;
  const restoreWatcher = startRestoreWatcher(db, config, app.log, controllerServer
    ? async () => { try { return await unitActive(await serviceClient({ config }), controllerServer); } catch { return null; } }
    : undefined);
  app.addHook('onClose', async () => restoreWatcher.stop());
  // итог обновления контроллера (скрипт на хосте пережил перезапуск Orbit): журнал, Telegram, закрытие окна
  const upgradeWatcher = startUpgradeWatcher(db, config, app.log, async () => (await (await serviceClient({ config })).getVersion()).version);
  app.addHook('onClose', async () => upgradeWatcher.stop());
  // подтверждение ключа бэкапов прервано после переименования файла: дофиксировать настройки (неподтверждённый кандидат остаётся)
  await reconcileKey(db, config.secretsDir);
  // сверка каталогов копий серверов, где бэкап прервал рестарт (фоном: Komodo может быть ещё недоступен)
  void reconcileInterrupted({ db, config, registry, log: app.log }).catch((e: unknown) => app.log.warn({ err: String(e) }, 'сверка прерванных бэкапов'));
  const reload = startIngressReload({ db, config, registry, log: app.log });
  app.addHook('onClose', async () => reload.stop());
  const monitoring = startMonitoring({ db, config, registry, log: app.log });
  app.addHook('onClose', async () => monitoring.stop());
  const backups = startBackupScheduler({ db, config, registry, log: app.log });
  app.addHook('onClose', async () => backups.stop());
  const ops = { db, config, registry, log: app.log };
  const transferCleanup = startTransferCleanup(ops);
  const verifier = startVerifyScheduler(ops);
  app.addHook('onClose', async () => { transferCleanup.stop(); verifier.stop(); });
  const updates = startUpdateChecker({ db, config, registry, log: app.log, komodoVersion: async () => (await (await serviceClient({ config })).getVersion()).version });
  app.addHook('onClose', async () => updates.stop());
  const drift = startDriftChecker({ db, registry, log: app.log, client: async () => (await serviceClient({ config })) as unknown as StackApi });
  app.addHook('onClose', async () => drift.stop());
  const notifier = startNotifier({ db, config, log: app.log, fetch: wizard.fetch, names: moduleNames(registry) });
  const deadman = startDeadman({ db, log: app.log });
  app.addHook('onClose', async () => { notifier.stop(); deadman.stop(); });
  const exporter = createExport({ db, config, registry, log: app.log });
  app.addHook('onClose', async () => exporter.stop());
  app.addHook('onClose', async () => db.close());

  // на все ответы, включая статику, SPA и отказы
  app.addHook('onSend', async (_request, reply) => {
    reply.headers(SECURITY_HEADERS);
  });

  // защита в глубину: сырой путь с .., %2e, %2f, %5c отклоняется до любой маршрутизации и проверок
  app.addHook('onRequest', async (request, reply) => {
    if (isPathTraversal(request.raw.url ?? '')) return reply.code(400).send({ error: 'bad_path' });
  });

  // регистрируется до маршрутов: onRequest-хук защищает всё под /api/*
  const auth = await registerAuth(app, config.komodoUrl, komodo, config.orbitDomain, db);

  await registerSetup(app, config, db, wizard, registry);

  app.get('/api/health', async () => ({ status: 'ok', version }));
  app.get('/api/journal', async () => ({ ...listJournal(db), applying: applyLock.running }));
  app.get<{ Params: { id: string } }>('/api/procedures/:id', async (request, reply) => {
    const row = db.prepare('SELECT * FROM procedures WHERE id = ?').get(Number(request.params.id));
    return row ?? reply.code(404).send({ error: 'not_found', message: 'Процедура не найдена.' });
  });
  registerNotifierRoutes(app, config, db, { fetch: wizard.fetch, client: wizard.client });
  registerBackupSettings(app, config, db);
  registerExport(app, db, exporter);
  registerSecrets(app, { db, config, registry, log: app.log });
  registerLogin(app, db, registry, makeClient);
  registerImport(app, { config, db, registry, makeClient, exporter });
  registerServers(app, config, db, registry, makeClient, auth);
  registerTopology(app, config, db, registry, makeClient, resolveDomain);
  registerPlan(app, db, registry, makeClient, { secretsDir: config.secretsDir, installed: installedDomains(config), controllerServer });
  registerAdoption(app, db, registry, makeClient, { secretsDir: config.secretsDir });
  registerDrift(app, db, registry, makeClient);
  registerFirewall(app, db, registry, makeClient, { secretsDir: config.secretsDir });
  registerIncidents(app, db, registry);
  registerLoad(app, makeClient);
  registerBackups(app, { db, config, registry, log: app.log });
  registerTransfer(app, ops);
  registerVerify(app, ops);
  registerRestore(app, ops);
  // откат обновления: восстановление копии pre_update на том же сервере только для ролей модуля, приложение не стартует до выкатки прежнего образа
  // (confirm_dangerous уже получен маршрутом rollback); сбой pre_restore не блокирует откат
  registerAdoptedEnv(app, { db, config, registry, log: app.log, clientFor: makeClient });
  registerUpdates(app, {
    db, config, registry, log: app.log, clientFor: makeClient,
    restore: async (a) => {
      const { id, done } = await startRestore(ops, { kind: 'backup', id: a.backupId }, { preRestore: 'try', roles: a.roles, noStart: true, finish: a.finish }, a.author);
      return { procedure_id: id, done };
    },
  });

  registerControllerUpdates(app, { db, config, registry, log: app.log, clientFor: makeClient });

  await app.register(fastifyStatic, { root: config.consoleDir });
  // SPA-fallback: любой не-/api путь без файла отдаёт index.html.
  app.setNotFoundHandler((request, reply) => {
    const isRead = request.method === 'GET' || request.method === 'HEAD';
    // пути с расширением файла (/assets/x.js) и /api — честный 404, а не index.html
    if (!isRead || /^\/api(\/|\?|$)/.test(request.url) || /\.[a-z0-9]+$/i.test(request.url.split('?')[0])) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.sendFile('index.html');
  });

  return app;
}
