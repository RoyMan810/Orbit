// Ключ шифрования бэкапов (ADR 0007, CR-29 п. 1): X25519 через typage (npm age-encryption, версия закреплена).
// Прежние ключи при замене остаются рядом как backup-age.key.<UTC>.
// Приватный ключ показывается администратору один раз; копия лежит в secrets/backup-age.key (600) для проверки и восстановления.
// Ключ не пишется в SQLite, журнал и логи: в settings только публичная часть.
import { constants } from 'node:fs';
import { chmod, copyFile, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from 'age-encryption';
import type { Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';

export const KEY_FILE = 'backup-age.key';
export const RECIPIENT_RE = /^age1[0-9a-z]{58}$/;
export const SECRET_RE = /^AGE-SECRET-KEY-1[0-9A-Z]{58}$/;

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

const PENDING = 'backup.age_pending';
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');

/** Приватный ключ из файла (любого имени в secretsDir) или null. */
async function readKeyFile(path: string): Promise<string | null> {
  const t = (await readFile(path, 'utf8').catch(() => '')).trim();
  return SECRET_RE.test(t) ? t : null;
}

/**
 * Дозавершает прерванную замену ключа: в настройке pending лежит новый публичный ключ, а файл мог быть записан или нет.
 * Файл совпал с pending: фиксация (публичный ключ и время в settings); не совпал: pending отбрасывается, прежняя пара цела.
 */
export async function reconcileKey(db: Db, secretsDir: string): Promise<void> {
  const raw = getSetting(db, PENDING);
  if (!raw) return;
  const p = JSON.parse(raw) as { public: string; at: string };
  const priv = await readKeyFile(join(secretsDir, KEY_FILE));
  if (priv && (await identityToRecipient(priv)) === p.public) {
    setSetting(db, 'backup.age_public', p.public);
    setSetting(db, 'backup.age_created_at', p.at);
  }
  setSetting(db, PENDING, '');
}

/**
 * Создаёт ключ и сохраняет его так, чтобы сбой не разводил файл и настройку: сначала pending (публичный ключ и время),
 * затем файл (прежний уходит в backup-age.key.<UTC>, 600, чтобы Orbit мог восстановить старые копии: readIdentities), затем фиксация.
 * Прерывание между шагами разбирает reconcileKey. Возвращает ключ для единственного показа.
 */
export async function createAndStoreKey(db: Db, secretsDir: string, now: () => Date = () => new Date()): Promise<BackupKey> {
  await reconcileKey(db, secretsDir);
  const key = await createKey();
  const file = join(secretsDir, KEY_FILE);
  const tmp = `${file}.tmp`;
  const at = now().toISOString();
  setSetting(db, PENDING, JSON.stringify({ public: key.publicKey, at }));
  try {
    await writeFile(tmp, `${key.privateKey}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600); // mode в writeFile не действует на уже существующий tmp
    if (await readKeyFile(file)) {
      const old = `${file}.${stamp(now())}`;
      await copyFile(file, old, constants.COPYFILE_EXCL);
      await chmod(old, 0o600);
    }
    await rename(tmp, file); // атомарно: файл либо целый, либо прежний
  } catch (e) {
    setSetting(db, PENDING, ''); // файл прежний, настройка прежняя
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  await reconcileKey(db, secretsDir);
  return key;
}

export const hasKey = (db: Db) => !!getSetting(db, 'backup.age_public');

/** Приватный ключ для проверки и восстановления; null, если файла нет или он не ключ. */
export async function readPrivateKey(secretsDir: string): Promise<string | null> {
  return readKeyFile(join(secretsDir, KEY_FILE));
}

/** Текущий ключ и прежние (backup-age.key.<UTC>), по одному в строке: age подбирает подходящий сам. null, если текущего нет. */
export async function readIdentities(secretsDir: string): Promise<string | null> {
  const current = await readPrivateKey(secretsDir);
  if (!current) return null;
  const old = (await readdir(secretsDir)).filter((f) => /^backup-age\.key\.\d{8}T\d{6}Z$/.test(f)).sort().reverse();
  const keys = await Promise.all(old.map((f) => readKeyFile(join(secretsDir, f))));
  return [current, ...keys.filter((k) => k !== null)].join('\n');
}
