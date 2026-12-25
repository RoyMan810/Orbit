// Ключ бэкапов в тестах: создать и сразу подтвердить.
import { confirmKey, createCandidate, type BackupKey } from '../src/backup/key.ts';
import type { Db } from '../src/db/index.ts';

export async function createAndConfirm(db: Db, secretsDir: string, now?: () => Date): Promise<BackupKey> {
  const key = await createCandidate(db, secretsDir, now);
  const done = await confirmKey(db, secretsDir, key.publicKey, now);
  if (done === 'mismatch') throw new Error('кандидат не подтверждён');
  return key;
}
