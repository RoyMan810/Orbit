// Сервер для браузерного теста: настоящий Orbit и собранная консоль, вместо Komodo заглушка из тестов сервера.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
// модули из тестов сервера и веб-сервер nginx: его Orbit добавляет сам, а у фикстур такого имени нет
const fixtures = resolve(import.meta.dirname, '../server/test/fixtures/modules');
const modulesDir = join(secretsDir, 'modules');
// хуки фикстур: ES-модули, а рядом с временным каталогом нет package.json проекта
writeFileSync(join(secretsDir, 'package.json'), '{"type":"module"}');
cpSync(fixtures, modulesDir, { recursive: true });
cpSync(join(fixtures, 'ingress-test2'), join(modulesDir, 'ingress-nginx'), { recursive: true });
const manifest = join(modulesDir, 'ingress-nginx', 'module.yaml');
writeFileSync(manifest, readFileSync(manifest, 'utf8').replaceAll('ingress-test2', 'ingress-nginx').replace('  ingress:\n', '  ingress:\n    title: Веб-сервер nginx\n'));
// параметры веб-сервера и модуль копий: у фикстур их нет, а «Настройкам» и «Бэкапам» они нужны
const ingress = join(modulesDir, 'ingress-test', 'module.yaml');
writeFileSync(ingress, `${readFileSync(ingress, 'utf8')}\nconfig_schema: config_schema.json\n`);
writeFileSync(join(modulesDir, 'ingress-test', 'config_schema.json'), JSON.stringify({ type: 'object', additionalProperties: false, properties: { acme_email: { type: 'string', title: 'Почта для сертификатов' } } }));
mkdirSync(join(modulesDir, 'test-backup'));
writeFileSync(join(modulesDir, 'test-backup', 'module.yaml'), 'id: test-backup\ntitle: Бэкапы (тест)\nversion: 0.1.0\nroles:\n  backup:\n    placement: has-backup\n');
// окружение процесса не читается: настройки разработчика не должны влиять на тест
const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test' }),
  port,
  secretsDir,
  dataDir: secretsDir,
  modulesDir,
  logLevel: 'warn',
};

const db = openDb(':memory:');
db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('topology', ?, 'e2e', ?)").run(JSON.stringify(singleServer()), new Date().toISOString());

// общей заглушке хватает вызовов плана; экранам нужны ещё версия Core и ключи подключения
/** Команда на сервере: на запрос маршрута отвечает адресом, на остальное как общая заглушка. */
const executeTerminal = async (_server?: string, command = '') => {
  const script = Buffer.from(/echo (\S+) \|/.exec(command)?.[1] ?? '', 'base64').toString();
  return { lines: [script.startsWith('ip route get') ? '1.1.1.1 via 203.0.113.1 dev eth0 src 203.0.113.12 uid 0' : 'ok'], exitCode: 0 };
};
const api = { ...fakeKomodo().api, executeTerminal, getVersion: async () => ({ version: '2.4.0' }), listOnboardingKeys: async () => [] };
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
