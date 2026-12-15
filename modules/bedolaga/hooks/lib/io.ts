// Вход и выход хука (ТЗ 7): JSON на stdin и stdout, код 0 (в том числе status fail).
import type { HookInput, HookOutput } from '../../../../server/src/hooks/runner.ts';

export type { HookInput, HookOutput };
export interface Deps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}
export type Handler = (input: HookInput, deps: Deps) => Promise<HookOutput>;

export const realDeps = (): Deps => ({ fetch: globalThis.fetch, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date() });

/** Чистая часть main: исключение обработчика становится status fail (хуки bedolaga только читают, исход неизвестен не бывает). */
export async function execute(handler: Handler, input: HookInput, deps: Deps): Promise<HookOutput> {
  try {
    return await handler(input, deps);
  } catch (e) {
    return { status: 'fail', message: e instanceof Error ? e.message : String(e) };
  }
}

export async function runMain(handler: Handler): Promise<void> {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  process.stdout.write(`${JSON.stringify(await execute(handler, JSON.parse(raw) as HookInput, realDeps()))}\n`);
}
