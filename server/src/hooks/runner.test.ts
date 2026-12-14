import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HookError, HookUnknownError, runHook, type HookInput } from './runner.ts';

const hook = (n: string) => resolve(import.meta.dirname, '../../test/fixtures/hooks', n);
const input: HookInput = { hook: 'health', module: 'm', role: 'r', server: 's', context: null, secrets: { APP_SECRET: 'secret-value-123' } };

describe('runHook', () => {
  it('stdin получает только переданные секреты, stdout разбирается', async () => {
    const out = await runHook(hook('echo-keys.ts'), input);
    expect(out).toEqual({ status: 'ok', message: 'APP_SECRET', options: { fields: ['hook', 'module', 'role', 'server', 'context', 'secrets'] } });
  });
  it('код 10: исход неизвестен, stderr без значений секретов', async () => {
    const e = await runHook(hook('exit10.ts'), input).catch((x) => x);
    expect(e).toBeInstanceOf(HookUnknownError);
    expect(e.message).toContain('***');
    expect(e.message).not.toContain('secret-value-123');
  });
  it('невалидный JSON и прочий код выхода: ошибка', async () => {
    await expect(runHook(hook('bad-json.ts'), input)).rejects.toBeInstanceOf(HookError);
    await expect(runHook(hook('exit3.ts'), input)).rejects.toThrow('код выхода 3');
  });
  it('таймаут: исход неизвестен', async () => {
    await expect(runHook(hook('hang.ts'), input, { timeoutMs: 300 })).rejects.toBeInstanceOf(HookUnknownError);
  });
  it('вывод больше лимита: ошибка', async () => {
    await expect(runHook(hook('echo-keys.ts'), input, { maxOutputBytes: 5 })).rejects.toThrow('вывод больше');
  });
});

describe('runHook: окружение и маскирование', () => {
  it('переменные процесса Orbit не попадают в окружение хука', async () => {
    process.env.ORBIT_TEST_SESSION_SECRET = 'leak-me';
    try {
      const out = await runHook(hook('env.ts'), input);
      expect(out.message).not.toContain('ORBIT_TEST_SESSION_SECRET');
      expect(out.message).toContain('PATH');
    } finally {
      delete process.env.ORBIT_TEST_SESSION_SECRET;
    }
  });
  it('секрет, выданный хуком, маскируется в message', async () => {
    const out = await runHook(hook('leak.ts'), input);
    expect(out.message).toBe('сбой, токен ***');
  });
  it.skipIf(process.platform === 'win32')('хук убит сигналом: исход неизвестен', async () => {
    await expect(runHook(hook('sigkill.ts'), input)).rejects.toBeInstanceOf(HookUnknownError);
  });
});
