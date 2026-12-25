import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HookError, HookUnknownError, hookRunOptions, runHook, type HookInput } from './runner.ts';

const hook = (n: string) => resolve(import.meta.dirname, '../../test/fixtures/hooks', n);
const input: HookInput = { hook: 'health', module: 'm', role: 'r', server: 's', context: null, secrets: { APP_SECRET: 'secret-value-123' } };

describe('hookRunOptions', () => {
  it('таймаут из манифеста в миллисекундах; явный timeoutMs и отсутствие поля главнее/нейтральны', () => {
    expect(hookRunOptions({ hooks_timeout_s: 300 })).toEqual({ timeoutMs: 300_000 });
    expect(hookRunOptions({ hooks_timeout_s: 300 }, { timeoutMs: 50 })).toEqual({ timeoutMs: 50 });
    expect(hookRunOptions({})).toEqual({});
  });
  it('remnawave задаёт 300 с, поле принимается схемой манифеста', async () => {
    const { loadModules } = await import('../modules/registry.ts');
    expect(loadModules(resolve(import.meta.dirname, '../../../modules')).get('remnawave')!.hooks_timeout_s).toBe(300);
  });
});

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
  it('поле checks: верная форма проходит, неверный id сигнала отклоняется', async () => {
    expect((await runHook(hook('checks-ok.ts'), input)).checks?.signals).toHaveLength(1);
    await expect(runHook(hook('checks-bad.ts'), input)).rejects.toThrow('checks неверной формы');
  });
  it('поле firewall: верная форма проходит, неверная правило отклоняется', async () => {
    expect((await runHook(hook('firewall-ok.ts'), input)).firewall?.rules).toHaveLength(2);
    await expect(runHook(hook('firewall-bad.ts'), input)).rejects.toThrow('firewall неверной формы');
  });
  it('секрет с переводом строки или ссылкой на Variable отклоняется', async () => {
    await expect(runHook(hook('secret-newline.ts'), input)).rejects.toThrow('неверной формы');
    await expect(runHook(hook('secret-ref.ts'), input)).rejects.toThrow('неверной формы');
  });
  it('вывод больше лимита: ошибка', async () => {
    await expect(runHook(hook('echo-keys.ts'), input, { maxOutputBytes: 5 })).rejects.toThrow('вывод больше');
  });
  it('буква UTF-8 на границе блоков данных не портится (аудит п. 3)', async () => {
    expect((await runHook(hook('utf8-split.ts'), input)).message).toBe('ж'.repeat(40_000));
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
