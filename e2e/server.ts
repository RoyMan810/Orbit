// Сервер для браузерного теста: настоящий Orbit и собранная консоль, вместо Komodo заглушка из тестов сервера.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../server/src/app.ts';
import { loadConfig } from '../server/src/config.ts';
import { openDb } from '../server/src/db/index.ts';
import { KomodoError } from '../server/src/komodo/client.ts';
import { fakeKomodo } from '../server/test/fake-komodo.ts';
import { singleServer } from '../server/test/topology-fixtures.ts';

const port = Number(process.env.E2E_PORT);
const secretsDir = mkdtempSync(join(tmpdir(), 'orbit-e2e-'));
// окружение процесса не читается: настройки разработчика не должны влиять на тест
const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test' }),
  port,
  secretsDir,
  dataDir: secretsDir,
  modulesDir: resolve(import.meta.dirname, '../server/test/fixtures/modules'),
  adminAllow: ['198.51.100.7'],
  logLevel: 'warn',
};

const db = openDb(':memory:');
db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('topology', ?, 'e2e', ?)").run(JSON.stringify(singleServer()), new Date().toISOString());

// общей заглушке хватает вызовов плана; экранам нужны ещё версия Core и ключи подключения
const api = { ...fakeKomodo().api, getVersion: async () => ({ version: '2.3.4' }), listOnboardingKeys: async () => [] };
// всегда второй шаг входа (без TOTP Orbit не пускает); пользователь обязан быть включённым администратором
const komodo = {
  loginLocalUser: async () => ({ type: 'totp' as const, cookie: 'komodo-cookie' }),
  completeTotpLogin: async (_url: string, _cookie: string, code: string) => {
    if (code !== '123456') throw new KomodoError('/auth/login/CompleteTotpLogin', 401, 'invalid code');
    return 'JWT';
  },
  getUser: async () => ({ username: 'admin', admin: true, enabled: true }),
};
const app = await buildApp(config, db, komodo as never, () => api as never);
await app.listen({ host: '127.0.0.1', port });
