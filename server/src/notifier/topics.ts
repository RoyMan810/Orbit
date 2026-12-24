// Темы Telegram по видам сообщений (ТЗ 12.2, CR-38): своя тема вида, иначе общая, иначе чат без темы.
import type { Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import type { TelegramError } from './telegram.ts';

export const TOPICS = { incidents: 'Инциденты', backups: 'Бэкапы', updates: 'Обновления' } as const;
export type Topic = keyof typeof TOPICS;
export const TOPIC_KEYS = Object.keys(TOPICS) as Topic[];

const BY_PREFIX: Record<string, Topic> = { incident: 'incidents', backup: 'backups', update: 'updates', controller: 'updates' };
/** Вид темы по виду сообщения очереди ("backup.failed" → backups); undefined: общая. */
export const topicOf = (kind: string): Topic | undefined => BY_PREFIX[kind.split('.')[0]];

export const ownTopicId = (db: Db, topic: Topic): number | null => Number(getSetting(db, `telegram.topic_${topic}`)) || null;
export const commonTopicId = (db: Db): number | null => Number(getSetting(db, 'telegram.topic_id')) || null;
export const topicId = (db: Db, topic?: Topic): number | null => (topic && ownTopicId(db, topic)) || commonTopicId(db);

/**
 * Отказ из-за темы, а не сообщения или чата. «message thread not found»: исходники telegram-bot-api (Client.cpp);
 * TOPIC_CLOSED и TOPIC_DELETED: ошибки messages.sendMessage с кодом 406, поэтому код ответа не проверяется.
 */
export const isTopicError = (e: TelegramError): boolean => /message thread not found|TOPIC_(CLOSED|DELETED)/i.test(e.message);

/** Темы, которые Telegram отклонил при последней отправке: предупреждение на экране Настройки. */
export const failedTopics = (db: Db): number[] => JSON.parse(getSetting(db, 'telegram.topic_errors') || '[]') as number[];
export function markTopic(db: Db, id: number, failed: boolean): void {
  const list = failedTopics(db);
  if (list.includes(id) !== failed) setSetting(db, 'telegram.topic_errors', JSON.stringify(failed ? [...list, id] : list.filter((x) => x !== id)));
}
