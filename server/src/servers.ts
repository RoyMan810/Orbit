import type { FastifyInstance } from 'fastify';
import type { AuthHandle } from './auth/index.ts';
import type { Config } from './config.ts';
import type { Db } from './db/index.ts';
import { addRevision, finishProcedure, startProcedure } from './journal.ts';
import { KomodoClient, KomodoError, needsRelogin, RELOGIN, type StackApi } from './komodo/client.ts';
import { msg } from './util.ts';

/** Часть клиента Komodo, нужная экрану серверов; подменяется в тестах. */
export type ServersApi = Pick<
  KomodoClient,
  'getVersion' | 'listServers' | 'deleteServer' | 'createOnboardingKey' | 'listOnboardingKeys' | 'deleteOnboardingKey'
>;
export type ClientFactory = (jwt: string) => ServersApi & StackApi;

export const KEY_PREFIX = 'orbit-';
const KEY_TTL_MS = 30 * 60_000;
const CLEANUP_INTERVAL_MS = 60_000;

/** Честный статус: всё, кроме явных Ok/NotOk/Disabled, это «неизвестно». */
export function mapState(state: string | undefined): 'online' | 'offline' | 'disabled' | 'unknown' {
  return state === 'Ok' ? 'online' : state === 'NotOk' ? 'offline' : state === 'Disabled' ? 'disabled' : 'unknown';
}

export function buildSetupCommand(p: { version: string; coreAddress: string; name: string; privateKey: string }): string {
  const raw = `https://raw.githubusercontent.com/moghtech/komodo/v${p.version}`;
  // путь config/periphery.config.toml и флаги setup-periphery.py проверены
  // Docker по официальной инструкции Remnawave (get.docker.com), если его ещё нет: стеки модулей без него не запустятся
  // Агент прежнего контроллера помнит ключ его Core (keys/core.pub, с 2.4 ещё и отпечаток post-quantum ключа в keys/core.pq), а скрипт готовый файл настроек не меняет: сервер не подключился бы
  // Прежние файлы остаются рядом (.orbit-old), нумерованные копии не затирают друг друга
  const reset = 'for f in /etc/komodo/periphery.config.toml /etc/komodo/keys/core.pub /etc/komodo/keys/core.pq; do [ ! -e $f ] || mv --backup=numbered $f $f.orbit-old || exit 1; done';
  return (
    `{ command -v docker >/dev/null || curl -fsSL https://get.docker.com | sh; } && (${reset}) && ` +
    `curl -fsSL ${raw}/scripts/setup-periphery.py | python3 - --version v${p.version}` +
    ` --config-url ${raw}/config/periphery.config.toml --core-address ${p.coreAddress}` +
    ` --connect-as ${p.name} --onboarding-key ${p.privateKey} && systemctl enable periphery`
  );
}

/** Сетевая ошибка/таймаут (не ответ Komodo): запрос мог дойти, исход неизвестен. */
const isUnknownOutcome = (e: unknown) => !(e instanceof KomodoError);

export function registerServers(app: FastifyInstance, config: Config, db: Db, makeClient: ClientFactory, auth: AuthHandle) {
  let cleaning = false; // защита от одновременных запусков уборки

  /** Удаляет использованные и истёкшие ключи Orbit и закрывает их процедуры. */
  async function cleanupKeys(client: ServersApi) {
    const keys = await client.listOnboardingKeys();
    const now = Date.now();
    for (const k of keys) {
      if (!k.name.startsWith(KEY_PREFIX)) continue;
      const used = (k.onboarded?.length ?? 0) > 0;
      const expired = !!k.expires && k.expires < now;
      if (!used && !expired) continue;
      try {
        await client.deleteOnboardingKey(k.public_key);
      } catch (e) {
        app.log.warn({ err: msg(e) }, 'не удалось удалить ключ подключения, остальные продолжаем');
        continue; // процедуру не закрываем: повтор при следующей уборке
      }
      // после перезапуска Orbit процедура может быть в unknown: итог виден по ключу
      const procs = db
        .prepare("SELECT id, author, details FROM procedures WHERE kind = 'server.add' AND status IN ('running', 'unknown')")
        .all() as unknown as { id: number; author: string; details: string }[];
      for (const p of procs) {
        const d = JSON.parse(p.details) as { name?: string; public_key?: string };
        if (d.public_key !== k.public_key) continue;
        if (used) {
          finishProcedure(db, p.id, 'succeeded', undefined, true); // сверка закрывает и unknown
          addRevision(db, p.author, `Сервер ${d.name} подключён`, { server: d.name });
        } else {
          finishProcedure(db, p.id, 'failed', 'ключ истёк, сервер не подключился', true);
        }
      }
    }
  }
  const safeCleanup = async (client: ServersApi) => {
    if (cleaning) return;
    cleaning = true;
    try {
      await cleanupKeys(client);
    } catch (e) {
      app.log.warn({ err: msg(e) }, 'уборка ключей подключения не удалась');
    } finally {
      cleaning = false;
    }
  };
  // JWT берём из живой сессии; без сессий (вышли или 401) уборка тихо пропускается
  const cleanupBySession = () => {
    const jwt = auth.anyJwt();
    if (jwt) void safeCleanup(makeClient(jwt));
  };
  auth.onLogin.push(cleanupBySession);

  const timer = setInterval(cleanupBySession, CLEANUP_INTERVAL_MS);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));

  const clientOf = (request: { session?: { jwt: string } }) => makeClient(request.session!.jwt);

  app.get('/api/servers', async (request, reply) => {
    const client = clientOf(request);
    try {
      const list = await client.listServers();
      await safeCleanup(client);
      return list.map((s) => ({
        id: s.id,
        name: s.name,
        status: mapState(s.info?.state),
        version: s.info?.version ?? null,
        err: s.info?.err ?? null,
      }));
    } catch (e) {
      request.log.warn({ err: msg(e) }, 'ListServers не удался');
      return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не ответил, список серверов недоступен' });
    }
  });

  app.post<{ Body: { name: string } }>(
    '/api/servers',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: { type: 'string', pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$', maxLength: 63 } },
        },
      },
    },
    async (request, reply) => {
      const { name } = request.body;
      const client = clientOf(request);
      const author = request.session!.username;
      const proc = startProcedure(db, 'server.add', author, { name });
      try {
        const { version } = await client.getVersion();
        const expires = Date.now() + KEY_TTL_MS;
        const { private_key, created } = await client.createOnboardingKey({ name: `${KEY_PREFIX}${name}`, expires });
        // в журнале только публичная часть ключа; private_key уходит лишь в ответ
        db.prepare('UPDATE procedures SET details = ? WHERE id = ?').run(
          JSON.stringify({ name, public_key: created.public_key, expires }),
          proc,
        );
        return {
          command: buildSetupCommand({ version, coreAddress: config.komodoPublicUrl, name, privateKey: private_key }),
          expiresAt: expires,
        };
      } catch (e) {
        if (isUnknownOutcome(e)) finishProcedure(db, proc, 'unknown');
        else finishProcedure(db, proc, 'failed', needsRelogin(e) ? RELOGIN : msg(e));
        request.log.warn({ err: msg(e) }, 'создание ключа подключения не удалось');
        if (needsRelogin(e)) return reply.code(403).send({ error: 'relogin_required', message: RELOGIN });
        return reply.code(502).send({ error: 'komodo_unavailable', message: 'Не удалось создать ключ подключения в Komodo' });
      }
    },
  );

  app.delete<{ Params: { id: string }; Body: { confirm: string } }>(
    '/api/servers/:id',
    {
      schema: {
        body: {
          type: 'object',
          required: ['confirm'],
          properties: { confirm: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const client = clientOf(request);
      const author = request.session!.username;
      let name: string | undefined;
      try {
        name = (await client.listServers()).find((s) => s.id === id)?.name;
      } catch {
        return reply.code(502).send({ error: 'komodo_unavailable', message: 'Komodo не ответил' });
      }
      if (!name) return reply.code(404).send({ error: 'not_found' });
      if (request.body.confirm !== name) {
        return reply.code(400).send({ error: 'confirm_mismatch', message: 'Для удаления введите имя сервера' });
      }
      const proc = startProcedure(db, 'server.delete', author, { id, name });
      try {
        await client.deleteServer(id);
      } catch (e) {
        if (isUnknownOutcome(e)) finishProcedure(db, proc, 'unknown');
        else finishProcedure(db, proc, 'failed', needsRelogin(e) ? RELOGIN : msg(e));
        return reply.code(502).send({ error: 'komodo_unavailable', message: 'Не удалось удалить сервер в Komodo' });
      }
      finishProcedure(db, proc, 'succeeded');
      addRevision(db, author, `Сервер ${name} удалён`, { id, name });
      return { ok: true };
    },
  );
}
