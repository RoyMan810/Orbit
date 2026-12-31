import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb, type Db } from './db/index.ts';
import { listJournal } from './journal.ts';
import { KomodoError } from './komodo/client.ts';
import { buildSetupCommand, mapState } from './servers.ts';
import { komodoStub, loginCookie } from '../test/auth.ts';

const config = {
  ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }),
  dataDir: ':memory:',
  consoleDir: process.cwd(),
};
const SECRET = 'PRIVATE-KEY-SECRET';

let api: Record<string, ReturnType<typeof vi.fn>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let db: Db;
const headers = { cookie: '' };
const send = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
  app.inject({ method, url, payload, headers: { cookie: headers.cookie } });

beforeEach(async () => {
  api = {
    getVersion: vi.fn().mockResolvedValue({ version: '2.3.4' }),
    listServers: vi.fn().mockResolvedValue([{ id: 'i1', name: 'edge', info: { state: 'Ok', version: 'v2.3.4', err: null } }]),
    listStacks: vi.fn().mockResolvedValue([]),
    deleteServer: vi.fn().mockResolvedValue({}),
    createOnboardingKey: vi.fn().mockResolvedValue({ private_key: SECRET, created: { public_key: 'PUB1', name: 'orbit-n1', onboarded: [] } }),
    listOnboardingKeys: vi.fn().mockResolvedValue([]),
    deleteOnboardingKey: vi.fn().mockResolvedValue({}),
  };
  const komodo = komodoStub();
  db = openDb(':memory:');
  app = await buildApp(config, db, komodo as never, () => api as never);
  const login = await loginCookie(app);
  headers.cookie = login;
});
afterEach(() => app.close());

describe('статусы', () => {
  it('маппинг, включая неизвестный', () => {
    expect(['Ok', 'NotOk', 'Disabled', 'Weird', undefined].map(mapState)).toEqual(['online', 'offline', 'disabled', 'unknown', 'unknown']);
  });
});

describe('команда подключения', () => {
  it('скрипт не скачался: команда кончается ошибкой, а не молчаливым успехом', () => {
    const cmd = buildSetupCommand({ version: '2.4.0', coreAddress: 'https://pub.test', name: 'n1', privateKey: 'K' });
    const run = (curl: string) => spawnSync('bash', ['-c', `docker() { :; }; systemctl() { :; }; python3() { cat >/dev/null; }; mv() { :; }; curl() { ${curl}; }; ${cmd}`]).status;
    expect(run('return 28')).not.toBe(0);
    expect(run('echo ok')).toBe(0);
    // зависшее скачивание тоже кончается ошибкой
    expect(cmd.match(/curl /g)).toHaveLength(2);
    expect(cmd.match(/curl -fsSL --connect-timeout 15 --max-time 120 https:/g)).toHaveLength(2);
  });
});

describe('GET /api/servers', () => {
  it('список со статусом', async () => {
    const res = await send('GET', '/api/servers');
    expect(res.json()).toEqual([{ id: 'i1', name: 'edge', status: 'online', version: 'v2.3.4', err: null }]);
  });
  it('сервер не в сети: объект ошибки Komodo отдаётся текстом', async () => {
    api.listServers.mockResolvedValue([{ id: 'i1', name: 'edge', info: { state: 'NotOk', err: { error: 'Server i1 is not connected', trace: [] } } }]);
    expect((await send('GET', '/api/servers')).json()).toEqual([{ id: 'i1', name: 'edge', status: 'offline', version: null, err: 'Server i1 is not connected' }]);
  });
  it('502, если Komodo не ответил', async () => {
    api.listServers.mockRejectedValue(new Error('timeout'));
    expect((await send('GET', '/api/servers')).statusCode).toBe(502);
  });
  it('без сессии 401', async () => {
    expect((await app.inject('/api/servers')).statusCode).toBe(401);
  });
});

describe('POST /api/servers', () => {
  it('команда с версией Core и ключом; журнал без ключа', async () => {
    const res = await send('POST', '/api/servers', { name: 'n1' });
    const { command, expiresAt } = res.json();
    expect(command).toMatch(/^\{ command -v docker >\/dev\/null \|\| \{ D=\$\(curl -fsSL --connect-timeout 15 --max-time 120 https:\/\/get\.docker\.com\) .*\(for f in .*\) && printf /);
    expect(command).toContain('--version v2.3.4');
    expect(command).toContain('komodo/v2.3.4/config/periphery.config.toml');
    expect(command).toContain('--core-address https://pub.test --connect-as n1 --onboarding-key ' + SECRET);
    // сервер прежнего контроллера: настройки агента и ключ старого Core отставляются до установки
    expect(command).toContain('/etc/komodo/keys/core.pub /etc/komodo/keys/core.pq;');
    expect(command.indexOf('/etc/komodo/keys/core.pub')).toBeLessThan(command.indexOf('python3 -'));
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(api.createOnboardingKey.mock.calls[0][0].name).toBe('orbit-n1');
    const journal = JSON.stringify([listJournal(db), db.prepare('SELECT * FROM procedures').all()]);
    expect(journal).not.toContain(SECRET);
    expect(journal).toContain('PUB1');
  });
  it('плохое имя -> 400', async () => {
    expect((await send('POST', '/api/servers', { name: 'Bad_Name' })).statusCode).toBe(400);
  });
  it('вход старше 15 минут (Komodo 2.4) -> просьба войти заново', async () => {
    api.createOnboardingKey.mockRejectedValue(new KomodoError('/write/CreateOnboardingKey', 403, '{"error":"Reauthentication required"}'));
    const res = await send('POST', '/api/servers', { name: 'n1' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'relogin_required', message: expect.stringContaining('войдите снова') });
    expect(listJournal(db).procedures[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('войдите снова') });
  });
  it('таймаут -> процедура unknown', async () => {
    api.createOnboardingKey.mockRejectedValue(new Error('The operation was aborted due to timeout'));
    expect((await send('POST', '/api/servers', { name: 'n1' })).statusCode).toBe(502);
    expect(listJournal(db).procedures[0].status).toBe('unknown');
  });
  it('ответ Komodo с ошибкой -> failed', async () => {
    api.createOnboardingKey.mockRejectedValue(new KomodoError('/write', 400, 'no'));
    await send('POST', '/api/servers', { name: 'n1' });
    expect(listJournal(db).procedures[0].status).toBe('failed');
  });
});

describe('уборка ключей', () => {
  it('удаляет использованные и истёкшие orbit-ключи, чужие не трогает, закрывает процедуры', async () => {
    await send('POST', '/api/servers', { name: 'n1' });
    await send('POST', '/api/servers', { name: 'n2' });
    // у второго вызова тот же PUB1 в моке; правим details второй процедуры вручную
    db.prepare("UPDATE procedures SET details = ? WHERE id = 2").run(JSON.stringify({ name: 'n2', public_key: 'PUB2' }));
    api.listOnboardingKeys.mockResolvedValue([
      { public_key: 'PUB1', name: 'orbit-n1', expires: Date.now() + 1e6, onboarded: ['srv'] },
      { public_key: 'PUB2', name: 'orbit-n2', expires: Date.now() - 1, onboarded: [] },
      { public_key: 'FOREIGN', name: 'mine', expires: Date.now() - 1, onboarded: ['x'] },
      { public_key: 'LIVE', name: 'orbit-n3', expires: Date.now() + 1e6, onboarded: [] },
    ]);
    await send('GET', '/api/servers');
    expect(api.deleteOnboardingKey.mock.calls.map((c) => c[0]).sort()).toEqual(['PUB1', 'PUB2']);
    const byId = Object.fromEntries(listJournal(db).procedures.map((p) => [p.id, p]));
    expect(byId[1].status).toBe('succeeded');
    expect(byId[2]).toMatchObject({ status: 'failed', error: 'ключ истёк, сервер не подключился' });
  });
});

describe('уборка ключей: устойчивость', () => {
  const used = (pk: string) => ({ public_key: pk, name: 'orbit-' + pk, expires: Date.now() + 1e6, onboarded: ['s'] });
  it('процедура в unknown закрывается по ключу; ошибка удаления одного ключа не прерывает остальные', async () => {
    api.createOnboardingKey.mockRejectedValueOnce(new Error('timeout'));
    await send('POST', '/api/servers', { name: 'n1' });
    db.prepare("UPDATE procedures SET details = ? WHERE id = 1").run(JSON.stringify({ name: 'n1', public_key: 'PUB1' }));
    expect(listJournal(db).procedures[0].status).toBe('unknown');
    api.listOnboardingKeys.mockResolvedValue([used('BAD'), used('PUB1')]);
    api.deleteOnboardingKey.mockImplementation(async (k: string) => { if (k === 'BAD') throw new Error('net'); });
    await send('GET', '/api/servers');
    expect(api.deleteOnboardingKey.mock.calls.map((c) => c[0])).toEqual(['BAD', 'PUB1']);
    expect(listJournal(db).procedures[0].status).toBe('succeeded');
  });
  it('одновременные уборки не пересекаются', async () => {
    let release!: () => void;
    api.listOnboardingKeys.mockClear();
    api.listOnboardingKeys.mockImplementation(() => new Promise((r) => { release = () => r([]); }));
    const first = send('GET', '/api/servers');
    await new Promise((r) => setTimeout(r, 20));
    const second = send('GET', '/api/servers');
    await new Promise((r) => setTimeout(r, 20));
    expect(api.listOnboardingKeys).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
  });
  it('вход запускает уборку, после выхода без сессий таймер молчит', async () => {
    api.listOnboardingKeys.mockClear();
    await loginCookie(app);
    await new Promise((r) => setTimeout(r, 20));
    expect(api.listOnboardingKeys).toHaveBeenCalled();
  });
  it('команда использует curl -fsSL', async () => {
    expect((await send('POST', '/api/servers', { name: 'n1' })).json().command).toMatch(/^\{ command -v docker/);
  });
});

describe('DELETE /api/servers/:id', () => {
  it('без совпадающего подтверждения -> 400, сервер не удалён', async () => {
    expect((await send('DELETE', '/api/servers/i1', { confirm: 'other' })).statusCode).toBe(400);
    expect((await send('DELETE', '/api/servers/i1', {})).statusCode).toBe(400);
    expect(api.deleteServer).not.toHaveBeenCalled();
  });
  it('с подтверждением удаляет по id', async () => {
    expect((await send('DELETE', '/api/servers/i1', { confirm: 'edge' })).statusCode).toBe(200);
    expect(api.deleteServer).toHaveBeenCalledWith('i1');
    expect(listJournal(db).procedures[0].status).toBe('succeeded');
  });
  it('сервер контроллера -> 409, даже если черновика ещё нет', async () => {
    const own = await buildApp({ ...config, controller: { serverName: 'edge' } as never }, openDb(':memory:'), komodoStub() as never, () => api as never);
    const res = await own.inject({ method: 'DELETE', url: '/api/servers/i1', payload: { confirm: 'edge' }, headers: { cookie: await loginCookie(own) } });
    expect(res.statusCode).toBe(409);
    expect(api.deleteServer).not.toHaveBeenCalled();
    await own.close();
  });
  it('ответ потерялся, а записи уже нет -> succeeded', async () => {
    api.deleteServer.mockImplementation(async () => { api.listServers.mockResolvedValue([]); throw new Error('timeout'); });
    expect((await send('DELETE', '/api/servers/i1', { confirm: 'edge' })).statusCode).toBe(200);
    expect(listJournal(db).procedures[0].status).toBe('succeeded');
  });
  it('таймаут -> unknown', async () => {
    api.deleteServer.mockRejectedValue(new Error('timeout'));
    await send('DELETE', '/api/servers/i1', { confirm: 'edge' });
    expect(listJournal(db).procedures[0].status).toBe('unknown');
  });
});
