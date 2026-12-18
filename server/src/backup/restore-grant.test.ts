// Восстановление панели перевыпускает ключи потребителей (решение заказчика): значение уходит в файл роли с пометкой, Variable не пишется.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { openDb, type Db } from '../db/index.ts';
import { readRotated } from '../monitoring/role-secrets.ts';
import { defaultHealth, type RestoreDeps } from './restore.ts';

let db: Db;
let dir: string;
let k: ReturnType<typeof fakeKomodo>;
const topo = () => {
  const t = singleServer();
  t.servers[0].roles.push('test-consumer');
  t.modules['test-consumer'] = {};
  return t;
};
const deps = (registry = fixtureRegistry()): RestoreDeps => ({
  db, registry, log: { warn: vi.fn(), error: vi.fn() }, config: { secretsDir: dir, dataDir: dir, komodoUrl: 'https://k', orbitDomain: 'o.example.com' },
  client: { ...k.api, executeTerminal: async () => ({ lines: ['/test-panel running 0'], exitCode: 0 }) } as never, healthWatchMs: 0, sleep: async () => {},
} as never);

beforeEach(() => {
  db = openDb(':memory:');
  k = fakeKomodo();
  dir = mkdtempSync(join(tmpdir(), 'orbit-restore-grant-'));
  db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(topo()));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

describe('перевыпуск ключей потребителей при восстановлении поставщика', () => {
  it('grant вызван для потребителя: значение в файле роли и пометке, Variable не пишется', async () => {
    const r = await defaultHealth(deps(), 'main', ['test-panel.test-panel']);
    expect(r).toMatchObject({ ok: true, rotated: ['test-consumer.test-consumer на main (API_TOKEN)'] });
    const secret = 'tok-test-consumer-a:read+b:read';
    expect(JSON.parse(readFileSync(join(dir, 'roles', 'main.test-consumer.test-consumer.json'), 'utf8'))).toEqual({ API_TOKEN: secret });
    expect(readRotated(db)).toEqual([{ server: 'main', module: 'test-consumer', role: 'test-consumer', key: 'API_TOKEN' }]);
    expect(k.variables.has('TEST_CONSUMER_API_TOKEN')).toBe(false);
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain(secret);
  });

  it('сбой grant: неуспех, текст говорит что ключ не перевыпущен и нужно применить план', async () => {
    const registry = fixtureRegistry();
    registry.get('test-panel')!.hooks!.grant = 'hooks/missing.ts';
    const r = await defaultHealth(deps(registry), 'main', ['test-panel.test-panel']);
    expect(r.ok).toBe(false);
    expect(r.final).toBe(true);
    expect(r.detail).toMatch(/данные восстановлены, но ключ API_TOKEN.*не перевыпущен.*примените план/);
    expect(readRotated(db)).toEqual([]);
  });

  it('потребителей нет: ничего не перевыпускается', async () => {
    db.prepare("UPDATE drafts SET body = ? WHERE id = 'applied'").run(JSON.stringify(singleServer()));
    expect(await defaultHealth(deps(), 'main', ['test-panel.test-panel'])).toMatchObject({ ok: true, rotated: [] });
  });
});
