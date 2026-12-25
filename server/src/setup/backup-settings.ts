// Настройки бэкапов (CR-29 п. 1, ADR 0007): ключ шифрования (создать или заменить, показ один раз) и сообщение об успехе.
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { confirmKey, createCandidate, hasKey } from '../backup/key.ts';
import { addRevision } from '../journal.ts';
import { getSetting, setSetting } from './index.ts';

export const CONFIRM_BODY = { type: 'object', required: ['publicKey'], additionalProperties: false, properties: { publicKey: { type: 'string', maxLength: 100 } } };
export const KEY_MISMATCH = { error: 'key_mismatch', message: 'Этот ключ подтвердить нельзя: создайте ключ ещё раз.' };

export function registerBackupSettings(app: FastifyInstance, config: Pick<Config, 'secretsDir'>, db: Db) {
  app.get('/api/settings/backup', async () => ({
    // без обоих ключей (в том числе с единственным ключом до CR-55) ключа нет: интерфейс предлагает создать
    age_public: hasKey(db) ? getSetting(db, 'backup.age_public') : null,
    age_created_at: hasKey(db) ? getSetting(db, 'backup.age_created_at') : null,
    notify_success: getSetting(db, 'backup.notify_success') === '1',
  }));

  // Приватный главный ключ возвращается только этим ответом. Действовать пара начнёт после confirm, поэтому создание ничего не заменяет.
  app.post('/api/settings/backup-key', async (request, reply) => {
    try {
      // previous: ключ уже был (в том числе единственный до CR-55), он нужен для старых копий
      const previous = !!getSetting(db, 'backup.age_public');
      const key = await createCandidate(db, config.secretsDir);
      return { privateKey: key.privateKey, publicKey: key.publicKey, previous, filename: 'age-key.txt' };
    } catch (e) {
      request.log.error({ err: (e as Error).name }, 'настройки: ключ бэкапов');
      return reply.code(500).send({ error: 'key_failed', message: 'Не удалось создать ключ бэкапов.' });
    }
  });

  app.post<{ Body: { publicKey: string } }>('/api/settings/backup-key/confirm', { schema: { body: CONFIRM_BODY } }, async (request, reply) => {
    try {
      const done = await confirmKey(db, config.secretsDir, request.body.publicKey);
      if (done === 'mismatch') return reply.code(409).send(KEY_MISMATCH);
      // в журнал только публичные ключи
      if (done !== 'already') addRevision(db, request.session!.username, done.replaced ? 'Настройки: заменён ключ шифрования бэкапов' : 'Настройки: создан ключ шифрования бэкапов', { age_public: { from: done.before, to: request.body.publicKey } });
      return { ok: true };
    } catch (e) {
      request.log.error({ err: (e as Error).name }, 'настройки: подтверждение ключа бэкапов');
      return reply.code(500).send({ error: 'key_failed', message: 'Не удалось включить ключ бэкапов. Повторите подтверждение.' });
    }
  });

  app.put<{ Body: { notify_success: boolean } }>(
    '/api/settings/backup-notify',
    { schema: { body: { type: 'object', required: ['notify_success'], additionalProperties: false, properties: { notify_success: { type: 'boolean' } } } } },
    async (request) => {
      const on = request.body.notify_success;
      const before = getSetting(db, 'backup.notify_success') === '1';
      setSetting(db, 'backup.notify_success', on ? '1' : '0');
      if (before !== on) addRevision(db, request.session!.username, 'Настройки: сообщение об успешном бэкапе в Telegram', { notify_success: { from: before, to: on } });
      return { ok: true };
    },
  );
}
