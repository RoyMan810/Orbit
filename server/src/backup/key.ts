// Ключ шифрования бэкапов (ADR 0007, CR-29 п. 1): X25519 через typage (npm age-encryption, версия закреплена).
// Приватный ключ показывается администратору один раз; копия лежит в secrets/backup-age.key (600) для проверки и восстановления.
// Ключ не пишется в SQLite, журнал и логи: в settings только публичная часть.
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from 'age-encryption';
import type { Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';

export const KEY_FILE = 'backup-age.key';
export const RECIPIENT_RE = /^age1[0-9a-z]{58}$/;
const SECRET_RE = /^AGE-SECRET-KEY-1[0-9A-Z]{58}$/;

export interface BackupKey {
  /** AGE-SECRET-KEY-1...: только для показа и файла секретов. */
  privateKey: string;
  /** age1...: идёт в AGE_PUBLIC_KEYS заданий. */
  publicKey: string;
}

/** Создаёт ключ X25519 (generateIdentity, не hybrid: offen принимает только X25519) и проверяет его шифрованием и расшифровкой. */
export async function createKey(): Promise<BackupKey> {
  const privateKey = await generateIdentity();
  const publicKey = await identityToRecipient(privateKey);
  if (!SECRET_RE.test(privateKey) || !RECIPIENT_RE.test(publicKey)) throw new Error('Библиотека age вернула ключ неожиданного формата');
  const e = new Encrypter();
  e.addRecipient(publicKey);
  const d = new Decrypter();
  d.addIdentity(privateKey);
  if ((await d.decrypt(await e.encrypt('orbit-backup-selfcheck'), 'text')) !== 'orbit-backup-selfcheck') throw new Error('Самопроверка ключа age не прошла');
  return { privateKey, publicKey };
}

/** Создаёт ключ, атомарно кладёт приватный в secretsDir (600), публичный и время в settings. Возвращает ключ для единственного показа. */
export async function createAndStoreKey(db: Db, secretsDir: string): Promise<BackupKey> {
  const key = await createKey();
  const file = join(secretsDir, KEY_FILE);
  const tmp = `${file}.tmp`;
  try {
    await writeFile(tmp, `${key.privateKey}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600); // mode в writeFile не действует на уже существующий tmp
    await rename(tmp, file); // атомарно: файл либо целый, либо прежний
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  setSetting(db, 'backup.age_public', key.publicKey);
  setSetting(db, 'backup.age_created_at', new Date().toISOString());
  return key;
}

export const hasKey = (db: Db) => !!getSetting(db, 'backup.age_public');

/** Приватный ключ для проверки и восстановления; null, если файла нет или он не ключ. */
export async function readPrivateKey(secretsDir: string): Promise<string | null> {
  const t = (await readFile(join(secretsDir, KEY_FILE), 'utf8').catch(() => '')).trim();
  return SECRET_RE.test(t) ? t : null;
}
