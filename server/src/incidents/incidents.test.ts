import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { komodoDedupKey, pruneOrbit, reconcileGatus, reconcileKomodo, recordGatus, recordKomodo, recordOrbit, tick, monitoringState, type Ctx } from './engine.ts';
import { resolve } from 'node:path';
import { loadModules } from '../modules/registry.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { isPathTraversal } from './path-guard.ts';
import { ctxFromDb, maskHookUrl, parseLoose, registerIncidents, setHookSecret } from './routes.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));

let db: Db;
const T0 = Date.parse('2026-12-16T10:00:00Z');
const at = (min: number, sec = 0): Ctx => ({ now: new Date(T0 + min * 60_000 + sec * 1000), points: ['p1', 'p2'], defaults: { interval_s: 60, failure: 3, success: 2 } });
const check = (id: string, source: string, object: string, depends: string[] = [], extra = '') =>
  db.prepare(`INSERT INTO checks (id, source, object, depends, title, location, updated_at, gatus_key) VALUES (?, ?, ?, ?, ?, 'loc', 'x', ?)`)
    .run(id, source, object, JSON.stringify(depends), `t-${id}`, extra || null);
const incidents = () => db.prepare('SELECT * FROM incidents ORDER BY id').all() as { id: number; state: string; object: string; reopen_count: number; parent_id: number | null; started_at: string; closed_at: string | null }[];
const queue = () => (db.prepare('SELECT kind, payload FROM notify_queue ORDER BY id').all() as { kind: string; payload: string }[]).map((q) => ({ kind: q.kind, ...JSON.parse(q.payload) }));
const gatus = (c: Ctx, id: string, state: 'TRIGGERED' | 'RESOLVED', point = 'p1') => recordGatus(db, c, { point, group: 'g', name: 'n', state, id });
const down = (c: Ctx, name: string, resolved: boolean, ts = c.now.getTime()) =>
  recordKomodo(db, c, { _id: { $oid: `${name}${ts}` }, ts, resolved, data: { type: 'ServerUnreachable', data: { name } } });

beforeEach(() => {
  db = openDb(':memory:');
  check('svc.a', 'gatus', 'service:n1:app.web', ['server:n1']);
  check('svc.b', 'gatus', 'service:n1:app.db', ['server:n1']);
  check('link.1', 'gatus', 'link:l1', ['server:n1']);
});

describe('проба и точка', () => {
  const stackDown = (c: Ctx, server: string, stack: string, to: string) =>
    recordKomodo(db, c, { _id: { $oid: `${stack}${to}` }, ts: c.now.getTime(), resolved: to === 'running', data: { type: 'StackStateChange', data: { name: stack, server_name: server, from: 'running', to } } });

  it('остановлена проба ноды-входа: один инцидент (стек пробы), C1 поглощён', () => {
    check('c1.l1', 'gatus', 'link:l1', ['server:n1', 'service:n1:mg.cascade-probe']);
    const c = { ...at(0), stackObject: (s: string, n: string) => (n === 'n1-cascade-probe' ? `service:${s}:mg.cascade-probe` : null) };
    for (const p of ['p1', 'p2']) gatus(c, 'c1.l1', 'TRIGGERED', p);
    stackDown({ ...c, now: new Date(T0 + 60_000) }, 'n1', 'n1-cascade-probe', 'stopped');
    expect(incidents().map((i) => [i.object, i.state])).toEqual([['link:l1', 'absorbed'], ['service:n1:mg.cascade-probe', 'open']]);
  });

  it('стек удаляет или меняет идущее применение: его остановка не инцидент, остановка соседа и после конца применения инцидент', () => {
    const c = { ...at(0), stackObject: (s: string, n: string) => `service:${s}:mg.${n}` };
    db.prepare("INSERT INTO procedures (id, kind, status, started_at, author, details) VALUES (1, 'apply', 'running', '', 'a', ?)").run(JSON.stringify({ plan: { steps: [{ id: 'n1-old:stack.remove' }, { id: 'n1-ingress:ingress.switch' }] } }));
    stackDown(c, 'n1', 'n1-old', 'down');
    stackDown(c, 'n1', 'n1-ingress', 'down');
    expect(incidents()).toEqual([]);
    stackDown(c, 'n1', 'n1-web', 'down');
    db.prepare("UPDATE procedures SET status = 'failed'").run();
    stackDown({ ...c, now: new Date(T0 + 60_000) }, 'n1', 'n1-old', 'dead');
    expect(incidents().map((i) => i.object)).toEqual(['service:n1:mg.n1-web', 'service:n1:mg.n1-old']);
  });

  it('остановлен Gatus точки: её проверки исключены из кворума, отказ на другой точке открывает инцидент', () => {
    const c = { ...at(0), pointStacks: { p1: 'service:p1:mg.monitoring' }, stackObject: (s: string, n: string) => (n === 'p1-monitoring' ? `service:${s}:mg.monitoring` : null) };
    stackDown(c, 'p1', 'p1-monitoring', 'stopped');
    gatus(c, 'svc.a', 'TRIGGERED', 'p2');
    expect(incidents().map((i) => i.object)).toEqual(['service:p1:mg.monitoring', 'service:n1:app.web']);
  });

  it('точка, чьи statuses не прочитались, исключена из кворума; её сигналы unknown', () => {
    reconcileGatus(db, at(0), 'p1', null);
    gatus(at(0), 'svc.a', 'TRIGGERED', 'p2');
    expect(incidents().map((i) => i.object)).toEqual(['service:n1:app.web']);
    expect((db.prepare("SELECT state FROM signals WHERE check_id = 'svc.a' AND point = 'p1'").get() as { state: string }).state).toBe('unknown');
    // точка снова читается: кворум по обеим (p1 пока unknown, инцидент остаётся открытым по p2)
    reconcileGatus(db, at(1), 'p1', []);
    expect(db.prepare('SELECT readable FROM point_status WHERE point = ?').get('p1')).toEqual({ readable: 1 });
  });
});

describe('кворум по точкам проверки (checks.points)', () => {
  it('проверка есть только на p1: отказ на ней открывает инцидент; без списка точек нужен отказ на обеих', () => {
    check('c2.only', 'gatus', 'link:l2', []);
    db.prepare("UPDATE checks SET points = '[\"p1\"]' WHERE id = 'c2.only'").run();
    gatus(at(0), 'c2.only', 'TRIGGERED', 'p1');
    gatus(at(0), 'svc.a', 'TRIGGERED', 'p1');
    expect(incidents().map((i) => i.object)).toEqual(['link:l2']);
  });
});

/** n результатов-отказов, последний в момент at(min). */
const fresh = (min: number, n: number) => Array.from({ length: n }, (_, i) => ({ success: false, timestamp: new Date(T0 + min * 60_000 - (n - 1 - i) * 1000).toISOString() }));

describe('остановлен сервер', () => {
  it('цепочка из трёх уровней закрывается целиком', () => {
    check('site.1', 'gatus', 'service:n1:app.site', ['service:n1:app.web']);
    for (const id of ['site.1', 'svc.a']) for (const p of ['p1', 'p2']) gatus(at(0), id, 'TRIGGERED', p);
    down(at(1), 'n1', false);
    expect(incidents().map((i) => i.state)).toEqual(['absorbed', 'absorbed', 'open']);
    down(at(5), 'n1', true);
    expect(incidents().map((i) => i.state)).toEqual(['closed', 'closed', 'closed']);
  });

  it('сверка по старым результатам не открывает инцидент, по свежим открывает', () => {
    db.prepare("UPDATE checks SET gatus_key = 'g_a' WHERE id = 'svc.a'").run();
    down(at(0), 'n1', false);
    for (const p of ['p1', 'p2']) gatus(at(1), 'svc.a', 'TRIGGERED', p);
    down(at(30), 'n1', true);
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(31), p, [{ key: 'g_a', results: fresh(20, 3) }]);
    expect(incidents()).toHaveLength(1);
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(32), p, [{ key: 'g_a', results: [...fresh(20, 3), ...fresh(31, 3)] }]);
    expect(incidents()).toHaveLength(2);
    expect(incidents()[1].started_at).toBe(fresh(31, 3)[0].timestamp);
  });

  it('сверка Komodo по состояниям стеков, старая запись каталога переписывается', () => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify({ servers: [{ id: 'node2', roles: ['node'] }], links: [], modules: { remnawave: {} } }));
    check('komodo.stack.node2-node', 'komodo', 'service:node2:node2-node', ['server:node2']);
    const c = { ...ctxFromDb(db, registry, new Date(T0)) };
    reconcileKomodo(db, c, [], [{ server: 'node2', stack: 'node2-node', state: 'deploying' }]);
    expect(incidents()).toHaveLength(0);
    reconcileKomodo(db, c, [], [{ server: 'node2', stack: 'node2-node', state: 'stopped' }]);
    expect(incidents().map((i) => i.object)).toEqual(['service:node2:remnawave.node']);
    reconcileKomodo(db, c, [], [{ server: 'node2', stack: 'node2-node', state: 'running' }]);
    expect(incidents()[0].state).toBe('closed');
    // стек, которого нет в топологии: старая запись удаляется
    check('komodo.stack.gone-x', 'komodo', 'service:gone:gone-x', ['server:gone']);
    reconcileKomodo(db, c, [], [{ server: 'gone', stack: 'gone-x', state: 'stopped' }]);
    expect(db.prepare("SELECT 1 FROM checks WHERE id = 'komodo.stack.gone-x'").get()).toBeUndefined();
  });

  it('один инцидент, зависимые skipped, закрытие с duration', () => {
    down(at(0), 'n1', false);
    for (const id of ['svc.a', 'svc.b', 'link.1']) for (const p of ['p1', 'p2']) gatus(at(1), id, 'TRIGGERED', p);
    const inc = incidents();
    expect(inc).toHaveLength(1);
    expect(inc[0].object).toBe('server:n1');
    const roles = db.prepare('SELECT role FROM incident_signals WHERE role = ?').all('skipped');
    expect(roles).toHaveLength(3);
    down(at(10), 'n1', true);
    expect(incidents()[0].state).toBe('closed');
    const q = queue();
    expect(q.map((x) => x.kind)).toEqual(['incident.open', 'incident.close']);
    // зависимые не открывают инциденты по устаревшим сигналам
    expect(incidents()).toHaveLength(1);
    tick(db, at(11));
    expect(incidents()).toHaveLength(1);
    // свежий результат после закрытия родителя открывает собственный инцидент
    // Gatus повторно TRIGGERED не шлёт: отказ поднимает сверка по свежим результатам
    db.prepare("UPDATE checks SET gatus_key = 'g_a' WHERE id = 'svc.a'").run();
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(12), p, [{ key: 'g_a', results: fresh(12, 3) }]);
    expect(incidents()).toHaveLength(2);
    expect(q[1].duration_s).toBe(600);
    expect(q[1].skipped).toHaveLength(3);
  });

  it('транзитивные зависимости: связь через сервис сервера панели -> один инцидент', () => {
    check('site.1', 'gatus', 'service:n1:app.site', ['service:n1:app.web']);
    down(at(0), 'n1', false);
    for (const p of ['p1', 'p2']) gatus(at(1), 'site.1', 'TRIGGERED', p);
    expect(incidents()).toHaveLength(1);
    expect(db.prepare("SELECT check_id FROM incident_signals WHERE role = 'skipped'").all()).toEqual([{ check_id: 'site.1' }]);
  });

  it('закрытие родителя: отказы потомков, накопленные при лежащем родителе, не засчитываются', () => {
    db.prepare("UPDATE checks SET gatus_key = 'g_a' WHERE id = 'svc.a'").run();
    down(at(0), 'n1', false);
    down(at(2), 'n1', true); // кратко поднялся: сигналы сброшены
    down(at(3), 'n1', false); // дребезг: тот же инцидент
    const f = (min: number) => ({ success: false, timestamp: new Date(T0 + min * 60_000).toISOString() });
    // после первого закрытия svc.a ещё не дошёл до порога и остался «неизвестно»
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(4, 30), p, [{ key: 'g_a', results: [f(3.5), f(4.5)] }]);
    down(at(5), 'n1', true);
    // в момент сверки три неудачи подряд после первого закрытия, но две из них при лежащем родителе
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(5, 40), p, [{ key: 'g_a', results: [f(3.5), f(4.5), f(5.5)] }]);
    expect(incidents().filter((i) => i.state === "open").map((i) => [i.object, i.started_at])).toEqual([]);
    // три свежие неудачи после закрытия: отказ живой
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(8), p, [{ key: 'g_a', results: [f(4.5), f(5.5), f(6.5), f(7.5)] }]);
    expect(incidents().filter((i) => i.state === 'open').map((i) => i.object)).toEqual(['service:n1:app.web']);
  });

  it('TRIGGERED сразу после восстановления родителя (серия началась при нём) инцидент не открывает', () => {
    down(at(0), 'n1', false);
    down(at(10), 'n1', true);
    for (const p of ['p1', 'p2']) gatus(at(11), 'svc.a', 'TRIGGERED', p);
    expect(incidents().filter((i) => i.state === 'open')).toHaveLength(0);
    for (const p of ['p1', 'p2']) gatus(at(14), 'svc.a', 'TRIGGERED', p);
    expect(incidents().filter((i) => i.state === 'open').map((i) => i.object)).toEqual(['service:n1:app.web']);
  });

  it('поглощённый закрывается молча вместе с родителем, живой отказ открывается с уведомлением', () => {
    for (const p of ['p1', 'p2']) gatus(at(0), 'svc.a', 'TRIGGERED', p);
    down(at(1), 'n1', false);
    down(at(30), 'n1', true);
    expect(incidents().map((i) => i.state)).toEqual(['closed', 'closed']);
    expect(queue().map((x) => x.kind)).toEqual(['incident.open', 'incident.open', 'incident.absorbed', 'incident.close']);
    db.prepare("UPDATE checks SET gatus_key = 'g_a' WHERE id = 'svc.a'").run();
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(31), p, [{ key: 'g_a', results: fresh(31, 3) }]);
    expect(incidents().filter((i) => i.state === 'open')).toHaveLength(1);
    expect(queue().at(-1)?.kind).toMatch(/incident\.(open|reopen)/);
  });

  it('переоткрытый инцидент сервера снова поглощает инциденты его сервисов', () => {
    down(at(0), 'n1', false);
    down(at(1), 'n1', true);
    for (const p of ['p1', 'p2']) gatus(at(4), 'svc.a', 'TRIGGERED', p); // серия началась позже восстановления сервера
    expect(incidents().filter((i) => i.state === 'open').map((i) => i.object)).toEqual(['service:n1:app.web']);
    down(at(5), 'n1', false);
    const [server, service] = incidents();
    expect(server).toMatchObject({ state: 'open', reopen_count: 1 });
    expect(service).toMatchObject({ state: 'absorbed', parent_id: server!.id });
    expect(queue().slice(-2).map((q) => q.kind)).toEqual(['incident.reopen', 'incident.absorbed']);
  });

  it('зависимый открыт раньше родителя: absorbed', () => {
    gatus(at(0), 'svc.a', 'TRIGGERED', 'p1'); gatus(at(0), 'svc.a', 'TRIGGERED', 'p2');
    expect(incidents()[0].state).toBe('open');
    down(at(1), 'n1', false);
    const inc = incidents();
    expect(inc[0]).toMatchObject({ state: 'absorbed', parent_id: inc[1].id });
    expect(queue().map((x) => x.kind)).toEqual(['incident.open', 'incident.open', 'incident.absorbed']);
    expect(queue()[2].cause.object).toBe('server:n1');
  });
});

describe('связи и точки', () => {
  it('C1 и C2 из двух точек: один инцидент', () => {
    check('link.2', 'gatus', 'link:l1');
    for (const id of ['link.1', 'link.2']) for (const p of ['p1', 'p2']) gatus(at(0), id, 'TRIGGERED', p);
    expect(incidents()).toHaveLength(1);
    expect(db.prepare("SELECT role FROM incident_signals WHERE role = 'member'").all()).toHaveLength(1);
  });

  it('отказ видит одна точка: предупреждение без инцидента', () => {
    gatus(at(0), 'svc.a', 'TRIGGERED', 'p1');
    gatus(at(0), 'svc.a', 'RESOLVED', 'p2');
    expect(incidents()).toHaveLength(0);
    expect(monitoringState(db, at(0)).checks.find((c) => c.id === 'svc.a')?.observation_warning).toBe(true);
  });

  it('недоступная точка не считается: fail в оставшейся даёт инцидент', () => {
    recordOrbit(db, at(0), { id: 'mon.p2', object: 'monitoring:p2', title: 'p2', ok: false, message: 'нет ответа', failure: 1 });
    expect(queue().at(-1)).toMatchObject({ kind: 'incident.open', message: 'нет ответа' });
    gatus(at(1), 'svc.a', 'TRIGGERED', 'p1');
    expect(incidents().map((i) => i.object)).toEqual(['monitoring:p2', 'service:n1:app.web']);
  });

  it('начало = событие минус (порог-1)*интервал', () => {
    gatus(at(5), 'svc.a', 'TRIGGERED', 'p1'); gatus(at(5), 'svc.a', 'TRIGGERED', 'p2');
    expect(incidents()[0].started_at).toBe(new Date(T0 + 3 * 60_000).toISOString());
  });
});

describe('окна, дребезг, дубли', () => {
  const fail = (c: Ctx) => { gatus(c, 'svc.a', 'TRIGGERED', 'p1'); gatus(c, 'svc.a', 'TRIGGERED', 'p2'); };
  it('окно подавляет, после окна tick открывает', () => {
    db.prepare("INSERT INTO maintenance_windows (starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, 30, 'none', '[\"server:n1\"]', 'x')")
      .run(new Date(T0).toISOString());
    fail(at(5));
    expect(incidents()).toHaveLength(0);
    tick(db, at(20));
    expect(incidents()).toHaveLength(0);
    tick(db, at(31));
    expect(incidents()).toHaveLength(1);
  });

  it('окно сервера глушит и транзитивно зависимые: каскад через сервис панели', () => {
    check('link.3', 'gatus', 'link:l3', ['service:n1:app.web']);
    db.prepare("INSERT INTO maintenance_windows (starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, 30, 'none', '[\"server:n1\"]', 'x')")
      .run(new Date(T0).toISOString());
    for (const p of ['p1', 'p2']) gatus(at(5), 'link.3', 'TRIGGERED', p);
    expect(incidents()).toHaveLength(0);
  });

  it('повторяющееся окно действует на следующий день', () => {
    db.prepare("INSERT INTO maintenance_windows (starts_at, duration_minutes, repeat, scope, created_at) VALUES (?, 30, 'daily', '[]', 'x')")
      .run(new Date(T0).toISOString());
    fail(at(24 * 60 + 5));
    expect(incidents()).toHaveLength(0);
  });

  it('дребезг < 10 минут: reopen; > 10 минут: новый', () => {
    fail(at(0));
    gatus(at(1), 'svc.a', 'RESOLVED', 'p1'); gatus(at(1), 'svc.a', 'RESOLVED', 'p2');
    expect(incidents()[0].state).toBe('closed');
    fail(at(5));
    expect(incidents()).toHaveLength(1);
    expect(incidents()[0]).toMatchObject({ state: 'open', reopen_count: 1, closed_at: null });
    gatus(at(6), 'svc.a', 'RESOLVED', 'p1'); gatus(at(6), 'svc.a', 'RESOLVED', 'p2');
    fail(at(20));
    expect(incidents()).toHaveLength(2);
    expect(queue().map((x) => x.kind)).toContain('incident.reopen');
  });

  it('дребезг: другая причина на том же объекте даёт новый инцидент (срок cascade, затем bridge-порт)', () => {
    check('link.2', 'gatus', 'link:l1', ['server:n1']);
    gatus(at(0), 'link.1', 'TRIGGERED', 'p1'); gatus(at(0), 'link.1', 'TRIGGERED', 'p2');
    gatus(at(1), 'link.1', 'RESOLVED', 'p1'); gatus(at(1), 'link.1', 'RESOLVED', 'p2');
    gatus(at(3), 'link.2', 'TRIGGERED', 'p1'); gatus(at(3), 'link.2', 'TRIGGERED', 'p2');
    expect(incidents().map((i) => [i.state, i.reopen_count])).toEqual([['closed', 0], ['open', 0]]);
    expect(queue().map((x) => x.kind)).not.toContain('incident.reopen');
  });

  it('дребезг: переоткрывается закрытый инцидент своей причины, а не последний по времени с другой', () => {
    check('link.2', 'gatus', 'link:l1', ['server:n1']);
    const both = (c: Ctx, id: string, st: 'TRIGGERED' | 'RESOLVED') => { gatus(c, id, st, 'p1'); gatus(c, id, st, 'p2'); };
    both(at(0), 'link.1', 'TRIGGERED'); both(at(1), 'link.1', 'RESOLVED'); // A закрыт
    both(at(2), 'link.2', 'TRIGGERED'); both(at(3), 'link.2', 'RESOLVED'); // B закрыт позже
    both(at(5), 'link.1', 'TRIGGERED');
    expect(incidents().map((i) => [i.id, i.state, i.reopen_count])).toEqual([[1, 'open', 1], [2, 'closed', 0]]);
  });

  it('TRIGGERED, отброшенный из-за восстановления родителя, ставит сигнал точки в unknown', () => {
    for (const p of ['p1', 'p2']) gatus(at(0), 'svc.a', 'RESOLVED', p);
    down(at(1), 'n1', false);
    down(at(10), 'n1', true);
    gatus(at(11), 'svc.a', 'TRIGGERED', 'p1');
    expect(db.prepare("SELECT state FROM signals WHERE check_id = 'svc.a' AND point = 'p1'").get()).toEqual({ state: 'unknown' });
    expect(incidents().filter((i) => i.state === 'open')).toHaveLength(0);
  });

  it('Orbit: неудачи, накопленные при лежащем родителе, после его закрытия не засчитываются', () => {
    const s = (ok: boolean, m: number) => recordOrbit(db, at(m), { id: 'o.2', object: 'service:n1:app.api', depends: ['server:n1'], title: 'o2', ok, message: 'x' });
    down(at(0), 'n1', false);
    s(false, 1); s(false, 2); // fails=2 при пороге 3, родитель лежит
    down(at(5), 'n1', true);
    s(false, 6);
    expect(incidents().filter((i) => i.state === 'open').map((i) => i.object)).toEqual([]);
    s(false, 7); s(false, 8);
    expect(incidents().filter((i) => i.state === 'open').map((i) => i.object)).toEqual(['service:n1:app.api']);
  });

  it('проверку сняли при открытом инциденте: tick закрывает его, живая проверка другого инцидента не затронута', () => {
    for (const p of ['p1', 'p2']) { gatus(at(0), 'link.1', 'TRIGGERED', p); gatus(at(0), 'svc.a', 'TRIGGERED', p); gatus(at(0), 'svc.b', 'TRIGGERED', p); }
    db.exec("DELETE FROM signals WHERE check_id = 'link.1'; DELETE FROM checks WHERE id = 'link.1'");
    tick(db, at(1));
    expect(incidents().map((i) => [i.object, i.state])).toEqual([['link:l1', 'closed'], ['service:n1:app.web', 'open'], ['service:n1:app.db', 'open']]);
    expect(queue().at(-1)).toMatchObject({ kind: 'incident.close', reason: 'проверка снята' });
  });

  it('tick удаляет события и уведомления старше 30 дней, в том числе недоставленные', () => {
    const day = (n: number) => new Date(T0 - n * 86_400_000).toISOString();
    for (const n of [31, 29]) {
      db.prepare("INSERT INTO events (source, dedup_key, received_at, payload) VALUES ('gatus', ?, ?, '{}')").run(String(n), day(n));
      db.prepare("INSERT INTO notify_queue (kind, payload, created_at, next_at, sent_at) VALUES ('test', '{}', ?, 'x', ?)").run(day(n), day(n));
    }
    for (const n of [31, 1]) db.prepare("INSERT INTO notify_queue (kind, payload, created_at, next_at) VALUES ('test', '{}', ?, 'x')").run(day(n));
    tick(db, at(0));
    expect(db.prepare('SELECT dedup_key AS k FROM events').all()).toEqual([{ k: '29' }]);
    expect(db.prepare('SELECT created_at AS k FROM notify_queue ORDER BY id').all()).toEqual([{ k: day(29) }, { k: day(1) }]);
  });

  it('pruneOrbit: проверка, которую держит открытый инцидент, снимается с закрытием «проверка снята» и уведомлением', () => {
    const s = (m: number) => recordOrbit(db, at(m), { id: 'o.3', object: 'server:n9', title: 'o3', ok: false, message: 'x', failure: 1 });
    s(0);
    expect(incidents().map((i) => i.state)).toEqual(['open']);
    pruneOrbit(db, at(1), new Set());
    expect(incidents().map((i) => i.state)).toEqual(['closed']);
    expect(queue().at(-1)).toMatchObject({ kind: 'incident.close', reason: 'проверка снята', title: 'o3' });
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE id = 'o.3'").get()).toEqual({ n: 0 });
    // проверка в keep остаётся нетронутой
    recordOrbit(db, at(2), { id: 'o.4', object: 'server:n8', title: 'o4', ok: false, message: 'x', failure: 1 });
    pruneOrbit(db, at(3), new Set(['o.4']));
    expect(incidents().map((i) => i.state)).toEqual(['closed', 'open']);
  });

  it('пороги Orbit 3/2', () => {
    const s = (ok: boolean, m: number) => recordOrbit(db, at(m), { id: 'o.1', object: 'server:n9', title: 'o', ok, message: '' });
    s(false, 0); s(false, 1);
    expect(incidents()).toHaveLength(0);
    s(false, 2);
    expect(incidents()).toHaveLength(1);
    expect(incidents()[0].started_at).toBe(new Date(T0).toISOString());
    s(true, 3);
    expect(incidents()[0].state).toBe('open');
    s(true, 4);
    expect(incidents()[0].state).toBe('closed');
  });

  it('переход в unknown не открывает и не закрывает инцидент и ничего не уведомляет', () => {
    const s = (m: number, ok: boolean) => recordOrbit(db, at(m), { id: 'o.5', object: 'server:n9', title: 'o', message: 'x', failure: 1, ok });
    reconcileGatus(db, at(0), 'p1', null);
    tick(db, at(0));
    expect(incidents()).toHaveLength(0);
    s(1, false);
    const before = queue().length;
    tick(db, at(60));
    expect(incidents().map((i) => i.state)).toEqual(['open']);
    expect(queue()).toHaveLength(before);
  });

  it('неизвестный id Gatus: false, сигнала нет', () => {
    expect(gatus(at(0), 'nope', 'TRIGGERED')).toBe(false);
    expect(db.prepare('SELECT * FROM signals').all()).toHaveLength(0);
  });

  it('сверка Gatus и Komodo', () => {
    db.prepare("UPDATE checks SET gatus_key = 'g_a' WHERE id = 'svc.a'").run();
    const res = (...s: boolean[]) => [{ key: 'g_a', results: s.map((success) => ({ success, timestamp: 't' })) }];
    reconcileGatus(db, at(0), 'p1', res(false, false, false));
    reconcileGatus(db, at(0), 'p2', res(false, false, false));
    expect(incidents()).toHaveLength(1);
    reconcileGatus(db, at(1), 'p1', res(true, true));
    expect(incidents()[0].state).toBe('closed');
    reconcileGatus(db, at(2), 'p1', null);
    expect((db.prepare("SELECT state FROM signals WHERE point = 'p1'").get() as { state: string }).state).toBe('unknown');
    down(at(20), 'n1', false);
    reconcileKomodo(db, at(21), []);
    expect(incidents().at(-1)?.state).toBe('closed');
  });
});

describe('Gatus перестал отдавать данные', () => {
  const ok = (min: number) => [{ key: 'g_a', results: [0, 1].map((i) => ({ success: true, timestamp: new Date(T0 + min * 60_000 + i).toISOString() })) }];
  const state = (m: number) => monitoringState(db, at(m)).checks.find((c) => c.id === 'svc.a')!.state;
  beforeEach(() => {
    db.prepare("UPDATE checks SET gatus_key = 'g_a' WHERE id = 'svc.a'").run();
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(1), p, ok(0));
    expect(state(1)).toBe('ok');
  });

  it('проверка пропала из ответа: unknown', () => {
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(2), p, []);
    expect(state(2)).toBe('unknown');
  });

  it('результаты старше 10 интервалов: unknown, на границе ещё ok; свежие возвращают ok', () => {
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(10), p, ok(0));
    expect(state(10)).toBe('ok');
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(11), p, ok(0));
    expect(state(11)).toBe('unknown');
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(13), p, ok(12));
    expect(state(13)).toBe('ok');
    expect(incidents()).toHaveLength(0);
  });

  it('открытый инцидент не закрывается и повторно не уведомляет', () => {
    const fail = [{ key: 'g_a', results: fresh(2, 3) }];
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(2), p, fail);
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(20), p, fail);
    for (const p of ['p1', 'p2']) reconcileGatus(db, at(21), p, []);
    expect(state(21)).toBe('unknown');
    expect(incidents().map((i) => i.state)).toEqual(['open']);
    expect(queue().map((q) => q.kind)).toEqual(['incident.open']);
  });
});

describe('стек вне сверки', () => {
  const run = (stacks: { server: string; stack: string; state: string }[]) => reconcileKomodo(db, { ...at(0), stackObject: (s, n) => `service:${s}:mg.${n}` }, [], stacks);
  const state = () => monitoringState(db, at(0)).checks.find((c) => c.id === 'komodo.stack.web')!.state;
  const web = (st: string) => [{ server: 'n1', stack: 'web', state: st }];

  it('пропал из ListStacks: прежнее «ок» становится unknown; переходное состояние его не трогает', () => {
    run(web('running'));
    run(web('deploying'));
    expect(state()).toBe('ok');
    run([]);
    expect(state()).toBe('unknown');
    expect(incidents()).toHaveLength(0);
  });

  it('упавший стек, пропав из списка, остаётся в отказе, инцидент открыт', () => {
    run(web('down'));
    run([]);
    expect(state()).toBe('fail');
    expect(incidents().map((i) => i.state)).toEqual(['open']);
    expect(queue().map((q) => q.kind)).toEqual(['incident.open']);
  });
});

describe('приёмники', () => {
  const stackBody = (to: string) => JSON.stringify({ _id: { $oid: 'a1' }, ts: T0, resolved: true, data: { type: 'StackStateChange', data: { name: 'node2-node', server_name: 'node2', from: 'running', to } } });
  async function app() {
    const a = Fastify({ logger: false });
    registerIncidents(a, db, registry, () => new Date(T0));
    await a.ready();
    return a;
  }

  it('неверный секрет и отсутствие записи: 404', async () => {
    const a = await app();
    expect((await a.inject({ method: 'POST', url: '/hooks/komodo/x', payload: '{}' })).statusCode).toBe(404);
    setHookSecret(db, 'komodo', 'good');
    expect((await a.inject({ method: 'POST', url: '/hooks/komodo/bad', payload: '{}' })).statusCode).toBe(404);
  });

  it('секрет проверяется до чтения тела; тело больше 64 КБ отклоняется', async () => {
    const a = await app();
    setHookSecret(db, 'komodo', 'good');
    setHookSecret(db, 'gatus', 'good');
    const payload = 'x'.repeat(70_000);
    // 404, а не 413: до тела дело не дошло
    for (const url of ['/hooks/komodo/bad', '/hooks/gatus/p1/bad']) expect((await a.inject({ method: 'POST', url, payload })).statusCode).toBe(404);
    for (const url of ['/hooks/komodo/good', '/hooks/gatus/p1/good']) expect((await a.inject({ method: 'POST', url, payload })).statusCode).toBe(413);
  });

  it('Komodo: стек создаёт сигнал, дубль игнорируется', async () => {
    const a = await app();
    setHookSecret(db, 'komodo', 's');
    check('komodo.stack.node2-node', 'komodo', 'service:node2:remnawave.node', ['server:node2']);
    for (let i = 0; i < 2; i++) {
      const r = await a.inject({ method: 'POST', url: '/hooks/komodo/s', headers: { 'content-type': 'application/json' }, payload: stackBody('stopped') });
      expect(r.statusCode).toBe(200);
    }
    expect(db.prepare('SELECT * FROM events').all()).toHaveLength(1);
    expect(incidents().map((i) => i.object)).toEqual(['service:node2:remnawave.node']);
  });

  it('Gatus: невалидный JSON разобран', async () => {
    const a = await app();
    setHookSecret(db, 'gatus', 'g');
    expect(parseLoose('{"state":"TRIGGERED","group":"x","name":"a b","id":"svc.a",}')).toMatchObject({ state: 'TRIGGERED', id: 'svc.a' });
    await a.inject({ method: 'POST', url: '/hooks/gatus/p1/g', headers: { 'content-type': 'text/plain' }, payload: '{"state":"TRIGGERED","group":"g","name":"n","id":"svc.a",}' });
    expect(db.prepare("SELECT state FROM signals WHERE point = 'p1'").get()).toEqual({ state: 'fail' });
  });

  it('путь с секретом маскируется в логе', () => {
    expect(maskHookUrl('/hooks/gatus/p1/SECRET?x=1')).toBe('/hooks/***');
    expect(maskHookUrl('/hooks/gatus/SECRET')).toBe('/hooks/***');
    expect(maskHookUrl('/hooks/komodo/SECRET')).toBe('/hooks/***');
    expect(maskHookUrl('/api/health')).toBe('/api/health');
  });
});

describe('окна обслуживания: объекты', () => {
  it('объект должен существовать в применённой топологии, ошибки по-русски', async () => {
    const a = Fastify({ logger: false });
    registerIncidents(a, db, registry, () => new Date(T0));
    await a.ready();
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify({ servers: [{ id: 'main', roles: ['controller'] }, { id: 'node2', roles: ['node'] }], links: [], modules: { remnawave: {} } }));
    // список выбора это ровно то, что примет создание окна
    const objects = (await a.inject('/api/maintenance/objects')).json() as string[];
    expect(objects).toEqual(expect.arrayContaining(['server:main', 'server:node2', 'service:node2:remnawave.node']));
    const post = (scope: string[]) => a.inject({ method: 'POST', url: '/api/maintenance/windows', payload: { starts_at: new Date(T0).toISOString(), duration_minutes: 30, scope } });
    const ok = await post(['server:node2', 'service:node2:remnawave.node']);
    expect(ok.json()).toHaveProperty('id');
    const bad = await post(['server:nope']);
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'unknown_scope', message: 'Объекта «сервер nope» больше нет. Обновите страницу и выберите другой.' });
    expect((await post(['service:gone:remnawave.node'])).json().message).toContain('«Нода Remnawave на gone»');
    expect((await post(['link:ru-de'])).json().message).toContain('«каскад ru-de»');
    expect((await a.inject({ method: 'POST', url: '/api/maintenance/windows', payload: { starts_at: 'x', duration_minutes: 30 } })).json().message).toContain('Начало окна');
  });

  it('GET /api/incidents?state=open без limit отдаёт все открытые, старше последних закрытых', async () => {
    const a = Fastify({ logger: false });
    registerIncidents(a, db, registry, () => new Date(T0));
    await a.ready();
    const ins = db.prepare("INSERT INTO incidents (object, state, cause_check, title, started_at, opened_at) VALUES ('o', ?, 'c', 't', 'x', 'x')");
    ins.run('open');
    for (let i = 0; i < 60; i++) ins.run('closed');
    expect((await a.inject({ url: '/api/incidents?state=open' })).json()).toHaveLength(1);
    expect((await a.inject({ url: '/api/incidents?state=closed&limit=200' })).json()).toHaveLength(60);
  });
});

describe('контекст из применённой топологии', () => {
  const applied = (t: unknown) => db.prepare("INSERT OR REPLACE INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));
  const topo = { servers: [{ id: 'main', roles: ['controller', 'monitoring'] }, { id: 'node2', roles: ['node'] }], links: [], modules: { remnawave: {} } };

  it('пустые points: серверы с ролью monitoring; черновик игнорируется', () => {
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('topology', ?, 'a', 'x')").run(JSON.stringify({ monitoring: { points: ['draft'] } }));
    applied(topo);
    expect(ctxFromDb(db, registry).points).toEqual(['main']);
  });

  it('сигнал unchecked: состояние «неизвестно» с причиной, инцидента нет даже после порога', () => {
    for (let i = 0; i < 5; i++) recordOrbit(db, at(i), { id: 'o.u', object: 'server:n7', title: 'u', ok: false, unchecked: true, message: 'проверить нечем' });
    expect(db.prepare("SELECT state, message FROM signals WHERE check_id = 'o.u'").get()).toEqual({ state: 'unknown', message: 'проверить нечем' });
    expect(incidents()).toHaveLength(0);
  });

  it('unchecked при открытом инциденте: закрывается, если других причин нет; иначе его держат остальные', () => {
    const s = (id: string, m: number, o: { ok: boolean; unchecked?: boolean }) => recordOrbit(db, at(m), { id, object: 'server:n6', title: id, message: 'x', failure: 1, success: 1, ...o });
    s('u.1', 0, { ok: false });
    expect(incidents()[0].state).toBe('open');
    s('u.1', 1, { ok: false, unchecked: true });
    expect(incidents()[0].state).toBe('closed');
    s('u.1', 30, { ok: false });
    s('u.2', 30, { ok: false });
    s('u.1', 31, { ok: false, unchecked: true });
    expect(incidents().at(-1)!.state).toBe('open');
    s('u.2', 32, { ok: true });
    expect(incidents().every((i) => i.state === 'closed')).toBe(true);
  });

  it('проверка после unchecked снова падает: держит инцидент, пока не восстановится', () => {
    const s = (id: string, m: number, o: { ok: boolean; unchecked?: boolean }) => recordOrbit(db, at(m), { id, object: 'server:n6', title: id, message: 'x', failure: 1, success: 1, ...o });
    s('u.1', 0, { ok: false });
    s('u.2', 0, { ok: false });
    s('u.1', 1, { ok: false, unchecked: true });
    s('u.1', 2, { ok: false });
    s('u.2', 3, { ok: true });
    expect(incidents().map((i) => i.state)).toEqual(['open']);
    s('u.1', 4, { ok: true });
    expect(incidents().map((i) => i.state)).toEqual(['closed']);
  });

  it('стек снят с управления: его проверка и открытый инцидент снимаются', () => {
    applied(topo);
    const c = ctxFromDb(db, registry, new Date(T0));
    reconcileKomodo(db, c, [], [{ server: 'node2', stack: 'node2-node', state: 'stopped' }]);
    expect(incidents()[0].state).toBe('open');
    applied({ ...topo, servers: topo.servers.map((x) => ({ ...x, roles: x.roles.filter((r) => r !== 'node') })) });
    reconcileKomodo(db, ctxFromDb(db, registry, new Date(T0)), [], []);
    expect(incidents()[0].state).toBe('closed');
    expect(db.prepare("SELECT 1 FROM checks WHERE id = 'komodo.stack.node2-node'").get()).toBeUndefined();
  });

  it('сервер убран из топологии: проверки Komodo сняты, инцидент закрыт «проверка снята», поздние тревоги не открывают новый', () => {
    applied(topo);
    const alerts = [
      { resolved: false, ts: T0, data: { type: 'ServerUnreachable', data: { name: 'node2' } } },
      { resolved: false, ts: T0, data: { type: 'ServerDisk', data: { name: 'node2' } } },
    ];
    reconcileKomodo(db, ctxFromDb(db, registry, new Date(T0)), alerts);
    expect(incidents().filter((i) => i.state === 'open').map((i) => i.object)).toContain('server:node2');
    applied({ ...topo, servers: topo.servers.filter((x) => x.id !== 'node2') });
    const c = ctxFromDb(db, registry, new Date(T0 + 60_000));
    reconcileKomodo(db, c, alerts);
    reconcileKomodo(db, c, null);
    expect(recordKomodo(db, c, alerts[0]!)).toBe(false);
    expect(incidents().map((i) => i.state)).not.toContain('open');
    expect(queue().filter((q) => q.kind === 'incident.close').map((q) => q.reason)).toContain('проверка снята');
    expect(db.prepare("SELECT 1 FROM checks WHERE source = 'komodo'").all()).toEqual([]);
  });

  it('стек Komodo сопоставляется с service:<сервер>:<модуль>.<роль>; чужой стек и переходные состояния игнорируются', async () => {
    applied(topo);
    const stack = (name: string, to: string) => ({ _id: { $oid: name + to }, ts: T0, resolved: true, data: { type: 'StackStateChange', data: { name, server_name: 'node2', to } } });
    const c = ctxFromDb(db, registry, new Date(T0));
    expect(recordKomodo(db, c, stack('node2-node', 'deploying'))).toBe(false);
    expect(recordKomodo(db, c, stack('foreign', 'stopped'))).toBe(false);
    expect(recordKomodo(db, c, stack('node2-node', 'stopped'))).toBe(true);
    expect(incidents().map((i) => i.object)).toEqual(['service:node2:remnawave.node']);
  });
});

describe('защита пути', () => {
  it('сегмент .. и закодированные %2e %2f %5c отклоняются', () => {
    for (const u of ['/hooks/../api/x', '/hooks/..%2Fapi', '/hooks/%2e%2e/api', '/a%5Cb', '/a%2F', '/x/%2E%2E/y', '/..']) expect(isPathTraversal(u), u).toBe(true);
    for (const u of ['/hooks/komodo/abc', '/api/x?p=a%2Fb', '/a..b']) expect(isPathTraversal(u), u).toBe(false);
  });
  it('приложение отвечает 400', async () => {
    const a = await buildApp({ ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:' });
    expect((await a.inject('/hooks/..%2Fapi/health')).statusCode).toBe(400);
    expect((await a.inject('/api/health')).statusCode).toBe(200);
    await a.close();
  });
});

describe('нагрузка сервера: два уровня и диски', () => {
  const alert = (type: string, level: string, data: Record<string, unknown> = {}, resolved = false) => ({
    _id: { $oid: `${type}${String(data.path ?? '')}` }, ts: T0, resolved, level,
    data: { type, data: { name: 'n1', ...(type === 'ServerCpu' ? { percentage: 96.4 } : { used_gb: 81, total_gb: 100 }), ...data } },
  });
  const mem = (level: string, data?: Record<string, unknown>, resolved?: boolean) => alert('ServerMem', level, data, resolved);
  const disk = (path: string, level = 'WARNING', resolved = false) => alert('ServerDisk', level, { path }, resolved);
  const levels = () => db.prepare('SELECT state, level, message FROM incidents ORDER BY id').all().map((i) => ({ ...i }));
  const kinds = () => queue().map((q) => q.kind);

  it('ключ повтора различает уровни одной незакрытой тревоги', () => {
    expect(komodoDedupKey(mem('WARNING'))).not.toBe(komodoDedupKey(mem('CRITICAL')));
    expect(komodoDedupKey(mem('WARNING'))).toBe(komodoDedupKey(mem('WARNING')));
  });

  it('рост до «Срочно»: одно incident.critical в том же инциденте, повтор молчит; после закрытия уровень новый', () => {
    recordKomodo(db, at(0), mem('WARNING'));
    expect(kinds()).toEqual(['incident.open']);
    expect(levels()).toEqual([{ state: 'open', level: 'warning', message: 'занято 81%' }]);
    for (const m of [1, 2]) recordKomodo(db, at(m), mem('CRITICAL', { used_gb: 96 }));
    expect(kinds()).toEqual(['incident.open', 'incident.critical']);
    expect(queue()[1]).toMatchObject({ level: 'critical', message: 'занято 96%', incident_id: 1 });
    expect(levels()).toEqual([{ state: 'open', level: 'critical', message: 'занято 96%' }]);
    recordKomodo(db, at(3), mem('OK', {}, true));
    recordKomodo(db, at(4), { ...mem('WARNING'), _id: { $oid: 'next' } }); // новая тревога в пределах FLAP_MS: та же строка открывается снова
    expect(levels()).toEqual([{ state: 'open', level: 'warning', message: 'занято 81%' }]);
    expect(queue().at(-1)).toMatchObject({ kind: 'incident.reopen', level: 'warning' });
  });

  it('сразу «Срочно»: только incident.open с уровнем critical; нулевой объём без процента; процессор', () => {
    recordKomodo(db, at(0), mem('CRITICAL', { total_gb: 0 }));
    expect(queue().map((q) => [q.kind, q.level, q.message])).toEqual([['incident.open', 'critical', undefined]]);
    recordKomodo(db, at(0), alert('ServerCpu', 'WARNING'));
    expect(levels()[1]).toMatchObject({ message: 'занято 96%' });
  });

  const windowOn = () => db.prepare("INSERT INTO maintenance_windows (starts_at, duration_minutes, scope, created_at) VALUES (?, 60, '[]', 'x')").run(new Date(T0).toISOString());

  it('«Срочно» под окном обслуживания: уровень прежний, после окна ровно одно incident.critical', () => {
    recordKomodo(db, at(0), mem('WARNING'));
    windowOn();
    recordKomodo(db, at(1), mem('CRITICAL'));
    tick(db, at(2));
    expect(levels()).toMatchObject([{ level: 'warning' }]);
    expect(kinds()).toEqual(['incident.open']);
    for (const m of [61, 62]) tick(db, at(m));
    expect(kinds()).toEqual(['incident.open', 'incident.critical']);
    expect(levels()).toMatchObject([{ level: 'critical' }]);
  });

  it('поглощённый инцидент: рост молчит, после закрытия родителя одно сообщение о «Срочно»', () => {
    recordKomodo(db, at(0), mem('WARNING'));
    down(at(1), 'n1', false);
    recordKomodo(db, at(2), mem('CRITICAL'));
    expect(levels()[0]).toMatchObject({ state: 'absorbed', level: 'critical' });
    down(at(3), 'n1', true);
    const before = queue().length;
    reconcileKomodo(db, at(4), [mem('CRITICAL')]);
    tick(db, at(5));
    expect(queue().slice(before).map((q) => [q.kind, q.level])).toEqual([['incident.reopen', 'critical']]);
  });

  it('критичный диск освободился: уровень по оставшимся, их рост снова уведомляет', () => {
    recordKomodo(db, at(0), disk('/'));
    recordKomodo(db, at(1), disk('/data', 'CRITICAL'));
    recordKomodo(db, at(2), disk('/data', 'OK', true));
    expect(levels()).toMatchObject([{ state: 'open', level: 'warning', message: 'занято 81% на /' }]);
    recordKomodo(db, at(3), disk('/', 'CRITICAL'));
    expect(kinds()).toEqual(['incident.open', 'incident.critical', 'incident.critical']);
    expect(db.prepare("SELECT title FROM checks WHERE source = 'komodo' ORDER BY id").all().map((c) => c.title)).toEqual(['Ресурс диск /: n1', 'Ресурс диск /data: n1']);
  });

  it('Komodo недоступен и вернулся: уровень не падает и второго incident.critical нет', () => {
    const open = [disk('/'), disk('/data', 'CRITICAL')];
    reconcileKomodo(db, at(0), open);
    reconcileKomodo(db, at(1), null);
    reconcileKomodo(db, at(2), open);
    expect(kinds()).toEqual(['incident.open', 'incident.critical']);
  });

  it('опоздавшее WARNING не откатывает уровень и текст; повтор закрытой тревоги не открывает инцидент снова', () => {
    reconcileKomodo(db, at(0), [mem('CRITICAL', { used_gb: 96 })]);
    recordKomodo(db, at(1), mem('WARNING'));
    expect(levels()).toEqual([{ state: 'open', level: 'critical', message: 'занято 96%' }]);
    recordKomodo(db, at(2), mem('OK', {}, true));
    recordKomodo(db, at(3), mem('CRITICAL'));
    expect(levels()).toMatchObject([{ state: 'closed' }]);
    expect(kinds()).toEqual(['incident.open', 'incident.close']);
  });

  it('сверка по списку, прочитанному до «Срочно»: уровень не падает, второго «Срочно» нет', () => {
    recordKomodo(db, at(0), mem('WARNING'));
    recordKomodo(db, at(1), mem('CRITICAL', { used_gb: 96 }));
    reconcileKomodo(db, at(2), [mem('WARNING')]);
    expect(levels()).toEqual([{ state: 'open', level: 'critical', message: 'занято 96%' }]);
    reconcileKomodo(db, at(3), [mem('CRITICAL', { used_gb: 96 })]);
    expect(kinds()).toEqual(['incident.open', 'incident.critical']);
    // другая тревога того же ресурса начинает со своего уровня
    reconcileKomodo(db, at(4), [{ ...mem('WARNING'), _id: { $oid: 'next' } }]);
    expect(levels()).toMatchObject([{ state: 'open', level: 'warning' }]);
  });

  it('тревога один раз выпала из списка: следующая сверка открывает сбой снова', () => {
    for (const level of ['WARNING', 'CRITICAL']) {
      reconcileKomodo(db, at(0), [mem(level)]);
      reconcileKomodo(db, at(1), []);
      expect(levels()).toMatchObject([{ state: 'closed' }]);
      reconcileKomodo(db, at(2), [mem(level)]);
      expect(levels()).toMatchObject([{ state: 'open', level: level.toLowerCase() }]);
    }
  });

  it('два диска: проверка на каждый, инцидент один и закрывается, когда свободны оба', () => {
    recordKomodo(db, at(0), disk('/'));
    recordKomodo(db, at(1), disk('/data', 'CRITICAL'));
    expect(db.prepare('SELECT id, object FROM checks WHERE source = ? ORDER BY id').all('komodo').map((c) => ({ ...c }))).toEqual([
      { id: 'komodo.resource.n1.disk:/', object: 'resource:n1:disk' }, { id: 'komodo.resource.n1.disk:/data', object: 'resource:n1:disk' },
    ]);
    expect(kinds()).toEqual(['incident.open', 'incident.critical']);
    recordKomodo(db, at(2), disk('/', 'OK', true));
    expect(levels()).toMatchObject([{ state: 'open', level: 'critical' }]);
    recordKomodo(db, at(3), disk('/data', 'OK', true));
    expect(levels()).toMatchObject([{ state: 'closed' }]);
  });

  it('сверка: тот же итог, что и приём событий', () => {
    reconcileKomodo(db, at(0), [disk('/'), mem('WARNING')]);
    reconcileKomodo(db, at(1), [disk('/'), disk('/data'), mem('CRITICAL')]);
    reconcileKomodo(db, at(2), [disk('/data'), mem('CRITICAL')]);
    expect(levels()).toMatchObject([{ state: 'open', level: 'warning' }, { state: 'open', level: 'critical' }]);
    expect(kinds()).toEqual(['incident.open', 'incident.open', 'incident.critical']);
    reconcileKomodo(db, at(3), []);
    expect(levels().map((i) => (i as { state: string }).state)).toEqual(['closed', 'closed']);
  });

  it('прежняя проверка диска без пути не держит инцидент после обновления и удаляется', () => {
    const old = () => {
      check('komodo.resource.n1.disk', 'komodo', 'resource:n1:disk');
      db.prepare("INSERT INTO signals (check_id, state, changed_at) VALUES ('komodo.resource.n1.disk', 'fail', 'x')").run();
      tick(db, at(0));
    };
    old();
    reconcileKomodo(db, at(1), [disk('/')]); // диск всё ещё занят: тот же инцидент держит новая проверка
    expect(levels()).toMatchObject([{ state: 'open' }]);
    reconcileKomodo(db, at(2), []);
    reconcileKomodo(db, at(3), []);
    expect(levels()).toMatchObject([{ state: 'closed' }]);
    expect(db.prepare("SELECT 1 FROM checks WHERE id = 'komodo.resource.n1.disk'").get()).toBeUndefined();
  });
});
