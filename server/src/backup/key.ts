// Ключ шифрования бэкапов (ADR 0007, CR-29 п. 1): X25519 через typage (npm age-encryption, версия закреплена).
// Ключей два (CR-55, ТЗ 14.1). Главный показывается администратору один раз, его закрытая часть в Orbit не сохраняется.
// Служебный лежит в secrets/backup-age.key (600) для проверки и восстановления; прежние служебные остаются как backup-age.key.<UTC>.
// Копии сервисов шифруются на оба, копия контроллера только на главный. В SQLite, журнал и логи идут только публичные части.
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
  /** AGE-SECRET-KEY-1...: главный только для показа, служебный только для файла секретов. */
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
const SERVICE_PUBLIC = 'backup.age_service_public';
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');

/** Приватный ключ из файла (любого имени в secretsDir) или null. */
async function readKeyFile(path: string): Promise<string | null> {
  const t = (await readFile(path, 'utf8').catch(() => '')).trim();
  return SECRET_RE.test(t) ? t : null;
}

/**
 * Дозавершает прерванную замену ключей: в настройке pending лежат новые публичные части, а файл служебного ключа мог быть записан или нет.
 * Файл совпал с pending.service: фиксация (обе публичные части и время в settings); не совпал: pending отбрасывается, прежние ключи целы.
 */
export async function reconcileKey(db: Db, secretsDir: string): Promise<void> {
  const raw = getSetting(db, PENDING);
  if (!raw) return;
  const p = JSON.parse(raw) as { public: string; service: string; at: string };
  const priv = await readKeyFile(join(secretsDir, KEY_FILE));
  if (priv && (await identityToRecipient(priv)) === p.service) {
    setSetting(db, 'backup.age_public', p.public);
    setSetting(db, SERVICE_PUBLIC, p.service);
    setSetting(db, 'backup.age_created_at', p.at);
  }
  setSetting(db, PENDING, '');
}

/**
 * Создаёт главный и служебный ключи так, чтобы сбой не разводил файл и настройки: сначала pending (публичные части и время),
 * затем файл служебного (прежний служебный уходит в backup-age.key.<UTC>, 600, чтобы читались старые копии: readIdentities), затем фиксация.
 * Прерывание между шагами разбирает reconcileKey. Возвращает главный ключ для единственного показа: он никуда не записывается.
 */
export async function createAndStoreKey(db: Db, secretsDir: string, now: () => Date = () => new Date()): Promise<BackupKey> {
  await reconcileKey(db, secretsDir);
  const main = await createKey();
  const service = await createKey();
  const file = join(secretsDir, KEY_FILE);
  const tmp = `${file}.tmp`;
  const at = now().toISOString();
  setSetting(db, PENDING, JSON.stringify({ public: main.publicKey, service: service.publicKey, at }));
  try {
    await writeFile(tmp, `${service.privateKey}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600); // mode в writeFile не действует на уже существующий tmp
    // единственный ключ до CR-55 открывал и копии контроллера: в прежние служебные (уходят на серверы) он не попадает
    if (getSetting(db, SERVICE_PUBLIC) && (await readKeyFile(file))) {
      const old = `${file}.${stamp(now())}`;
      await copyFile(file, old, constants.COPYFILE_EXCL);
      await chmod(old, 0o600);
    }
    await rename(tmp, file); // атомарно: файл либо целый, либо прежний
  } catch (e) {
    setSetting(db, PENDING, ''); // файл прежний, настройки прежние
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
  await reconcileKey(db, secretsDir);
  return main;
}

/** Публичные части обоих ключей; null, если известны не обе (в том числе единственный ключ до CR-55). */
export function publicKeys(db: Db): { main: string; service: string } | null {
  const main = getSetting(db, 'backup.age_public');
  const service = getSetting(db, SERVICE_PUBLIC);
  return main && service ? { main, service } : null;
}

export const hasKey = (db: Db) => !!publicKeys(db);

/** Служебный приватный ключ для проверки и восстановления; null, если файла нет или он не ключ. */
export async function readPrivateKey(secretsDir: string): Promise<string | null> {
  return readKeyFile(join(secretsDir, KEY_FILE));
}

/** Текущий служебный ключ и прежние служебные (backup-age.key.<UTC>), по одному в строке: age подбирает подходящий сам. null, если текущего нет. */
export async function readIdentities(secretsDir: string): Promise<string | null> {
  const current = await readPrivateKey(secretsDir);
  if (!current) return null;
  const old = (await readdir(secretsDir)).filter((f) => /^backup-age\.key\.\d{8}T\d{6}Z$/.test(f)).sort().reverse();
  const keys = await Promise.all(old.map((f) => readKeyFile(join(secretsDir, f))));
  return [current, ...keys.filter((k) => k !== null)].join('\n');
}
