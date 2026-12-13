import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.ts';
import { openDb, type Db } from './db/index.ts';
import { listJournal, markInterruptedProcedures } from './journal.ts';

export async function buildApp(config: Config, db: Db = openDb(config.dataDir)) {
  // nginx в host-сети: доверяем X-Forwarded-For только от 127.0.0.1.
  const app = Fastify({ trustProxy: '127.0.0.1' });

  markInterruptedProcedures(db);
  app.addHook('onClose', async () => db.close());

  app.get('/api/health', async () => ({ status: 'ok' }));
  // shortcut: маршрут без авторизации, в T4 становится защищённым.
  app.get('/api/journal', async () => listJournal(db));

  await app.register(fastifyStatic, { root: config.consoleDir });
  // SPA-fallback: любой не-/api путь без файла отдаёт index.html.
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/') || request.method !== 'GET') {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.sendFile('index.html');
  });

  return app;
}
