import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { reconcileGatus, reconcileKomodo, recordGatus, recordKomodo, recordOrbit, tick, monitoringState, type Ctx } from './engine.ts';
import { maskHookUrl, parseLoose, registerIncidents, setHookSecret } from './routes.ts';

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

describe('A7: остановлен сервер', () => {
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
    expect(q.slice(0, 2).map((x) => x.kind)).toEqual(['incident.open', 'incident.close']); // дальше: ещё неуспешные пропущенные получают свои инциденты
    expect(q[1].duration_s).toBe(600);
    expect(q[1].skipped).toHaveLength(3);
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

describe('A8: связи и точки', () => {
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
    recordOrbit(db, at(0), { id: 'mon.p2', object: 'monitoring:p2', title: 'p2', ok: false, message: '', failure: 1 });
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

describe('приёмники', () => {
  const stackBody = (to: string) => JSON.stringify({ _id: { $oid: 'a1' }, ts: T0, resolved: true, data: { type: 'StackStateChange', data: { name: 'node2-node', server_name: 'node2', from: 'running', to } } });
  async function app() {
    const a = Fastify({ logger: false });
    registerIncidents(a, db, () => new Date(T0));
    await a.ready();
    return a;
  }

  it('неверный секрет и отсутствие записи: 404', async () => {
    const a = await app();
    expect((await a.inject({ method: 'POST', url: '/hooks/komodo/x', payload: '{}' })).statusCode).toBe(404);
    setHookSecret(db, 'komodo', 'good');
    expect((await a.inject({ method: 'POST', url: '/hooks/komodo/bad', payload: '{}' })).statusCode).toBe(404);
  });

  it('Komodo: стек создаёт сигнал, дубль игнорируется', async () => {
    const a = await app();
    setHookSecret(db, 'komodo', 's');
    for (let i = 0; i < 2; i++) {
      const r = await a.inject({ method: 'POST', url: '/hooks/komodo/s', headers: { 'content-type': 'application/json' }, payload: stackBody('stopped') });
      expect(r.statusCode).toBe(200);
    }
    expect(db.prepare('SELECT * FROM events').all()).toHaveLength(1);
    expect(incidents().map((i) => i.object)).toEqual(['service:node2:node2-node']);
  });

  it('Gatus: невалидный JSON разобран', async () => {
    const a = await app();
    setHookSecret(db, 'gatus', 'g');
    expect(parseLoose('{"state":"TRIGGERED","group":"x","name":"a b","id":"svc.a",}')).toMatchObject({ state: 'TRIGGERED', id: 'svc.a' });
    await a.inject({ method: 'POST', url: '/hooks/gatus/p1/g', headers: { 'content-type': 'text/plain' }, payload: '{"state":"TRIGGERED","group":"g","name":"n","id":"svc.a",}' });
    expect(db.prepare("SELECT state FROM signals WHERE point = 'p1'").get()).toEqual({ state: 'fail' });
  });

  it('путь с секретом маскируется в логе', () => {
    expect(maskHookUrl('/hooks/gatus/p1/SECRET?x=1')).toBe('/hooks/gatus/p1/***');
    expect(maskHookUrl('/hooks/komodo/SECRET')).toBe('/hooks/komodo/***');
    expect(maskHookUrl('/api/health')).toBe('/api/health');
  });
});
