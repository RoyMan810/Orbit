// API настроек уведомлений (ТЗ 12.2, 16.1). Токен наружу не отдаётся.
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { KomodoError, type KomodoClient } from '../komodo/client.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { createTelegram, TelegramError, type TelegramFetch } from './telegram.ts';
import { formatMessage } from './texts.ts';
import { readToken, writeToken } from './token.ts';
import { commonTopicId, failedTopics, isTopicError, ownTopicId, TOPIC_KEYS, TOPICS, type Topic } from './topics.ts';

type VarClient = Pick<KomodoClient, 'createVariable' | 'getVariable' | 'updateVariableValue'>;

export function registerNotifierRoutes(app: FastifyInstance, config: Pick<Config, 'secretsDir' | 'komodoUrl'>, db: Db, deps: { fetch: TelegramFetch; client(baseUrl: string, jwt: string): VarClient }) {
  app.get('/api/settings/notifications', async () => ({
    chat_id: getSetting(db, 'telegram.chat_id'),
    topic_id: commonTopicId(db),
    topics: Object.fromEntries(TOPIC_KEYS.map((k) => [k, ownTopicId(db, k)])),
    failed_topics: failedTopics(db),
    token_set: !!(await readToken(config.secretsDir)),
  }));

  app.put<{ Body: { token?: string; chat_id: string; topic_id?: number | null; topics?: Partial<Record<Topic, number | null>> } }>(
    '/api/settings/telegram',
    { schema: { body: { type: 'object', required: ['chat_id'], additionalProperties: false, properties: {
      token: { type: 'string', pattern: '^[0-9]{3,20}:[A-Za-z0-9_-]{20,128}$' },
      chat_id: { type: 'string', pattern: '^(-?[0-9]{1,20}|@[A-Za-z0-9_]{3,64})$' },
      topic_id: { type: ['integer', 'null'], minimum: 1 },
      topics: { type: 'object', additionalProperties: false, properties: Object.fromEntries(TOPIC_KEYS.map((k) => [k, { type: ['integer', 'null'], minimum: 1 }])) },
    } } } },
    async (request, reply) => {
      const { chat_id, topic_id, topics = {} } = request.body;
      const token = request.body.token ?? (await readToken(config.secretsDir));
      if (!token) return reply.code(400).send({ error: 'no_token', message: 'Токен бота не задан.' });
      // первым идёт общий адрес: ошибка токена или чата видна на нём, а не на темах
      const targets = [{ id: topic_id, name: 'Общая' }, ...TOPIC_KEYS.filter((k) => topics[k]).map((k) => ({ id: topics[k], name: TOPICS[k] }))];
      let name = '';
      try {
        const tg = createTelegram(token, deps.fetch);
        for (const x of targets) {
          name = x.name;
          await tg.sendMessage({ chatId: chat_id, topicId: x.id, text: formatMessage('test', x.id ? { topic: x.name } : {}) });
        }
      } catch (e) {
        if (e instanceof TelegramError && e.kind === 'api') return reply.code(400).send({ error: 'telegram_failed', message: isTopicError(e) ? `Тема «${name}» не принята: ${e.message}` : e.message });
        return reply.code(502).send({ error: 'telegram_unreachable', message: 'Не удалось связаться с Telegram.' });
      }
      if (request.body.token) await writeToken(config.secretsDir, token);
      setSetting(db, 'telegram.chat_id', chat_id);
      setSetting(db, 'telegram.topic_id', topic_id ? String(topic_id) : '');
      for (const k of TOPIC_KEYS) setSetting(db, `telegram.topic_${k}`, topics[k] ? String(topics[k]) : '');
      setSetting(db, 'telegram.topic_errors', '[]'); // все темы только что проверены
      addRevision(db, request.session!.username, 'Настройки: Telegram', { chat_id, topic_id: topic_id ?? null, topics, token_changed: !!request.body.token });
      if (request.body.token) {
        const name = 'ORBIT_TELEGRAM_BOT_TOKEN';
        const c = deps.client(config.komodoUrl, request.session!.jwt);
        try {
          try {
            await c.createVariable({ name, value: token, is_secret: true });
          } catch (e) {
            const v = await c.getVariable(name).catch(() => null);
            if (!v) throw e;
            if (!v.is_secret) return reply.code(409).send({ error: 'variable_not_secret', message: `Переменная ${name} в Komodo уже есть и не секретная: токен сохранён в Orbit, секрет Komodo не обновлён.` });
            await c.updateVariableValue({ name, value: token });
          }
        } catch (e) {
          request.log.error({ status: e instanceof KomodoError ? e.status : undefined }, 'настройки: секрет Telegram');
          return reply.code(502).send({ error: 'komodo_failed', message: 'Токен сохранён в Orbit, но секрет Komodo не обновлён.' });
        }
      }
      return { ok: true };
    },
  );
}
