// Очередь уведомлений Telegram (ТЗ 12.2): таблица notify_queue, цикл раз в 1 с.
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { appliedTopology } from '../topology/types.ts';
import { createTelegram, scrubToken, TelegramError, type TelegramFetch } from './telegram.ts';
import { formatMessage, splitMessage } from './texts.ts';
import { readToken } from './token.ts';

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
  /** Пауза между частями длинного сообщения (1 с на чат); в тестах подменяется. */
  sleep?: (ms: number) => Promise<void>;
}

export function startNotifier(o: NotifierOptions): { stop(): void; tick(): Promise<void> } {
  let lastSend = 0;
  let groupSends: number[] = [];
  let lastWarn = 0;
  let lastErrWarn = 0;
  let running = false;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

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
      const topic = Number(getSetting(o.db, 'telegram.topic_id')) || null;
      const parts = splitMessage(formatMessage(row.kind, JSON.parse(row.payload), controllerDomain()));
      let chat = chatId;
      lastSend = now;
      if (isGroup) groupSends.push(now);
      const fail = (error: string, delayMs: number): void => { 
      o.db.prepare('UPDATE notify_queue SET attempts = attempts + 1, last_error = ?, next_at = ? WHERE id = ?').run(scrubToken(error, token), new Date(Date.now() + delayMs).toISOString(), row.id); };
      const backoff = Math.min(MAX_BACKOFF_MS, 5000 * 2 ** row.attempts);
      // shortcut: сбой на части N повторяет сообщение с первой части (уже отправленные придут в чат второй раз); номер части в строке очереди, если длинные сообщения станут частыми (аудит п. 8)
      for (let i = 0; i < parts.length; i++) {
        try {
          if (i > 0) await sleep(1000); // не чаще 1 сообщения в секунду в чат
          await tg.sendMessage({ chatId: chat, topicId: topic, text: parts[i] });
          lastSend = Date.now();
        } catch (e) {
          if (!(e instanceof TelegramError)) return fail('внутренняя ошибка', backoff);
          if (e.httpStatus === 429) return fail(e.message, (e.retryAfter ?? 1) * 1000);
          if (e.httpStatus === 400 && e.migrateTo) {
            chat = String(e.migrateTo);
            setSetting(o.db, 'telegram.chat_id', chat);
            i--; // повтор в новый чат
            continue;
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
