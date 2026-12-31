import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { readChecks, runCheck } from '../firewall/check.ts';
import type { FirewallInfo } from '../firewall/observe.ts';
import { ctxFromDb } from '../incidents/routes.ts';
import { recordOrbit } from '../incidents/engine.ts';
import { loadModules } from '../modules/registry.ts';
import { emptyTopology } from '../topology/types.ts';
import { twoServers } from '../../test/topology-fixtures.ts';
import { monitorOnce, nextDelay, startMonitoring, type MonitorClient } from './scheduler.ts';
import { linksState, observedSpans } from './state.ts';
import { clearStatusCache, parseStatuses, probeMessage, setPointStatuses, statusesScript } from './statuses.ts';

const root = resolve(import.meta.dirname, '../../..');
const log = { warn: vi.fn(), error: vi.fn() };
let dir: string;
let db: Db;

const T = '2026-12-16T10:00:00Z';
const res = (success: boolean, n = 3, extra: object = {}) => Array.from({ length: n }, (_, i) => ({ success, timestamp: new Date(Date.parse(T) + i * 1000).toISOString(), ...extra }));
/** Вывод терминала: ESC-мусор вокруг, маркеры и JSON в одной строке. */
const out = (statuses: unknown) => ['\x1b[?2004h\x1b]0;root@p1: ~\x07ORBIT_STATUSES_BEGIN', `\x1b[32m${JSON.stringify(statuses)}\x1b[0m`, 'ORBIT_STATUSES_END', '__KOMODO_EXIT_CODE:0'].join('\r\n');
const stream = (statuses: unknown) => ({ lines: out(statuses).split('\r\n').slice(0, -1), exitCode: 0 as number | null });

const setApplied = (extra: object = {}) =>
  db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify({
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'p1', roles: ['monitoring'], address: '203.0.113.1' }, { id: 'p2', roles: ['monitoring'], address: '203.0.113.2' }],
    modules: {}, monitoring: { points: ['p1', 'p2'] }, ...extra,
  }));
const addCheck = (id: string, key: string, object = 'service:p1:x.y') =>
  db.prepare("INSERT INTO checks (id, source, object, depends, title, location, updated_at, gatus_key) VALUES (?, 'gatus', ?, '[]', 't', '', 'x', ?)").run(id, object, key);
const sig = (id: string, point: string) => (db.prepare('SELECT state FROM signals WHERE check_id = ? AND point = ?').get(id, point) as { state: string } | undefined)?.state;

const exec = vi.fn();
const listAlerts = vi.fn();
const listStacks = vi.fn();
const listServers = vi.fn();
const client = () => ({ executeTerminal: exec, listAlerts, listStacks, listServers, getVariable: vi.fn() }) as unknown as MonitorClient;
const opts = (over = {}) => ({ db, config: { secretsDir: dir, komodoUrl: 'https://komodo.test' }, registry: loadModules(join(root, 'modules')), log, makeClient: client, now: () => new Date(Date.parse(T) + 5000), ...over });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-mon-'));
  writeFileSync(join(dir, 'komodo-service.json'), JSON.stringify({ key: 'K', secret: 'S' }));
  db = openDb(':memory:');
  clearStatusCache();
  for (const m of [exec, listAlerts, listStacks, listServers, log.warn, log.error]) m.mockReset();
  listAlerts.mockResolvedValue({ alerts: [], next_page: null });
  listStacks.mockResolvedValue([]);
  listServers.mockResolvedValue([{ id: '1', name: 'p1', info: { state: 'Ok' } }]);
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('когда Orbit наблюдал за объектом', () => {
  const run = (minute: number) => monitorOnce(opts({ now: () => new Date(Date.parse(T) + minute * 60_000) }));
  const at = (minute: number) => new Date(Date.parse(T) + minute * 60_000).toISOString();
  const spans = (object: string) => observedSpans(db).filter((s) => s.object === object).map(({ since, until }) => [since, until]);
  beforeEach(() => { setApplied({ servers: [{ id: 'p1', roles: [], address: '203.0.113.1' }], monitoring: {} }); });

  it('подряд идущие опросы это один отрезок, после перерыва начинается новый', async () => {
    for (const m of [0, 1, 2, 30]) await run(m);
    expect(spans('server:p1')).toEqual([[at(0), at(2)], [at(30), at(30)]]);
  });
  it('Komodo не ответил: наблюдения за сервером нет', async () => {
    listAlerts.mockRejectedValue(new Error('нет связи'));
    await run(0);
    expect(spans('server:p1')).toEqual([]);
  });
  it('сервер отключён в Komodo, пропал или его состояние неизвестно: наблюдения нет; не отвечает: есть', async () => {
    const list = (state?: string) => listServers.mockResolvedValue(state === undefined ? [] : [{ id: '1', name: 'p1', info: { state } }]);
    for (const state of ['Disabled', 'Странное', undefined]) { list(state); await run(0); }
    listServers.mockRejectedValue(new Error('нет связи'));
    await run(1);
    expect(spans('server:p1')).toEqual([]);
    list('NotOk');
    listServers.mockClear();
    await run(2);
    expect(spans('server:p1')).toEqual([[at(2), at(2)]]);
    expect(listServers).toHaveBeenCalledTimes(1);
  });
  it('о сервисе ничего не известно: день его сервера не считается проверенным', async () => {
    db.prepare("INSERT INTO checks (id, source, object, title, updated_at) VALUES ('x', 'gatus', 'service:p1:x.y', 't', ?)").run(at(0));
    await run(0);
    expect(spans('server:p1')).toEqual([]);
    expect(spans('service:p1:x.y')).toEqual([]);
  });
  it('интервал увеличен после перерыва: продлевается только последний отрезок', async () => {
    for (const m of [0, 1, 30, 31]) await run(m);
    db.prepare("UPDATE drafts SET body = json_set(body, '$.monitoring.interval_seconds', 3600) WHERE id = 'applied'").run();
    await run(60);
    expect(spans('server:p1')).toEqual([[at(0), at(1)], [at(30), at(60)]]);
  });
  it('отрезки старше 15 дней удаляются', async () => {
    await run(0);
    await run(16 * 1440);
    expect(spans('server:p1')).toEqual([[at(16 * 1440), at(16 * 1440)]]);
  });
});

describe('разбор statuses', () => {
  it('ESC-последовательности и \\r не мешают, JSON берётся между маркерами', () => {
    const st = [{ key: 'g_a', results: res(true, 1) }];
    expect(parseStatuses(stream(st).lines)).toEqual(st);
  });
  it('нет маркеров, битый JSON или не массив: null', () => {
    expect(parseStatuses(['мусор'])).toBeNull();
    expect(parseStatuses(['ORBIT_STATUSES_BEGIN', '{oops', 'ORBIT_STATUSES_END'])).toBeNull();
    expect(parseStatuses(['ORBIT_STATUSES_BEGIN', '{}', 'ORBIT_STATUSES_END'])).toBeNull();
  });
  it('скрипт читает loopback порта Gatus; сообщение пробы из errors и условий', () => {
    expect(statusesScript(8081)).toContain("curl -fs --max-time 10 'http://127.0.0.1:8081/api/v1/endpoints/statuses?pageSize=20'");
    expect(probeMessage({ key: 'k', results: [{ success: false, errors: ['timeout'], conditionResults: [{ condition: '[STATUS] == 200', success: false }, { condition: 'x', success: true }] }] })).toBe('timeout; условие не выполнено: [STATUS] == 200');
    expect(probeMessage({ key: 'k', results: res(true, 1) })).toBe('');
  });
  it('сбой пробы: вместо условия её собственный текст, целиком; без текста остаётся условие', () => {
    const status = { condition: '[BODY].l1.c2.status (fail) == any(ok, skipped)', success: false };
    const msg = (text: string, success = false) => probeMessage({ key: 'k', results: [{ success, conditionResults: [{ condition: '[STATUS] (200) == 200', success: true }, status, { condition: `[BODY].l1.c2.message${text} != -`, success: true }] }] });
    const reason = `vless: тайм-аут 15 с. ${'Адрес точки частный. '.repeat(20)}Добавьте правило {"ip":["10.10.0.22/32"]} (ключ finalRules).`;
    expect(msg(` (${reason})`)).toBe(reason);
    expect(msg(` (${reason})`, true)).toBe('');
    expect(msg(' (INVALID)')).toBe(`условие не выполнено: ${status.condition}`);
  });
});

describe('цикл мониторинга', () => {
  it('тревоги читаются последними: закрытая, пока читали серверы, в сверку не попадает', async () => {
    setApplied({ monitoring: {} });
    const alert = { _id: { $oid: 'm' }, ts: Date.parse(T), resolved: false, level: 'WARNING', data: { type: 'ServerMem', data: { name: 'p1', used_gb: 81, total_gb: 100 } } };
    listAlerts.mockResolvedValue({ alerts: [alert], next_page: null });
    listServers.mockImplementation(async () => { listAlerts.mockResolvedValue({ alerts: [], next_page: null }); return []; });
    await monitorOnce(opts());
    expect(db.prepare('SELECT state FROM incidents').all()).toEqual([]);
  });
  it('недоступная точка даёт unknown и не останавливает другую; команда идёт в свой терминал', async () => {
    setApplied();
    addCheck('svc.a', 'g_a');
    exec.mockImplementation(async (server: string) => {
      if (server === 'p2') throw new Error('periphery недоступен');
      return stream([{ key: 'g_a', results: res(false) }]);
    });
    await monitorOnce(opts());
    expect(sig('svc.a', 'p1')).toBe('fail');
    expect(sig('svc.a', 'p2')).toBe('unknown');
    expect(exec.mock.calls.map((c) => c[2])).toEqual(['orbit-monitor', 'orbit-monitor']);
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ point: 'p2' }), expect.any(String));
  });
  it('код выхода не получен или не-ноль: точка unknown', async () => {
    setApplied();
    addCheck('svc.a', 'g_a');
    exec.mockResolvedValue({ lines: [], exitCode: null });
    await monitorOnce(opts());
    expect(sig('svc.a', 'p1')).toBe('unknown');
  });
  it('ListAlerts читается постранично, ListStacks сверяется', async () => {
    setApplied();
    exec.mockResolvedValue(stream([]));
    listAlerts.mockResolvedValueOnce({ alerts: [{ resolved: false, ts: Date.parse(T), data: { type: 'ServerUnreachable', data: { name: 'p1' } } }], next_page: 1 }).mockResolvedValueOnce({ alerts: [], next_page: null });
    await monitorOnce(opts());
    expect(listAlerts.mock.calls).toEqual([[{ resolved: false }, 0], [{ resolved: false }, 1]]);
    expect(sig('komodo.server.p1', '')).toBe('fail');
    expect(listStacks).toHaveBeenCalledOnce();
  });
  it('Komodo недоступен: сигналы server/resource становятся unknown', async () => {
    setApplied();
    exec.mockResolvedValue(stream([]));
    db.prepare("INSERT INTO checks (id, source, object, depends, title, location, updated_at) VALUES ('komodo.server.p1', 'komodo', 'server:p1', '[]', 't', '', 'x')").run();
    listAlerts.mockRejectedValue(new Error('500'));
    listStacks.mockRejectedValue(new Error('500'));
    await monitorOnce(opts());
    expect(sig('komodo.server.p1', '')).toBe('unknown');
  });
  it('без applied-топологии или без ключа цикл ничего не делает', async () => {
    await monitorOnce(opts());
    setApplied();
    rmSync(join(dir, 'komodo-service.json'));
    await monitorOnce(opts());
    expect(exec).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
  });
  it('следующий цикл не начинается, пока идёт предыдущий', async () => {
    vi.useFakeTimers();
    setApplied();
    const pending: ((v: unknown) => void)[] = [];
    exec.mockImplementation(() => new Promise((r) => pending.push(r)));
    const m = startMonitoring(opts({ firstRunMs: 0, intervalMs: 1000 }));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exec).toHaveBeenCalledTimes(2); // p1 и p2 первого цикла; второй цикл не стартовал
    pending.forEach((r) => r(stream([])));
    await vi.advanceTimersByTimeAsync(0);
    exec.mockResolvedValue(stream([]));
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(exec.mock.calls.length).toBeGreaterThan(2));
    m.stop();
  });
});

describe('шаг планировщика', () => {
  it('шаг от старта цикла; цикл длиннее интервала даёт нулевую паузу', () => {
    expect(nextDelay(0, 1000, 600)).toBe(400);
    expect(nextDelay(0, 1000, 1500)).toBe(0);
  });
});

describe('хук checks', () => {
  let mods: string;
  beforeEach(() => {
    mods = mkdtempSync(join(tmpdir(), 'orbit-mon-mods-'));
    cpSync(join(root, 'server/test/fixtures/modules/test-dummy'), join(mods, 'test-dummy'), { recursive: true });
    cpSync(join(root, 'server/test/fixtures/hooks/checks-ok.ts'), join(mods, 'test-dummy/hooks/checks.ts'));
    writeFileSync(join(mods, 'package.json'), '{"type":"module"}');
    const f = join(mods, 'test-dummy/module.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('  health: hooks/health.ts', '  health: hooks/health.ts\n  checks: hooks/checks.ts'));
    setApplied({ servers: [{ id: 'p1', roles: ['monitoring', 'dummy-web'], address: '203.0.113.1' }], modules: { 'test-dummy': {} }, domains: { dummy: 'd.example.com' }, monitoring: { points: ['p1'] } });
    exec.mockResolvedValue(stream([]));
  });
  afterEach(() => rmSync(mods, { recursive: true, force: true }));

  it('сигналы хука записываются как сигналы Orbit', async () => {
    await monitorOnce(opts({ registry: loadModules(mods), loadSecrets: async () => ({ DUMMY_TOKEN: 'x' }) }));
    expect(db.prepare("SELECT source, object FROM checks WHERE id = 'c3.l1'").get()).toMatchObject({ source: 'orbit', object: 'link:l1' });
    expect(sig('c3.l1', '')).toBe('unknown'); // порог 2 успехов ещё не набран
    await monitorOnce(opts({ registry: loadModules(mods), loadSecrets: async () => ({ DUMMY_TOKEN: 'x' }) }));
    expect(sig('c3.l1', '')).toBe('ok');
  });
  it('проверка, о которой полный успешный цикл хуков не сообщил, удаляется; при сбое хука остаётся (смена протокола связи)', async () => {
    const run = (secrets: Record<string, string>) => monitorOnce(opts({ registry: loadModules(mods), loadSecrets: async () => secrets }));
    db.prepare("INSERT INTO checks (id, source, object, depends, title, location, updated_at) VALUES ('c3.gone', 'orbit', 'link:l1', '[]', 'старая', '', 'x')").run();
    await run({ DUMMY_TOKEN: '#########' }); // хук пропущен: цикл неполный
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE id = 'c3.gone'").get()).toEqual({ n: 1 });
    await run({ DUMMY_TOKEN: 'x' });
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE id = 'c3.gone'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE id = 'c3.l1'").get()).toEqual({ n: 1 });
  });
  const hookOut = (status: string, ok: boolean) =>
    writeFileSync(join(mods, 'test-dummy/hooks/checks.ts'), `console.log(JSON.stringify({ status: '${status}', message: 'm', checks: { signals: [{ id: 'c3.l1', object: 'link:l1', title: 'C3', ok: ${ok}, message: 'x' }] } }));`);
  const run2 = () => monitorOnce(opts({ registry: loadModules(mods), loadSecrets: async () => ({ DUMMY_TOKEN: 'x' }) }));
  const gone = () => db.prepare("INSERT OR IGNORE INTO checks (id, source, object, depends, title, location, updated_at) VALUES ('c3.gone', 'orbit', 'link:l1', '[]', 'старая', '', 'x')").run();
  const count = (id: string) => db.prepare('SELECT count(*) AS n FROM checks WHERE id = ?').get(id);
  it('чистка: инцидент, который держит снятая проверка, закрывается «проверка снята», затем проверка удаляется', async () => {
    recordOrbit(db, ctxFromDb(db, loadModules(mods), new Date()), { id: 'c3.gone', object: 'link:l1', title: 'старая', ok: false, message: 'x', failure: 1 });
    expect(db.prepare("SELECT state FROM incidents").all()).toEqual([{ state: 'open' }]);
    await run2();
    expect(db.prepare("SELECT state FROM incidents").all()).toEqual([{ state: 'closed' }]);
    expect(JSON.parse((db.prepare("SELECT payload FROM notify_queue WHERE kind = 'incident.close'").get() as { payload: string }).payload)).toMatchObject({ reason: 'проверка снята' });
    expect(count('c3.gone')).toEqual({ n: 0 });
  });
  it('хук со status fail (панель недоступна): чистки нет, сигнал отказа записан', async () => {
    gone(); hookOut('fail', false);
    await run2();
    expect(count('c3.gone')).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM signals WHERE check_id = 'c3.l1'").get()).toEqual({ n: 1 });
  });
  it('сигнал ok:false при полном ответе: чистка идёт, сигнал в отказе остаётся', async () => {
    gone(); hookOut('ok', false);
    await run2();
    expect(count('c3.gone')).toEqual({ n: 0 });
    expect(count('c3.l1')).toEqual({ n: 1 });
  });
  it('хук не выполняется: прежнее «ок» держится один-два прохода, старше 10 интервалов становится unknown', async () => {
    const run = (min: number) => monitorOnce(opts({ registry: loadModules(mods), loadSecrets: async () => ({ DUMMY_TOKEN: 'x' }), now: () => new Date(Date.parse(T) + min * 60_000) }));
    await run(0);
    await run(1);
    expect(sig('c3.l1', '')).toBe('ok');
    writeFileSync(join(mods, 'test-dummy/hooks/checks.ts'), 'process.exit(1);');
    await run(2);
    expect(sig('c3.l1', '')).toBe('ok');
    await run(12);
    expect(sig('c3.l1', '')).toBe('unknown');
    expect(db.prepare('SELECT count(*) AS n FROM incidents').get()).toEqual({ n: 0 });
  });
  it('без ключа служебного пользователя прежние «ок» становятся unknown, отказ и его инцидент остаются', async () => {
    const reg = loadModules(mods);
    const s = (id: string, ok: boolean) => recordOrbit(db, ctxFromDb(db, reg, new Date()), { id, object: `server:${id}`, title: id, ok, message: 'x', failure: 1, success: 1 });
    s('o.ok', true);
    s('o.fail', false);
    rmSync(join(dir, 'komodo-service.json'));
    await monitorOnce(opts({ registry: reg }));
    expect([sig('o.ok', ''), sig('o.fail', '')]).toEqual(['unknown', 'fail']);
    expect(db.prepare('SELECT state FROM incidents').all()).toEqual([{ state: 'open' }]);
  });
  it('секрет роли маской (служебный пользователь): хук пропускается, ложного отказа нет', async () => {
    await monitorOnce(opts({ registry: loadModules(mods), loadSecrets: async () => ({ DUMMY_TOKEN: '#########' }) }));
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE id = 'c3.l1'").get()).toEqual({ n: 0 });
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('маска'));
  });
});

describe('хук checks без файла секретов', () => {
  it('сигналы роли становятся unknown, открытый инцидент остаётся, пустой message получает текст', async () => {
    const mods = mkdtempSync(join(tmpdir(), 'orbit-mon-mods-'));
    cpSync(join(root, 'server/test/fixtures/modules/test-dummy'), join(mods, 'test-dummy'), { recursive: true });
    cpSync(join(root, 'server/test/fixtures/hooks/checks-ok.ts'), join(mods, 'test-dummy/hooks/checks.ts'));
    writeFileSync(join(mods, 'package.json'), '{"type":"module"}');
    const f = join(mods, 'test-dummy/module.yaml');
    writeFileSync(f, readFileSync(f, 'utf8').replace('  health: hooks/health.ts', '  health: hooks/health.ts\n  checks: hooks/checks.ts'));
    setApplied({ servers: [{ id: 'p1', roles: ['monitoring', 'dummy-web'], address: '203.0.113.1' }], modules: { 'test-dummy': {} }, domains: { dummy: 'd.example.com' }, monitoring: { points: ['p1'] } });
    exec.mockResolvedValue(stream([]));
    const reg = loadModules(mods);
    const object = 'service:p1:test-dummy.dummy-web';
    // сигнал в fail с пустым message: текст подставляется по умолчанию, инцидент открывается
    const ctx = ctxFromDb(db, reg, new Date());
    recordOrbit(db, ctx, { id: 'dummy.api', object, title: 'API', ok: false, message: '', failure: 1 });
    expect(sig('dummy.api', '')).toBe('fail');
    expect(db.prepare("SELECT message FROM signals WHERE check_id = 'dummy.api'").get()).toMatchObject({ message: expect.stringMatching(/.+/) });
    expect(db.prepare("SELECT count(*) AS n FROM incidents WHERE state = 'open'").get()).toEqual({ n: 1 });
    // файла секретов нет (dataDir пуст): хук не запускается, сигнал unknown, инцидент жив
    await monitorOnce(opts({ registry: reg }));
    expect(sig('dummy.api', '')).toBe('unknown');
    expect(db.prepare("SELECT message FROM signals WHERE check_id = 'dummy.api'").get()).toMatchObject({ message: expect.stringContaining('примените план') });
    expect(db.prepare("SELECT count(*) AS n FROM incidents WHERE state = 'open'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE id = 'c3.l1'").get()).toEqual({ n: 0 });
    // сигнал снова ok (пороги по умолчанию) закрывает инцидент
    for (let i = 0; i < 5; i++) recordOrbit(db, ctxFromDb(db, reg, new Date()), { id: 'dummy.api', object, title: 'API', ok: true, message: 'ok' });
    expect(db.prepare("SELECT count(*) AS n FROM incidents WHERE state = 'open'").get()).toEqual({ n: 0 });
    rmSync(mods, { recursive: true, force: true });
  });
});

describe('состояние связей', () => {
  it('c1/c2 по точкам с сообщением пробы; родитель с инцидентом даёт skipped', () => {
    const ctx = { now: new Date(T), points: ['p1', 'p2'], defaults: { interval_s: 60, failure: 3, success: 2 } };
    addCheck('cascade.l1.c2', 'cascade_l1-c2', 'link:l1');
    setPointStatuses('p1', [{ key: 'cascade_l1-c2', results: [{ success: false, errors: ['x'] }] }], ctx.now.getTime());
    const s = (p: string, st: string) => db.prepare("INSERT INTO signals (check_id, point, state, changed_at) VALUES ('cascade.l1.c2', ?, ?, 'z')").run(p, st);
    s('p1', 'fail');
    expect(linksState(db, ctx)).toEqual([{ link: 'l1', checks: [{ kind: 'c2', check_id: 'cascade.l1.c2', title: 't', points: [
      { point: 'p1', state: 'fail', message: 'x', at: 'z' }, { point: 'p2', state: 'unknown', message: '', at: null }] }] }]);
    db.prepare("UPDATE checks SET depends = '[\"server:n1\"]'").run();
    db.prepare("INSERT INTO incidents (object, state, cause_check, title, started_at, opened_at) VALUES ('server:n1', 'open', 'c', 't', 'x', 'x')").run();
    expect(linksState(db, ctx)[0].checks[0].points[0].state).toBe('skipped');
  });

  it('пропущенная C2 показывает причину от хука, пока хук её называет', async () => {
    const mods = mkdtempSync(join(tmpdir(), 'orbit-mon-mods-'));
    try {
      cpSync(join(root, 'server/test/fixtures/modules/test-dummy'), join(mods, 'test-dummy'), { recursive: true });
      writeFileSync(join(mods, 'package.json'), '{"type":"module"}');
      const f = join(mods, 'test-dummy/module.yaml');
      writeFileSync(f, readFileSync(f, 'utf8').replace('  health: hooks/health.ts', '  health: hooks/health.ts\n  checks: hooks/checks.ts'));
      setApplied({ servers: [{ id: 'p1', roles: ['monitoring', 'dummy-web'], address: '203.0.113.1' }], modules: { 'test-dummy': {} }, domains: { dummy: 'd.example.com' }, monitoring: { points: ['p1'] } });
      exec.mockResolvedValue(stream([]));
      addCheck('cascade.l1.c2', 'cascade_l1-c2', 'link:l1');
      const message = async (probe_skipped: object[]) => {
        writeFileSync(join(mods, 'test-dummy/hooks/checks.ts'), `console.log(JSON.stringify(${JSON.stringify({ status: 'ok', checks: { signals: [], probe_skipped } })}));`);
        const reg = loadModules(mods);
        await monitorOnce(opts({ registry: reg, loadSecrets: async () => ({ DUMMY_TOKEN: 'x' }) }));
        return linksState(db, ctxFromDb(db, reg, new Date()))[0].checks.find((c) => c.kind === 'c2')!.points[0].message;
      };
      expect(await message([{ link: 'l1', reason: 'нет пользователя' }])).toBe('нет пользователя');
      expect(await message([])).toBe('');
    } finally { rmSync(mods, { recursive: true, force: true }); }
  });

  it('точки берутся из checks.points: проверки на p2 нет, значит и строки p2 нет', () => {
    const ctx = { now: new Date(T), points: ['p1', 'p2'], defaults: { interval_s: 60, failure: 3, success: 2 } };
    addCheck('cascade.l1.c2', 'cascade_l1-c2', 'link:l1');
    db.prepare("UPDATE checks SET points = '[\"p1\"]'").run();
    expect(linksState(db, ctx)[0].checks[0].points.map((x) => x.point)).toEqual(['p1']);
  });
});

describe('проверка снаружи для экрана Файрвол', () => {
  const info = (): FirewallInfo => ({ state: { enabled: true, rules: [], default_incoming: 'deny', default_outgoing: 'allow', ipv6: true } as never, error: null, desired: [{ port: 22, proto: 'tcp', from: '198.51.100.7', tag: 'ssh' }], warnings: [], drift: [], skip: null });
  const deps = (t = twoServers()) => ({ db, client: { executeTerminal: exec } as never, registry: loadModules(join(root, 'modules')), topology: t, now: () => new Date(Date.parse(T) + 60_000) });

  it('порт из statuses точки: успех [CONNECTED] == false = закрыт, check.sh не запускается', async () => {
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    addCheck('outside.sub.22-tcp', 'outside_sub-22-tcp', 'server:sub');
    setPointStatuses('main', [{ key: 'outside_sub-22-tcp', results: res(true) }]);
    await runCheck(deps(t), { sub: info() });
    expect(exec).not.toHaveBeenCalled();
    expect(readChecks(db).sub).toMatchObject({ status: 'done', from_server: 'main', results: [{ port: 22, expect: 'closed', result: 'closed' }] });
    setPointStatuses('main', [{ key: 'outside_sub-22-tcp', results: res(false) }]);
    await runCheck(deps(t), { sub: info() });
    expect(readChecks(db).sub.results[0].result).toBe('open');
  });
  it('at = время результата Gatus; результаты старше начала firewall.apply игнорируются (запасной путь)', async () => {
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    addCheck('outside.sub.22-tcp', 'outside_sub-22-tcp', 'server:sub');
    setPointStatuses('main', [{ key: 'outside_sub-22-tcp', results: res(true) }]);
    await runCheck(deps(t), { sub: info() });
    expect(readChecks(db).sub.at).toBe(new Date(Date.parse(T) + 2000).toISOString());
    db.prepare("INSERT INTO firewall_apply (server, started_at) VALUES ('sub', ?)").run(new Date(Date.parse(T) + 30_000).toISOString());
    exec.mockResolvedValue({ lines: ['203.0.113.12 22 tcp open'], exitCode: 0 });
    await runCheck(deps(t), { sub: info() });
    expect(exec).toHaveBeenCalledOnce();
    expect(readChecks(db).sub.results[0].result).toBe('open');
  });
  it('нет statuses (или устарели): запасной путь check.sh', async () => {
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    addCheck('outside.sub.22-tcp', 'outside_sub-22-tcp', 'server:sub');
    exec.mockResolvedValue({ lines: ['203.0.113.12 22 tcp closed'], exitCode: 0 });
    await runCheck(deps(t), { sub: info() });
    expect(exec).toHaveBeenCalledOnce();
    expect(readChecks(db).sub.results[0]).toMatchObject({ port: 22, result: 'closed' });
  });
  it('точка на самом проверяемом сервере не считается «снаружи»', async () => {
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    addCheck('outside.sub.22-tcp', 'outside_sub-22-tcp', 'server:sub');
    setPointStatuses('sub', [{ key: 'outside_sub-22-tcp', results: res(true) }]);
    exec.mockResolvedValue({ lines: ['203.0.113.12 22 tcp open'], exitCode: 0 });
    await runCheck(deps(t), { sub: info() });
    expect(readChecks(db).sub.results[0].result).toBe('open');
  });
});

describe('probeSkipped', () => {
  it('успех с подставленным skipped -> пропущено; ok и отказ -> нет', async () => {
    const { probeSkipped } = await import('./statuses.ts');
    const st = (success: boolean, v: string) => ({ key: 'k', results: [{ success, conditionResults: [{ condition: `[BODY].link-1.c2.status (${v}) == any(ok, skipped)`, success }] }] });
    expect(probeSkipped(st(true, 'skipped'))).toBe(true);
    expect(probeSkipped(st(true, 'ok'))).toBe(false);
    expect(probeSkipped(st(false, 'fail'))).toBe(false);
    expect(probeSkipped(undefined)).toBe(false);
  });
});
