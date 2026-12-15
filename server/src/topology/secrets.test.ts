import { describe, expect, it } from 'vitest';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { collectSecretWrites, isMarker, markerRevs, sealSecrets, secretName } from './secrets.ts';
import type { Topology } from './types.ts';
import { validateTopology } from './validate.ts';

const reg = fixtureRegistry();
const withSecret = (config: Record<string, unknown>): Topology => {
  const t = singleServer();
  t.servers[0].roles.push('test-secret');
  t.modules['test-secret'] = { config };
  return t;
};
const marker = (rev: number) => ({ $secret: 'set', rev });

describe('имя секрета', () => {
  it('путь полей в UPPER_SNAKE', () => {
    expect(secretName(['bot_token'])).toBe('BOT_TOKEN');
    expect(secretName(['certs', 'panel.example.com', 'key'])).toBe('CERTS_PANEL_EXAMPLE_COM_KEY');
  });
});

describe('collectSecretWrites', () => {
  it('значение уходит в запись Variable, в запечатанной топологии только маркер', () => {
    const { merged, writes, errors } = collectSecretWrites(withSecret({ bot_token: 'tok-123' }), null, reg);
    expect(errors).toEqual([]);
    expect(writes).toEqual([{ moduleId: 'test-secret', path: ['bot_token'], variable: 'TEST_SECRET_BOT_TOKEN', value: 'tok-123' }]);
    const sealed = sealSecrets(merged, writes, [], null, 42);
    expect(sealed.modules['test-secret'].config).toEqual({ bot_token: marker(42) });
    expect(JSON.stringify(sealed)).not.toContain('tok-123');
  });
  it('поле внутри additionalProperties и base64', () => {
    const { writes } = collectSecretWrites(withSecret({ certs: { 'panel.example.com': { chain: 'c', key: '-----BEGIN-----\nabc\n' } } }), null, reg);
    expect(writes).toHaveLength(1);
    expect(writes[0].variable).toBe('TEST_SECRET_CERTS_PANEL_EXAMPLE_COM_KEY');
    expect(Buffer.from(writes[0].value, 'base64').toString()).toBe('-----BEGIN-----\nabc\n');
  });
  it('управляющие символы без base64 отклоняются', () => {
    const { errors, writes } = collectSecretWrites(withSecret({ bot_token: 'a\nb' }), null, reg);
    expect(writes).toEqual([]);
    expect(errors[0]).toContain('управляющие символы');
    expect(errors[0]).not.toContain('a\nb');
  });
  it('пустое значение: не менять, маркер из прошлого черновика сохраняется', () => {
    const prev = withSecret({ bot_token: marker(7) });
    for (const empty of ['', undefined]) {
      const { merged, writes } = collectSecretWrites(withSecret(empty === undefined ? {} : { bot_token: empty }), prev, reg);
      expect(writes).toEqual([]);
      expect(merged.modules['test-secret'].config).toEqual({ bot_token: marker(7) });
    }
    expect(collectSecretWrites(withSecret({ bot_token: '' }), null, reg).merged.modules['test-secret'].config).toEqual({});
  });
  it('markerRevs', () => {
    expect([...markerRevs(withSecret({ bot_token: marker(5) }), reg)]).toEqual([['test-secret/BOT_TOKEN', 5]]);
  });
});

describe('проверка топологии с секретами', () => {
  const errs = (t: Topology) => validateTopology(t, reg).filter((i) => i.severity === 'error');
  it('маркер считается заданным значением', () => {
    expect(errs(withSecret({ notify: true, bot_token: marker(1) }))).toEqual([]);
  });
  it('обязательный секрет не задан: понятная ошибка', () => {
    const e = errs(withSecret({ notify: true }));
    expect(e).toHaveLength(1);
    expect(e[0].message).toBe('Задайте «Токен бота» в форме модуля test-secret.');
    expect(errs(withSecret({ notify: true, bot_token: '' }))).toHaveLength(1);
  });
  it('необязательный секрет не задан: ошибок нет', () => {
    expect(errs(withSecret({ notify: false }))).toEqual([]);
  });
  it('isMarker не принимает строку', () => expect(isMarker('x')).toBe(false));
});

describe('коллизия имён Variable между модулями', () => {
  it('test/secret_bot_token и test-secret/bot_token дают одну Variable: ошибка с путями полей', () => {
    const field = (name: string) => ({ type: 'object', properties: { [name]: { type: 'string', writeOnly: true } } });
    const schemas: Record<string, object> = { test: field('secret_bot_token'), 'test-secret': field('bot_token') };
    const stub = { configSchema: (id: string) => schemas[id] } as never;
    const t = singleServer();
    t.modules = { test: { config: { secret_bot_token: 'a' } }, 'test-secret': { config: { bot_token: 'b' } } };
    const { errors } = collectSecretWrites(t, null, stub);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('TEST_SECRET_BOT_TOKEN');
    expect(errors[0]).toContain('modules.test.config.secret_bot_token');
    expect(errors[0]).toContain('modules.test-secret.config.bot_token');
  });
});
