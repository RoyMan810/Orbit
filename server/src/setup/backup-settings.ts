// Настройки бэкапов (CR-29 п. 1, ADR 0007): ключ шифрования (создать или заменить, показ один раз) и сообщение об успехе.
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { createAndStoreKey, hasKey } from '../backup/key.ts';
import { addRevision } from '../journal.ts';
import { getSetting, setSetting } from './index.ts';

export function registerBackupSettings(app: FastifyInstance, config: Pick<Config, 'secretsDir'>, db: Db) {
  app.get('/api/settings/backup', async () => ({
    // без обоих ключей (в том числе с единственным ключом до CR-55) ключа нет: интерфейс предлагает создать
    age_public: hasKey(db) ? getSetting(db, 'backup.age_public') : null,
    age_created_at: hasKey(db) ? getSetting(db, 'backup.age_created_at') : null,
    notify_success: getSetting(db, 'backup.notify_success') === '1',
  }));

  // Приватный главный ключ возвращается только этим ответом. Замена существующего ключа требует replace: true (подтверждение в интерфейсе).
  app.post<{ Body: { replace?: boolean } }>(
    '/api/settings/backup-key',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { replace: { type: 'boolean' } } } } },
    async (request, reply) => {
      const replaced = hasKey(db);
      if (replaced && !request.body?.replace) return reply.code(409).send({ error: 'key_exists', message: 'Ключ уже создан. Для замены нужно отдельное подтверждение.' });
      const before = getSetting(db, 'backup.age_public');
      try {
        const key = await createAndStoreKey(db, config.secretsDir);
        // в журнал только публичные ключи
        addRevision(db, request.session!.username, replaced ? 'Настройки: заменён ключ шифрования бэкапов' : 'Настройки: создан ключ шифрования бэкапов', { age_public: { from: before, to: key.publicKey } });
        return { privateKey: key.privateKey, publicKey: key.publicKey, filename: 'age-key.txt' };
      } catch (e) {
        request.log.error({ err: (e as Error).name }, 'настройки: ключ бэкапов');
        return reply.code(500).send({ error: 'key_failed', message: 'Не удалось создать ключ бэкапов.' });
      }
    },
  );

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
