// Хук discover: разбирает вывод templates/read.sh (input.observed) в FirewallState. Сети и секретов не использует.
import type { HookInput, HookOutput } from '../../../server/src/hooks/runner.ts';
import { parseObserved } from './lib/parse.ts';

export function discover(input: HookInput): HookOutput {
  if (!input.observed) return { status: 'fail', message: 'нет вывода чтения состояния (observed)' };
  try {
    return { status: 'ok', firewall_state: parseObserved(input.observed) };
  } catch (e) {
    return { status: 'fail', message: (e as Error).message };
  }
}

// запуск как хук: JSON со stdin, JSON в stdout; при импорте из тестов не выполняется
if (import.meta.main) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  process.stdout.write(`${JSON.stringify(discover(JSON.parse(raw) as HookInput))}\n`);
}
