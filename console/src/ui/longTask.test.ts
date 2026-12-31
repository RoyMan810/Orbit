import { MantineProvider } from '@mantine/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LongTask } from './LongTask.tsx';
import { elapsedSince, stepKind, taskPhase, taskShown } from './longTask.ts';

describe('taskPhase', () => {
  it('до секунды ничего, потом идёт, дольше обычного только при известной длительности', () => {
    expect(taskPhase(900)).toBe('start');
    expect(taskPhase(1000)).toBe('running');
    expect(taskPhase(61_000, 60_000)).toBe('slow');
    expect(taskPhase(60_000, 60_000)).toBe('running');
    expect(taskPhase(3_600_000)).toBe('running');
  });
  it('часы браузера позади сервера: прошло 0, а не отрицательное', () => {
    expect(elapsedSince(5000, 2000)).toBe(0);
    expect(elapsedSince(2000, 5000)).toBe(3000);
  });
  it('часы отстают на минуты: название всё равно появляется через секунду на экране', () => {
    const mounted = 10_000;
    const startedAt = mounted + 180_000;
    expect(taskShown(startedAt, mounted, mounted + 900)).toBe(false);
    expect(taskShown(startedAt, mounted, mounted + 1000)).toBe(true);
  });
  it('открыли экран посреди операции: видно сразу', () => expect(taskShown(0, 60_000, 60_000)).toBe(true));
  it('неизвестный шаг не зелёный', () => expect(stepKind.unknown).toBe('unknown'));
});

describe('LongTask', () => {
  const html = (props: Partial<Parameters<typeof LongTask>[0]>) =>
    renderToStaticMarkup(createElement(MantineProvider, null, createElement(LongTask, { title: 'Читаю сервер n1', startedAt: Date.now() - 65_000, stays: 'screen', ...props })));
  it('до секунды пустая живая область', () => expect(html({ startedAt: Date.now() })).toContain('<div role="status"></div>'));
  it('секунды скрыты от диктора, обычная длительность только если передана', () => {
    const out = html({});
    expect(out).toContain('Читаю сервер n1');
    expect(out).toContain('Подождите на этом экране');
    expect(out).toMatch(/aria-hidden="true">идёт 1 мин 5 с</);
    expect(out).not.toContain('обычно');
    expect(out).not.toContain('Дольше обычного');
  });
  it('обычная длительность не теряет секунды, ровные минуты без «0 с»', () => {
    expect(html({ usualMs: 90_000 })).toContain('обычно около 1 мин 30 с');
    expect(html({ usualMs: 60_000 })).toMatch(/обычно около 1 мин</);
  });
  it('затянулось, на сервере, шаги словами', () => {
    const out = html({ usualMs: 30_000, stays: 'server', steps: [{ title: 'Копия', state: 'unknown' }] });
    expect(out).toContain('Дольше обычного, всё ещё жду');
    expect(out).toContain('Можно закрыть, работа продолжится');
    expect(out).toContain('обычно около 30 с');
    expect(out).toMatch(/data-kind="unknown".*неизвестно/);
  });
});
