// Хук discover: роли Remnawave среди найденных контейнеров по detect манифеста. Только читает input.discover.
import { matchRoles } from '../../../server/src/adoption/match.ts';
import { runMain, type Handler } from './lib/io.ts';

export const discover: Handler = async ({ discover: d }) => {
  if (!d) return { status: 'fail', message: 'нет данных чтения сервера (discover)' };
  return { status: 'ok', discovered: matchRoles(d.inventory, d.detect, d.images) };
};

// запуск как хук; при импорте из тестов не выполняется
if (import.meta.main) await runMain(discover);
