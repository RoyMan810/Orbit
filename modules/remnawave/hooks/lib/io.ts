// Вход и выход хука (ТЗ 7): JSON на stdin и stdout, код 0 (в том числе status fail), 10 «исход неизвестен».
import type { HookInput, HookOutput } from '../../../../server/src/hooks/runner.ts';
import { UnknownOutcomeError } from './panel.ts';
import type { Deps } from './panel.ts';

export type { HookInput, HookOutput };
export type Handler = (input: HookInput, deps: Deps) => Promise<HookOutput>;

export interface Executed {
  code: number;
  /** Строка для stdout (JSON). */
  out?: string;
  /** Строка для stderr: только текст ошибки без секретов. */
  err?: string;
}

/** Чистая часть main: выполняет обработчик и переводит исход в код выхода. Тестируется без процесса. */
export async function execute(handler: Handler, input: HookInput, deps: Deps): Promise<Executed> {
  try {
    return { code: 0, out: JSON.stringify(await handler(input, deps)) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // запрос на запись мог примениться, ответа нет: хук не знает, что получилось
    if (e instanceof UnknownOutcomeError) return { code: 10, err: message };
    return { code: 0, out: JSON.stringify({ status: 'fail', message }) };
  }
}

export const realDeps = (): Deps => ({ fetch: globalThis.fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date() });

export async function runMain(handler: Handler): Promise<void> {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const r = await execute(handler, JSON.parse(raw) as HookInput, realDeps());
  if (r.err) process.stderr.write(`${r.err}\n`);
  if (r.out) process.stdout.write(`${r.out}\n`);
  process.exitCode = r.code;
}
