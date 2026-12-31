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
import { failedTopics } from './topics.ts';
import { esc, formatDuration, formatMessage } from './texts.ts';
import { komodoStub, loginCookie } from '../../test/auth.ts';

const TOKEN = `123456789:${'A'.repeat(35)}`; // из частей: secretlint принимает цельную заглушку за настоящий токен
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const ok = () => json({ ok: true, result: {} });

describe('тексты', () => {
  const open = { incident_id: 5, object: 'service:ru-1:remnawave.node', title: 'Нода ru1 <в панели>', message: 'Нода не подключена', location: 'ctl', started_at: '2026-03-04T05:06:00Z' };
  it('открытие: что, где, причина, время в поясе читателя, ссылка; значения экранированы', () => {
    expect(formatMessage('incident.open', { ...open, skipped: [{ check_title: 'C1' }, { check_title: 'C1' }, { check_title: 'C2' }], count_7d: 2 }, 'orbit.test', { 'remnawave.node': 'Нода Remnawave' })).toBe([
      '<b>[ОТКРЫТ] 🔴 Нода Remnawave не работает</b>', '',
      '<code>Сбой:    </code> <a href="https://orbit.test/incidents/5">#5</a>', '<code>Сервер:  </code> <b>ru-1</b>', '<code>Сервис:  </code> Нода Remnawave',
      '<code>Проверка:</code> Нода ru1 &lt;в панели&gt;', '<code>Причина: </code> Нода не подключена', '<code>Видно с: </code> ctl',
      '<code>Начало:  </code> <tg-time unix="1772600760" format="dt">04.03.2026 05:06 UTC</tg-time>', '<code>Частота: </code> 2-й раз за 7 дней',
      '<code>Ссылки:  </code> <a href="https://orbit.test/incidents/5">сбой</a> · <a href="https://orbit.test/journal">журнал</a>', '',
      '<b>Не проверяется из-за этого сбоя</b>', '<blockquote>• C1', '• C2</blockquote>',
      '#сбой #ru_1 #remnawave',
    ].join('\n'));
    expect(formatMessage('incident.open', open)).not.toMatch(/href|Ссылки/);
    expect(formatMessage('incident.open', open)).toContain('remnawave.node не работает'); // без названия виден идентификатор
    expect(esc('a<b>&"c')).toBe('a&lt;b&gt;&amp;&quot;c');
  });
  it('нагрузка сервера: что занято и процент; «Срочно» с отметкой', () => {
    const load = { ...open, object: 'resource:node-main:mem', message: 'занято 81%', level: 'warning' };
    expect(formatMessage('incident.open', load)).toMatch(/^<b>\[ОТКРЫТ\] ⚠️ Сервер node-main: мало памяти, занято 81%<\/b>/);
    expect(formatMessage('incident.open', load)).not.toContain('Причина');
    for (const kind of ['incident.open', 'incident.critical']) expect(formatMessage(kind, { ...load, level: 'critical' })).toMatch(/^<b>\[СРОЧНО\] 🔴 Сервер node-main: мало памяти, занято 81%<\/b>/);
  });
  it('закрытие: длительность; снятая проверка не выдаётся за восстановление', () => {
    const closed = { ...open, closed_at: '2026-03-04T06:11:00Z', duration_s: 3900 };
    expect(formatMessage('incident.close', closed)).toMatch(/^<b>\[ЗАКРЫТ\] ✅ remnawave\.node снова работает[^]*Начало[^]*Конец[^]*Длилось: *<\/code> <b>1 ч 5 мин/);
    expect(formatMessage('incident.close', { ...closed, reason: 'проверка снята' })).toMatch(/^<b>\[ЗАКРЫТ\] ⚪ remnawave\.node: сбой закрыт[^]*Почему: *<\/code> проверка снята/);
    expect([45, 180, 3900, 7200].map(formatDuration)).toEqual(['45 с', '3 мин', '1 ч 5 мин', '2 ч']);
  });
  it('применение: по стеку одна строка, файлы вместе', () => {
    const at = { server: 'main', stack: 'main-panel' };
    const t = formatMessage('config.applied', { steps: [{ ...at, summary: 'Записать новый файл a.yaml', file: 'a.yaml' }, { ...at, summary: 'Записать новый файл b.env', file: 'b.env' }, { ...at, summary: 'Запустить стек main-panel' }] });
    expect(t).toContain('<blockquote>• main-panel: файлы a.yaml, b.env; Запустить стек main-panel</blockquote>');
    expect(t).toContain('#конфигурация #main');
  });
  it('любое сообщение короче 4096 знаков, теги закрыты, данные не дают своей разметки', () => {
    const x = '<b>&"😀'.repeat(1500);
    const many = Array.from({ length: 50 }, (_, i) => `${i}${x}`);
    const p = {
      incident_id: 1, object: x, title: x, message: x, location: x, started_at: '2026-03-04T05:06:00Z', closed_at: '2026-03-04T05:07:00Z', duration_s: 60, reason: x, cause: { incident_id: 2, object: x, title: x },
      skipped: many.map((check_title) => ({ check_title })), server: x, level: x, error: x, file: x, bytes: 1, seconds: 1, files: many.map((name) => ({ name, same: false })), moved: many, regrant: many,
      module: x, image: x, current: x, tag: x, from: x, to: x, result: 'needs_restore', backup_id: 1, warnings: many, komodo: x, orbit: x, topic: x, steps: [],
    };
    const kinds = ['incident.open', 'incident.reopen', 'incident.close', 'incident.absorbed', 'incident.critical', 'config.applied', 'backup.failed', 'backup.no_external', 'backup.ok', 'backup.verify', 'backup.restore', 'update.available', 'update.refused', 'update.result', 'controller.update', 'export.failed', 'export.ok', 'test', 'other'];
    for (const [kind, over] of [...kinds.map((k) => [k, {}] as const), ['config.applied', { steps: many.flatMap((x) => [{ server: x, stack: x, summary: x }, { server: x, stack: x, summary: x, file: x }]) }] as const, ['controller.update', { steps: many.map((step) => ({ step, ok: false })) }] as const]) {
      const t = formatMessage(kind, { ...p, ...over }, 'orbit.test');
      const tags = [...t.matchAll(/<(\/?)([a-z-]+)[^>]*>/g)];
      const stack: string[] = [];
      for (const [, close, name] of tags) if (close) expect(stack.pop(), kind).toBe(name); else stack.push(name);
      expect(stack, kind).toEqual([]);
      expect([...new Set(tags.map((m) => m[2]))].filter((n) => !['b', 'code', 'a', 'blockquote', 'tg-time'].includes(n)), kind).toEqual([]);
      const visible = t.replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
      expect(visible.length, kind).toBeLessThanOrEqual(4096);
      expect(t, kind).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });
});

describe('очередь', () => {
  let dir: string;
  let db: Db;
  let fetchMock: ReturnType<typeof vi.fn>;
  let logs: string[];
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
    n = startNotifier({ db, config: { secretsDir: dir }, log: { warn: (o, m) => logs.push(JSON.stringify(o) + m) }, fetch: fetchMock as never });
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

  const thread = (i: number) => JSON.parse(String((fetchMock.mock.calls[i] as [string, RequestInit])[1].body)).message_thread_id;
  it('тема по виду сообщения, без своей темы общая, без общей чат', async () => {
    setSetting(db, 'telegram.topic_incidents', '11');
    setSetting(db, 'telegram.topic_backups', '12');
    setSetting(db, 'telegram.topic_updates', '13');
    const kinds = ['incident.close', 'backup.failed', 'update.available', 'controller.update', 'config.applied'];
    for (const k of kinds) enqueue(db, k, { started_at: '2026-03-04T05:00:00Z', steps: [] });
    for (let i = 0; i < kinds.length; i++) { await n.tick(); advance(1000); }
    expect(kinds.map((_, i) => thread(i))).toEqual([11, 12, 13, 13, 7]);
    setSetting(db, 'telegram.topic_updates', '');
    enqueue(db, 'update.result', {});
    await n.tick();
    advance(1000);
    setSetting(db, 'telegram.topic_id', '');
    enqueue(db, 'update.result', {});
    await n.tick();
    expect([thread(5), thread(6)]).toEqual([7, undefined]);
  });

  it.each([[400, 'Bad Request: message thread not found'], [406, 'TOPIC_CLOSED'], [400, 'Bad Request: TOPIC_DELETED']])('тема отклонена (%i %s): сообщение уходит в чат без темы, тема помечена до удачной отправки', async (code, description) => {
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: code, description }, code));
    await n.tick();
    expect([thread(0), thread(1)]).toEqual([7, undefined]);
    expect(rows()[0].sent_at).not.toBeNull();
    expect(failedTopics(db)).toEqual([7]);
    advance(1000);
    enqueue(db, 'test', {});
    await n.tick();
    expect(thread(2)).toBe(7);
    expect(failedTopics(db)).toEqual([]);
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

  describe('ответ на сообщение об открытии', () => {
    const inc = { incident_id: 1, object: 'server:n1', title: 'T', started_at: '2026-03-04T05:00:00Z' };
    const body = (i: number) => JSON.parse(String((fetchMock.mock.calls[i] as [string, RequestInit])[1].body)) as { chat_id: string; message_thread_id?: number; reply_parameters?: object };
    const sendAll = async (...kinds: string[]) => { for (const k of kinds) { enqueue(db, k, inc); await n.tick(); advance(1000); } };
    beforeEach(() => {
      db.prepare("INSERT INTO incidents (id, object, state, cause_check, title, started_at, opened_at) VALUES (1, 'server:n1', 'open', 'c', 'T', 'x', 'x')").run();
      let id = 100;
      fetchMock.mockImplementation(async () => json({ ok: true, result: { message_id: id++ } }));
    });
    it('закрытие отвечает на открытие, после повторного открытия на него', async () => {
      await sendAll('incident.open', 'incident.close', 'incident.reopen', 'incident.close');
      expect([0, 1, 2, 3].map((i) => body(i).reply_parameters)).toEqual([undefined, ...[100, 100, 102].map((message_id) => ({ message_id, allow_sending_without_reply: true }))]);
    });
    it('чат или тема сменились: обычное сообщение, без ответа', async () => {
      await sendAll('incident.open');
      setSetting(db, 'telegram.topic_incidents', '11');
      await sendAll('incident.close');
      setSetting(db, 'telegram.topic_incidents', '');
      setSetting(db, 'telegram.chat_id', '-1002');
      await sendAll('incident.close');
      expect([1, 2].map((i) => [body(i).chat_id, body(i).message_thread_id, body(i).reply_parameters])).toEqual([['-1001', 11, undefined], ['-1002', 7, undefined]]);
    });
    it('тему удалили до закрытия: без темы и без ответа; открытие без темы: ответ там же', async () => {
      await sendAll('incident.open');
      fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: 'Bad Request: message thread not found' }, 400));
      await sendAll('incident.close');
      expect(body(1).reply_parameters).toBeDefined();
      expect([body(2).message_thread_id, body(2).reply_parameters]).toEqual([undefined, undefined]);
      setSetting(db, 'telegram.topic_id', '');
      await sendAll('incident.reopen', 'incident.close');
      expect(body(4).reply_parameters).toMatchObject({ message_id: 102 });
    });
    it('открытие не дошло: закрытие приходит обычным сообщением', async () => {
      fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: 'x' }, 400));
      await sendAll('incident.open', 'incident.close');
      expect(body(1).reply_parameters).toBeUndefined();
    });
  });

  it('migrate_to_chat_id: обновляет чат и повторяет', async () => {
    enqueue(db, 'test', {});
    fetchMock.mockResolvedValueOnce(json({ ok: false, error_code: 400, description: 'group chat was upgraded', parameters: { migrate_to_chat_id: -100777 } }, 400));
    await n.tick();
    expect(getSetting(db, 'telegram.chat_id')).toBe('-100777');
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body)).chat_id).toBe('-100777');
    expect((db.prepare('SELECT diff FROM revisions ORDER BY id DESC LIMIT 1').get() as { diff: string }).diff).toContain('-100777');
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
    const komodo = komodoStub();
    app = await buildApp(config, db, komodo as never, undefined, { fetch: fetchMock, client: () => client } as never);
    const login = await loginCookie(app);
    cookie = login;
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
  it('темы: тест уходит в каждую, отклонённая названа и ничего не сохранено', async () => {
    const topics = { incidents: 11, backups: 12, updates: null };
    fetchMock.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok()).mockResolvedValueOnce(json({ ok: false, error_code: 400, description: 'Bad Request: message thread not found' }, 400));
    const bad = await put({ token: TOKEN, chat_id: '-1001', topics });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toContain('Тема «Бэкапы» не принята');
    expect(getSetting(db, 'telegram.chat_id')).toBeNull();
    expect(getSetting(db, 'telegram.topic_incidents')).toBeNull();
    fetchMock.mockClear();
    setSetting(db, 'telegram.topic_errors', '[12]');
    expect((await put({ token: TOKEN, chat_id: '-1001', topics })).statusCode).toBe(200);
    expect(fetchMock.mock.calls.map((c) => JSON.parse(String((c as [string, RequestInit])[1].body)).message_thread_id)).toEqual([undefined, 11, 12]);
    expect((await app.inject({ url: '/api/settings/notifications', headers: { cookie } })).json()).toMatchObject({ topic_id: null, topics, failed_topics: [] });
    expect((await put({ chat_id: '-1001', topics: { backups: 0 } })).statusCode).toBe(400);
  });
  it('успех: файл 600, секрет Komodo, настройки, токена нигде нет', async () => {
    expect((await put({ token: TOKEN, chat_id: '-1001', topic_id: 7 })).statusCode).toBe(200);
    expect(readFileSync(join(dir, 'telegram-bot-token'), 'utf8')).toBe(TOKEN);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'telegram-bot-token')).mode & 0o777).toBe(0o600);
    expect(client.createVariable).toHaveBeenCalledWith({ name: 'ORBIT_TELEGRAM_BOT_TOKEN', value: TOKEN, is_secret: true });
    const g = (await app.inject({ url: '/api/settings/notifications', headers: { cookie } })).json();
    expect(g).toEqual({ chat_id: '-1001', topic_id: 7, topics: { incidents: null, backups: null, updates: null }, failed_topics: [], token_set: true });
    expect(JSON.stringify([db.prepare('SELECT * FROM settings').all(), db.prepare('SELECT * FROM revisions').all()])).not.toContain(TOKEN);
    // без токена используется текущий
    expect((await put({ chat_id: '-1002' })).statusCode).toBe(200);
    expect(String((fetchMock.mock.calls[1] as [string])[0])).toContain(TOKEN);
  });
});
