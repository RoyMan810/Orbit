// Восстановление панели перевыпускает ключи потребителей (решение заказчика): фон ставит пометку, Variable не пишется.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { openDb, type Db } from '../db/index.ts';
import { formatMessage } from '../notifier/texts.ts';
import { readRegrant, readRotated } from '../monitoring/role-secrets.ts';
import { readTokens, tokenCurrent, tokenIssued, tokenRevoked, unrevoked } from '../secrets/state.ts';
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

describe('пометка перевыпуска ключей потребителей при восстановлении поставщика', () => {
  it('после wire и health пометка записана, grant не вызывается, Variable и файл роли не пишутся', async () => {
    const r = await defaultHealth(deps(), 'main', ['test-panel.test-panel']);
    expect(r).toMatchObject({ ok: true, regrant: ['test-consumer.test-consumer на main (API_TOKEN)'] });
    expect(readRegrant(db)).toEqual([{ variable: 'TEST_CONSUMER_API_TOKEN', phase: 'grant' }]);
    expect(k.variables.has('TEST_CONSUMER_API_TOKEN')).toBe(false);
    expect(existsSync(join(dir, 'roles', 'main.test-consumer.test-consumer.json'))).toBe(false);
    expect(readRotated(db)).toEqual([]);
  });

  it('хук grant поставщика не нужен: он в восстановлении не вызывается', async () => {
    const registry = fixtureRegistry();
    registry.get('test-panel')!.hooks!.grant = 'hooks/missing.ts';
    expect(await defaultHealth(deps(registry), 'main', ['test-panel.test-panel'])).toMatchObject({ ok: true, regrant: ['test-consumer.test-consumer на main (API_TOKEN)'] });
  });

  it('принятая панель: смотрятся только её контейнеры, хуки wire и health не вызываются, ключи потребителей перевыпускаются', async () => {
    const t = topo();
    t.servers[0].adopted = [{ project: 'rw', run_directory: '/srv/rw', files: ['compose.yaml'], level: 'manage', roles: { 'test-panel': { containers: ['my-panel', 'my-db'] } } }];
    db.prepare("UPDATE drafts SET body = ? WHERE id = 'applied'").run(JSON.stringify(t));
    const registry = fixtureRegistry();
    Object.assign(registry.get('test-panel')!.hooks!, { wire: 'hooks/missing.ts', health: 'hooks/missing.ts' });
    const commands: string[] = [];
    const d = deps(registry);
    d.client = { ...k.api, executeTerminal: async (_s: string, cmd: string) => { commands.push(cmd); return { lines: ['/my-panel running 0', '/my-db running 0'], exitCode: 0 }; } } as never;
    expect(await defaultHealth(d, 'main', ['test-panel.test-panel'])).toMatchObject({ ok: true, regrant: [expect.stringContaining('test-consumer')] });
    expect(commands).toHaveLength(2);
    expect(commands[0]).toMatch(/ 'my-panel' 'my-db'$/);
  });

  it('CR-48: свой токен модуля тоже перевыпускается, отозванные до копии снова числятся неотозванными', async () => {
    const registry = fixtureRegistry();
    const role = registry.get('test-panel')!.roles['test-panel'];
    role.requires = [{ capability: 'test.api' }];
    role.stack!.secrets!.push('OWN_TOKEN');
    role.tokens = { OWN_TOKEN: { title: 't', what: 'w' } };
    const VAR = 'TEST_PANEL_OWN_TOKEN';
    tokenIssued(db, VAR, { id: 'u1', name: 'old' });
    tokenCurrent(db, VAR, 'u1');
    tokenIssued(db, VAR, { id: 'u2', name: 'new' });
    tokenCurrent(db, VAR, 'u2');
    tokenRevoked(db, VAR, ['u1']);
    await defaultHealth(deps(registry), 'main', ['test-panel.test-panel']);
    expect(readRegrant(db).map((x) => x.variable).sort()).toEqual(['TEST_CONSUMER_API_TOKEN', VAR]);
    expect(unrevoked(readTokens(db)[VAR])).toEqual(['u1']);
  });

  it('потребителей нет: пометок нет', async () => {
    db.prepare("UPDATE drafts SET body = ? WHERE id = 'applied'").run(JSON.stringify(singleServer()));
    expect(await defaultHealth(deps(), 'main', ['test-panel.test-panel'])).toMatchObject({ ok: true, regrant: [] });
    expect(readRegrant(db)).toEqual([]);
  });
});

describe('итог восстановления', () => {
  it('говорит, какие ключи будут перевыпущены и что нужен план', () => {
    const text = formatMessage('backup.restore', { server: 'main', ok: true, regrant: ['bot.web на main (REMNAWAVE_API_KEY)'] });
    expect(text).toContain('Ключи будут перевыпущены</b>\n<blockquote>• bot.web на main (REMNAWAVE_API_KEY)');
    expect(text).toContain('Примените план');
  });
});
