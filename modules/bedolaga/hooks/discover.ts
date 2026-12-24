// Хук discover: роли Bedolaga по detect манифеста плюс проверка каталога данных бота. Только читает input.discover.
import { matchRoles } from '../../../server/src/adoption/match.ts';
import { runMain, type Handler } from './lib/io.ts';

export const discover: Handler = async ({ discover: d }) => {
  if (!d) return { status: 'fail', message: 'нет данных чтения сервера (discover)' };
  const roles = matchRoles(d.inventory, d.detect, d.images);
  for (const r of roles.filter((x) => x.role === 'bot')) {
    // оба официальных compose бота монтируют ./data:/app/data; uploads и locales есть не во всех версиях
    const main = d.inventory.containers.find((c) => c.name === r.containers[0])!;
    if (!main.mounts.some((m) => m.destination === '/app/data' && m.type === 'bind')) r.partial.push('каталог /app/data не смонтирован с хоста, как в официальном compose');
  }
  return { status: 'ok', discovered: roles };
};

// запуск как хук; при импорте из тестов не выполняется
if (import.meta.main) await runMain(discover);
