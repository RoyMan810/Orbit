import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.ts';
import { openDb, type Db } from './db/index.ts';
import { defaultKomodo, registerAuth, type KomodoDeps } from './auth/index.ts';
import { KomodoClient } from './komodo/client.ts';
import { registerServers, type ClientFactory } from './servers.ts';
import { listJournal, markInterruptedProcedures } from './journal.ts';

export async function buildApp(
  config: Config,
  db: Db = openDb(config.dataDir),
  komodo: KomodoDeps = defaultKomodo,
  makeClient: ClientFactory = (jwt) => new KomodoClient({ baseUrl: config.komodoUrl, auth: { type: 'jwt', jwt } }),
) {
  // nginx в host-сети: доверяем X-Forwarded-For только от 127.0.0.1.
  const app = Fastify({ trustProxy: '127.0.0.1' });

  markInterruptedProcedures(db);
  app.addHook('onClose', async () => db.close());

  // регистрируется до маршрутов: onRequest-хук защищает всё под /api/*
  await registerAuth(app, config.komodoUrl, komodo, config.orbitDomain);

  app.get('/api/health', async () => ({ status: 'ok' }));
  app.get('/api/journal', async () => listJournal(db));
  registerServers(app, config, db, makeClient);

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
