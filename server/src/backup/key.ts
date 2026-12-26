// Ключ шифрования бэкапов: X25519 через typage (npm age-encryption, версия закреплена).
// Ключей два. Главный показывается администратору один раз, его закрытая часть в Orbit не сохраняется.
// Служебный лежит в secrets/backup-service.key (600) для проверки и восстановления; прежние служебные остаются как backup-service.key.<UTC>.
// Новая пара действует только после подтверждения, что главный ключ сохранён; до этого она кандидат (backup-service.key.next и pending).
// Файлы backup-age.key* (единственный ключ прежней схемы) не читаются и не меняются: тот ключ открывал и копии контроллера.
// Копии сервисов шифруются на оба, копия контроллера только на главный. В SQLite, журнал и логи идут только публичные части.
import { constants } from 'node:fs';
import { chmod, copyFile, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import type { Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { getSetting, setSetting } from '../setup/index.ts';

export const KEY_FILE = 'backup-service.key';
const NEXT_FILE = `${KEY_FILE}.next`;
export const RECIPIENT_RE = /^age1[0-9a-z]{58}$/;
export const SECRET_RE = /^AGE-SECRET-KEY-1[0-9A-Z]{58}$/;

export interface BackupKey {
  /** AGE-SECRET-KEY-1...: главный только для показа, служебный только для файла секретов. */
  privateKey: string;
  /** age1...: идёт в AGE_PUBLIC_KEYS заданий. */
  publicKey: string;
}

/** Создаёт ключ X25519 (короткий публичный ключ; постквантовый в тысячи знаков неудобно хранить и сверять) и проверяет его шифрованием и расшифровкой. */
export async function createKey(): Promise<BackupKey> {
  const privateKey = await generateX25519Identity();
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

interface Pending { public: string; service: string; at: string }

// создание, подтверждение и сверка идут по одной очереди: иначе файл кандидата и pending могли бы разойтись
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const r = queue.then(fn);
  queue = r.catch(() => undefined);
  return r;
}

function pendingKey(db: Db): Pending | null {
  const raw = getSetting(db, PENDING);
  return raw ? (JSON.parse(raw) as Pending) : null;
}

const matches = async (path: string, publicKey: string) => {
  const priv = await readKeyFile(path);
  return !!priv && (await identityToRecipient(priv)) === publicKey;
};

/** Кандидат становится действующей парой: всё одной транзакцией. */
function commit(db: Db, p: Pending): void {
  db.exec('BEGIN');
  try {
    setSetting(db, 'backup.age_public', p.public);
    setSetting(db, SERVICE_PUBLIC, p.service);
    setSetting(db, 'backup.age_created_at', p.at);
    setSetting(db, PENDING, '');
    db.exec('COMMIT');
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

/** Упали после переименования файла (подтверждение уже было): дофиксировать настройки. */
async function finishRename(db: Db, secretsDir: string): Promise<void> {
  const p = pendingKey(db);
  if (p && (await matches(join(secretsDir, KEY_FILE), p.service))) commit(db, p);
}

/** При старте. Неподтверждённого кандидата не трогает: он ждёт подтверждения. */
export const reconcileKey = (db: Db, secretsDir: string): Promise<void> => locked(async () => {
  const before = getSetting(db, 'backup.age_public');
  await finishRename(db, secretsDir);
  const to = getSetting(db, 'backup.age_public');
  if (to !== before) addRevision(db, 'orbit', 'Ключ шифрования бэкапов: прерванное подтверждение завершено при запуске', { age_public: { from: before, to } });
});

/**
 * Создаёт кандидата: закрытая часть служебного в .next, публичные части и время в pending. Действующая пара не меняется,
 * прежний неподтверждённый кандидат заменяется. Возвращает главный ключ для единственного показа: он никуда не записывается.
 */
export function createCandidate(db: Db, secretsDir: string, now: () => Date = () => new Date()): Promise<BackupKey> {
  return locked(async () => {
    await finishRename(db, secretsDir); // иначе новый pending затёр бы уже подтверждённую пару
    const main = await createKey();
    const service = await createKey();
    const next = join(secretsDir, NEXT_FILE);
    const tmp = `${next}.tmp`;
    try {
      await writeFile(tmp, `${service.privateKey}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600); // mode в writeFile не действует на уже существующий tmp
      await rename(tmp, next);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
    setSetting(db, PENDING, JSON.stringify({ public: main.publicKey, service: service.publicKey, at: now().toISOString() } satisfies Pending));
    return main;
  });
}

/** Копия действующего служебного ключа в backup-service.key.<UTC>; занятое имя не перезаписывается. */
async function keepOld(file: string, at: Date): Promise<void> {
  for (let t = at.getTime(); ; t += 1000) {
    const old = `${file}.${stamp(new Date(t))}`;
    try {
      await copyFile(file, old, constants.COPYFILE_EXCL);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw e;
    }
    return chmod(old, 0o600);
  }
}

export type Confirmed = { replaced: boolean; before: string | null } | 'already' | 'mismatch';

/**
 * Администратор сохранил главный ключ с публичной частью publicKey: кандидат становится действующим.
 * already: этот ключ уже действует (ответ на прошлое подтверждение потерян); mismatch: такого кандидата нет.
 */
export function confirmKey(db: Db, secretsDir: string, publicKey: string, now: () => Date = () => new Date()): Promise<Confirmed> {
  return locked(async () => {
    const before = getSetting(db, 'backup.age_public');
    const replaced = hasKey(db);
    await finishRename(db, secretsDir);
    if (publicKeys(db)?.main === publicKey) return before === publicKey ? 'already' : { replaced, before };
    const p = pendingKey(db);
    const file = join(secretsDir, KEY_FILE);
    const next = join(secretsDir, NEXT_FILE);
    if (!p || p.public !== publicKey || !(await matches(next, p.service))) return 'mismatch';
    if (await readKeyFile(file)) await keepOld(file, now());
    await rename(next, file); // атомарно: файл либо прежний, либо новый
    commit(db, p);
    return { replaced, before };
  });
}

/** Публичные части обоих ключей; null, если известны не обе (в том числе единственный ключ прежней схемы). */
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

/** Текущий служебный ключ и прежние служебные (backup-service.key.<UTC>), по одному в строке: age подбирает подходящий сам. null, если текущего нет. */
export async function readIdentities(secretsDir: string): Promise<string | null> {
  const current = await readPrivateKey(secretsDir);
  if (!current) return null;
  const old = (await readdir(secretsDir)).filter((f) => /^backup-service\.key\.\d{8}T\d{6}Z$/.test(f)).sort().reverse();
  const keys = await Promise.all(old.map((f) => readKeyFile(join(secretsDir, f))));
  return [current, ...keys.filter((k) => k !== null)].join('\n');
}
