import { describe, expect, it } from 'vitest';
import { unifiedDiff } from './diff.ts';

describe('unifiedDiff', () => {
  it('одинаковые тексты: пусто', () => expect(unifiedDiff('a\nb', 'a\nb')).toBe(''));
  it('замена строки с контекстом', () => {
    expect(unifiedDiff('a\nb\nc', 'a\nB\nc', 'x', 'y')).toBe('--- x\n+++ y\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
  });
  it('новый файл', () => expect(unifiedDiff('', 'a\nb')).toContain('@@ -0,0 +1,2 @@\n+a\n+b'));
});
