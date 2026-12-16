import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb, type Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { startDeadman } from './deadman.ts';
import { enqueue, startNotifier } from './queue.ts';
import { esc, formatDuration, formatMessage, splitMessage } from './texts.ts';

const TOKEN = '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const ok = () => json({ ok: true, result: {} });

describe('тексты', () => {
  it('экранирование HTML', () => {
    expect(esc('a<b>&c')).toBe('a&lt;b&gt;&amp;c');
    const t = formatMessage('incident.open', { incident_id: 5, title: 'x<y', location: '<s>', check_title: '&', started_at: '2026-03-04T05:06:00Z' }, 'orbit.test');
    expect(t).toContain('🔴 <b>Инцидент: x&lt;y</b>');
    expect(t).toContain('Где: &lt;s&gt;');
    expect(t).toContain('Начало: 04.03.2026 05:06 UTC');
    expect(t).toContain('<a href="https://orbit.test/incidents/5">Открыть в Orbit</a>');
    expect(formatMessage('incident.open', { incident_id: 5, title: 't', started_at: '2026-03-04T05:06:00Z' })).not.toContain('Открыть');
  });
  it('длительность', () => {
    expect([45, 180, 3900, 7200].map(formatDuration)).toEqual(['45 с', '3 мин', '1 ч 5 мин', '2 ч']);
    expect(formatMessage('incident.close', { incident_id: 1, title: 't', started_at: '2026-01-01T00:00:00Z', duration_s: 3900 })).toContain('Длительность: 1 ч 5 мин');
  });
  it('разрезка по 4096 по строкам, сущность не рвётся', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `строка ${i} ${'x'.repeat(30)}`).join('\n');
    const parts = splitMessage(lines);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 4096)).toBe(true);
    expect(parts.join('\n')).toBe(lines);
    const long = splitMessage('&amp;'.repeat(2000));
    expect(long.every((p) => p.length <= 4096 && !/&[a-z]*$/.test(p))).toBe(true);
    expect(long.join('')).toBe('&amp;'.repeat(2000));
  });
});

describe('очередь', () => {
  let dir: string;
  let db: Db;
  let fetchMock: ReturnType<typeof vi.fn>;
  let logs: string[];
  let slept: number[];
  let n: ReturnType<typeof startNotifier>;
  const rows = () => db.prepare('SELECT * FROM notify_queue ORDER BY id').all() as { sent_at: string | null; last_error: string | null; next_at: string; attempts: number }[];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-04T05:00:00Z'));
    dir = mkdtempSync(join(tmpdir(), 'orbit-n-'));
    writeFileSync(join(dir, 'telegram-bot-token'), `${TOKEN}\n`);
    db = openDb(':memory:');
    setSetting(db, 'telegram.chat_id', '-1001');
    setSetting(db, 'telegram.topic_id', '7');
    fetchMock = vi.fn(async () => ok());
    logs = [];
    slept = [];
    n = startNotifier({ db, config: { secretsDir: dir }, log: { warn: (o, m) => logs.push(JSON.stringify(o) + m) }, fetch: fetchMock as never, sleep: async (ms) => { slept.push(ms); } });
  });
  afterEach(() => {
    n.stop();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it('отправляет с темой и без превью, лимит 1 в секунду', async () => {
    enqueue(db, 'test', {});
    enqueue(db, 'test', {});
    await n.tick();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(JSON.parse(String(init.body))).toMatchObject({ chat_id: '-1001', parse_mode: 'HTML', message_thread_id: 7, link_preview_options: { is_disabled: true } });
    await n.tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    advance(1000);
    await n.tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rows().every((r) => r.sent_at)).toBe(true);
  });

  it('группа: не больше 20 в минуту', async () => {
    for (let i = 0; i < 25; i++) enqueue(db, 'test', {});
    for (let i = 0; i < 25; i++) { await n.tick(); advance(1000); }
    expect(fetchMock).toHaveBeenCalledTimes(20);
    advance(40_000);
    await n.tick();
    expect(fetchMock).toHaveBeenCalledTimes(21);
  });

  it('429: ждёт retry_after', async () => {
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 30 } }, 429));
    await n.tick();
    expect(rows()[0].sent_at).toBeNull();
    expect(rows()[0].next_at).toBe(new Date(Date.now() + 30_000).toISOString());
    advance(5000);
    await n.tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    advance(26_000);
    await n.tick();
    expect(rows()[0].sent_at).not.toBeNull();
  });

  it('строки одного чата уходят строго по порядку: пауза головной строки держит остальные', async () => {
    enqueue(db, 'test', {});
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 30 } }, 429));
    await n.tick();
    advance(2000);
    await n.tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rows().map((r) => r.sent_at)).toEqual([null, null]);
    advance(30_000);
    await n.tick();
    advance(2000);
    await n.tick();
    expect(rows().every((r) => r.sent_at)).toBe(true);
  });

  it('400 на сообщении: строка failed, очередь идёт дальше', async () => {
    enqueue(db, 'test', {});
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: "can't parse entities" }, 400));
    await n.tick();
    expect(rows()[0].last_error).toContain('parse');
    advance(2000);
    await n.tick();
    expect(rows().map((r) => !!r.sent_at)).toEqual([false, true]);
  });

  it('401, 403 и chat not found: пауза всего чата с ростом, лог раз в 10 минут без токена', async () => {
    enqueue(db, 'test', {});
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValue(json({ ok: false, error_code: 403, description: `Forbidden ${TOKEN}` }, 403));
    await n.tick();
    advance(2000);
    await n.tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rows()[0].attempts).toBe(1);
    expect(rows()[1].attempts).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(TOKEN);
    advance(5000);
    await n.tick();
    expect(rows()[0].next_at).toBe(new Date(Date.now() + 10_000).toISOString());
    expect(logs).toHaveLength(1);
  });

  it('части длинного сообщения идут с паузой 1 с', async () => {
    enqueue(db, 'config.applied', { summary: 'x'.repeat(9000) });
    await n.tick();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    expect(slept).toEqual(Array(fetchMock.mock.calls.length - 1).fill(1000));
  });

  it('migrate_to_chat_id: обновляет чат и повторяет', async () => {
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: 'group chat was upgraded', parameters: { migrate_to_chat_id: -100777 } }, 400));
    await n.tick();
    expect(getSetting(db, 'telegram.chat_id')).toBe('-100777');
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)).chat_id).toBe('-100777');
    expect(rows()[0].sent_at).not.toBeNull();
  });

  it('5xx, сеть и 4xx: пауза растёт, токен не попадает в last_error', async () => {
    enqueue(db, 'test', {});
    fetchMock.mockRejectedValueOnce(new Error(`fetch failed https://api.telegram.org/bot${TOKEN}/sendMessage`));
    await n.tick();
    expect(rows()[0].next_at).toBe(new Date(Date.now() + 5000).toISOString());
    advance(5000);
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 403, description: `can't parse ${TOKEN}` }, 403));
    await n.tick();
    expect(rows()[0].attempts).toBe(2);
    expect(rows()[0].next_at).toBe(new Date(Date.now() + 10_000).toISOString());
    expect(JSON.stringify([rows(), logs])).not.toContain(TOKEN);
    expect(rows()[0].last_error).toContain('***');
  });

  it('старше 24 ч не отправляется', async () => {
    enqueue(db, 'test', {});
    advance(25 * 3600_000);
    await n.tick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rows()[0].last_error).toBe('просрочено');
    advance(2000);
    await n.tick();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('нет токена: строка ждёт, лог один раз', async () => {
    rmSync(join(dir, 'telegram-bot-token'));
    enqueue(db, 'test', {});
    for (let i = 0; i < 5; i++) { await n.tick(); advance(1000); }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(rows()[0].sent_at).toBeNull();
  });

  it('config.applied и ссылка из применённой топологии', async () => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'n')").run(JSON.stringify({ domains: { controller: 'orbit.test' } }));
    enqueue(db, 'incident.open', { incident_id: 9, title: 'T', started_at: '2026-03-04T05:00:00Z' });
    await n.tick();
    expect(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)).toContain('https://orbit.test/incidents/9');
  });
});

describe('deadman', () => {
  it('пинг, в лог только хост', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'n')").run(JSON.stringify({ notifications: { deadman_url: 'https://hc.test/ping/SECRET?k=1' } }));
    const warn = vi.fn();
    const f = vi.fn().mockResolvedValueOnce(new Response('', { status: 200 })).mockRejectedValue(new Error('x'));
    const d = startDeadman({ db, log: { warn }, fetch: f as never });
    await d.tick();
    await d.tick();
    await d.tick();
    d.stop();
    expect(f).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
    expect(JSON.stringify(warn.mock.calls)).toContain('hc.test');
  });
});

describe('API настроек', () => {
  let dir: string;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let client: Record<string, ReturnType<typeof vi.fn>>;
  let db: Db;
  let cookie: string;
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/telegram', payload, headers: { cookie } });
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'orbit-api-'));
    fetchMock = vi.fn(async () => ok());
    client = { createVariable: vi.fn().mockResolvedValue({}), getVariable: vi.fn(), updateVariableValue: vi.fn() };
    db = openDb(':memory:');
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:', consoleDir: process.cwd(), secretsDir: dir };
    const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
    app = await buildApp(config, db, komodo as never, undefined, { fetch: fetchMock, client: () => client } as never);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
    cookie = `orbit_session=${login.cookies[0].value}`;
  });
  afterEach(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('без сессии 401', async () => {
    expect((await app.inject({ url: '/api/settings/notifications' })).statusCode).toBe(401);
  });
  it('ошибка Telegram -> 400, ничего не сохранено', async () => {
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: `chat not found ${TOKEN}` }, 400));
    const r = await put({ token: TOKEN, chat_id: '-1', topic_id: 3 });
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('chat not found');
    expect(r.body).not.toContain(TOKEN);
    expect(existsSync(join(dir, 'telegram-bot-token'))).toBe(false);
    expect(getSetting(db, 'telegram.chat_id')).toBeNull();
  });
  it('успех: файл 600, секрет Komodo, настройки, токена нигде нет', async () => {
    expect((await put({ token: TOKEN, chat_id: '-1001', topic_id: 7 })).statusCode).toBe(200);
    expect(readFileSync(join(dir, 'telegram-bot-token'), 'utf8')).toBe(TOKEN);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'telegram-bot-token')).mode & 0o777).toBe(0o600);
    expect(client.createVariable).toHaveBeenCalledWith({ name: 'ORBIT_TELEGRAM_BOT_TOKEN', value: TOKEN, is_secret: true });
    const g = (await app.inject({ url: '/api/settings/notifications', headers: { cookie } })).json();
    expect(g).toEqual({ chat_id: '-1001', topic_id: 7, token_set: true });
    expect(JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()])).not.toContain(TOKEN);
    // без токена используется текущий
    expect((await put({ chat_id: '-1002' })).statusCode).toBe(200);
    expect(String((fetchMock.mock.calls[1] as [string])[0])).toContain(TOKEN);
  });
});
