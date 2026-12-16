// Токен бота: файл telegram-bot-token (600) в каталоге секретов (CR-28 п. 1). Читается при каждой отправке.
import { readFile, rename, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';

const file = (secretsDir: string) => join(secretsDir, 'telegram-bot-token');

export async function readToken(secretsDir: string): Promise<string | null> {
  const t = await readFile(file(secretsDir), 'utf8').then((x) => x.trim(), () => '');
  return t || null;
}

/** Атомарно: файл либо целый, либо прежний. */
export async function writeToken(secretsDir: string, token: string): Promise<void> {
  const tmp = `${file(secretsDir)}.tmp`;
  await writeFile(tmp, token, { mode: 0o600 });
  await chmod(tmp, 0o600); // mode при создании зависит от umask, а старый tmp мог остаться с другими правами
  await rename(tmp, file(secretsDir));
}
