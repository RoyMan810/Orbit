import { afterEach, describe, expect, it, vi } from 'vitest';
import validator from './validator.ts';

const schema = {
  type: 'object' as const,
  required: ['mode'],
  properties: { mode: { type: 'string' as const, enum: ['a', 'b'] }, port: { type: 'integer' as const, maximum: 65535 }, key: { type: 'string' as const } },
  if: { properties: { mode: { const: 'b' } }, required: ['mode'] },
  then: { required: ['key'] },
};

afterEach(() => vi.unstubAllGlobals());

describe('проверка форм без eval', () => {
  it('ошибки required, if/then и вложенных полей; new Function не вызывается', () => {
    vi.stubGlobal('Function', () => { throw new Error('CSP'); });
    expect(validator.validateFormData({ mode: 'a' }, schema).errors).toEqual([]);
    const { errors, errorSchema } = validator.validateFormData({ mode: 'b', port: 70000 }, schema);
    expect(errors.map((e) => [e.name, e.property])).toEqual(expect.arrayContaining([['required', 'key'], ['maximum', '.port']]));
    expect(errors).toHaveLength(2);
    expect(errors.find((e) => e.name === 'required')?.params).toEqual({ missingProperty: 'key' });
    expect((errorSchema as unknown as { port: { __errors: string[] } }).port.__errors).toHaveLength(1);
    // пустые поля формы приходят как undefined и проверку не ломают
    expect(validator.validateFormData({ mode: 'a', key: undefined, port: 70000 }, schema).errors.map((e) => e.name)).toEqual(['maximum']);
    expect(validator.isValid({ type: 'object' }, { x: undefined }, schema)).toBe(true);
    // словарь: только ошибка вложенного значения (её скрывает dropSecretErrors); лишнее поле остаётся ошибкой
    const dict = { type: 'object' as const, additionalProperties: { type: 'object' as const, required: ['key'], properties: { key: { type: 'string' as const } }, additionalProperties: false } };
    expect(validator.validateFormData({ 'a.example.com': {} }, dict).errors.map((e) => e.name)).toEqual(['required']);
    expect(validator.validateFormData({ 'a.example.com': { key: 'k', x: 1 } }, dict).errors.map((e) => e.name)).toEqual(['additionalProperties']);
    expect(validator.isValid({ const: 'b' }, 'b', schema)).toBe(true);
    expect(validator.isValid({ $ref: '#/definitions/n' }, 'x', { definitions: { n: { type: 'integer' } } })).toBe(false);
  });
});
