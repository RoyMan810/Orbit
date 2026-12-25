// Очередь уведомлений Telegram (ТЗ 12.2): таблица notify_queue, цикл раз в 1 с.
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { appliedTopology } from '../topology/types.ts';
import { createTelegram, scrubToken, TelegramError, type TelegramFetch } from './telegram.ts';
import { formatMessage, type Names } from './texts.ts';
import { readToken } from './token.ts';
import { isTopicError, markTopic, topicId, topicOf } from './topics.ts';

const EXPIRE_MS = 24 * 60 * 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const NEVER = '9999-12-31T00:00:00.000Z';
const WARN_EVERY_MS = 10 * 60_000;

export function enqueue(db: Db, kind: string, payload: object): void {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO notify_queue (kind, payload, created_at, next_at) VALUES (?, ?, ?, ?)').run(kind, JSON.stringify(payload), now, now);
}

interface Row { id: number; kind: string; payload: string; created_at: string; attempts: number }
interface Logger { warn(o: object, m: string): void }

export interface NotifierOptions {
  db: Db;
  config: Pick<Config, 'secretsDir'>;
  log: Logger;
  fetch?: TelegramFetch;
  names?: Names;
}

export function startNotifier(o: NotifierOptions): { stop(): void; tick(): Promise<void> } {
  let lastSend = 0;
  let groupSends: number[] = [];
  let lastWarn = 0;
  let lastErrWarn = 0;
  let running = false;

  const controllerDomain = () => {
    return appliedTopology(o.db)?.domains?.controller;
  };

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      if (now - lastSend < 1000) return;
      const chatId = getSetting(o.db, 'telegram.chat_id');
      const isGroup = !!chatId && chatId.startsWith('-');
      groupSends = groupSends.filter((t) => now - t < 60_000);
      if (isGroup && groupSends.length >= 20) return;
      // строго по порядку id: закрытие не обгоняет открытие; пауза (429, backoff) головной строки держит весь чат
      const row = o.db
        .prepare('SELECT id, kind, payload, created_at, attempts, next_at FROM notify_queue WHERE sent_at IS NULL AND next_at <> ? ORDER BY id LIMIT 1')
        .get(NEVER) as (Row & { next_at: string }) | undefined;
      if (!row || row.next_at > new Date(now).toISOString()) return;
      if (now - Date.parse(row.created_at) > EXPIRE_MS) {
        o.db.prepare('UPDATE notify_queue SET last_error = ?, next_at = ? WHERE id = ?').run('просрочено', NEVER, row.id);
        return;
      }
      const token = await readToken(o.config.secretsDir);
      if (!token || !chatId) {
        if (now - lastWarn >= WARN_EVERY_MS) {
          lastWarn = now;
          o.log.warn({}, 'уведомления ждут: не задан токен бота или чат Telegram');
        }
        return;
      }
      const tg = createTelegram(token, o.fetch);
      let topic = topicId(o.db, topicOf(row.kind));
      const payload = JSON.parse(row.payload) as { incident_id?: number };
      const text = formatMessage(row.kind, payload, controllerDomain(), o.names);
      // закрытие, повторное открытие и поглощение отвечают на последнее сообщение об открытии этого инцидента
      const incident = row.kind.startsWith('incident.') ? payload.incident_id : undefined;
      const opened = incident === undefined ? undefined
        : o.db.prepare('SELECT tg_message_id AS id, tg_chat_id AS chat, tg_topic_id AS topic FROM incidents WHERE id = ?').get(incident) as { id: number | null; chat: string | null; topic: number | null } | undefined;
      let chat = chatId;
      let messageId: number | undefined;
      lastSend = now;
      if (isGroup) groupSends.push(now);
      const fail = (error: string, delayMs: number): void => {
        o.db.prepare('UPDATE notify_queue SET attempts = attempts + 1, last_error = ?, next_at = ? WHERE id = ?').run(scrubToken(error, token), new Date(Date.now() + delayMs).toISOString(), row.id);
      };
      const backoff = Math.min(MAX_BACKOFF_MS, 5000 * 2 ** row.attempts);
      for (;;) {
        try {
          // в другой чат или тему Telegram ответить не даёт: тогда обычное сообщение
          const replyTo = opened?.id && opened.chat === chat && opened.topic === topic ? opened.id : undefined;
          messageId = await tg.sendMessage({ chatId: chat, topicId: topic, text, replyTo });
          lastSend = Date.now();
          break;
        } catch (e) {
          if (!(e instanceof TelegramError)) return fail('внутренняя ошибка', backoff);
          if (e.httpStatus === 429) return fail(e.message, (e.retryAfter ?? 1) * 1000);
          if (e.httpStatus === 400 && e.migrateTo && String(e.migrateTo) !== chat) {
            const from = chat;
            chat = String(e.migrateTo);
            setSetting(o.db, 'telegram.chat_id', chat);
            // ревизия: новый chat_id должен попасть в экспорт
            addRevision(o.db, 'notifier', 'Настройки: чат Telegram стал супергруппой', { chat_id: { from, to: chat } });
            continue; // повтор в новый чат
          }
          if (topic && isTopicError(e)) {
            markTopic(o.db, topic, true);
            topic = null;
            continue; // повтор в чат без темы
          }
          const shared = e.httpStatus === 401 || e.httpStatus === 403 || /chat not found/i.test(e.message);
          if (e.httpStatus === 400 && !shared) {
            // ошибка самого сообщения: строка помечается failed, очередь идёт дальше
            o.db.prepare('UPDATE notify_queue SET attempts = attempts + 1, last_error = ?, next_at = ? WHERE id = ?').run(scrubToken(e.message, token), NEVER, row.id);
            return;
          }
          if (shared && Date.now() - lastErrWarn >= WARN_EVERY_MS) {
            // общая для всех строк ошибка (токен, права, чат): пауза чата с нарастающей задержкой, в лог раз в 10 мин
            lastErrWarn = Date.now();
            o.log.warn({}, `Telegram отклоняет сообщения: ${scrubToken(e.message, token)}`);
          }
          return fail(e.message, backoff); // сеть, 5xx и прочие: повтор с нарастающей паузой
        }
      }
      if (topic) markTopic(o.db, topic, false);
      if (messageId && (row.kind === 'incident.open' || row.kind === 'incident.reopen')) {
        o.db.prepare('UPDATE incidents SET tg_message_id = ?, tg_chat_id = ?, tg_topic_id = ? WHERE id = ?').run(messageId, chat, topic, incident!);
      }
      o.db.prepare('UPDATE notify_queue SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?').run(new Date().toISOString(), row.id);
    } catch {
      // сбой БД при закрытии: следующий проход повторит
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), 1000);
  timer.unref();
  return { stop: () => clearInterval(timer), tick };
}
