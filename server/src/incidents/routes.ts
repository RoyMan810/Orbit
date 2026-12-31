// Приёмники событий и API инцидентов для Console.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/index.ts';
import { addRevision } from '../journal.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { moduleNames, type ModuleRegistry } from '../modules/registry.ts';
import { effectiveRoles, placedRoles } from '../render/context.ts';
import { adoptedStackName, appliedTopology, isAdopted, type Topology } from '../topology/types.ts';
import { linksState, observedSpans } from '../monitoring/state.ts';
import { komodoDedupKey, monitoringState, recordGatus, recordKomodo, type Ctx, type KomodoAlert } from './engine.ts';

const HOOK_BODY_LIMIT = 64 * 1024;
const sha = (v: string) => createHash('sha256').update(v).digest();

export function setHookSecret(db: Db, source: 'gatus' | 'komodo', value: string): void {
  db.prepare(
    `INSERT INTO hook_secrets (source, sha256, created_at) VALUES (?, ?, ?)
     ON CONFLICT (source) DO UPDATE SET sha256 = excluded.sha256, created_at = excluded.created_at`,
  ).run(source, sha(value).toString('hex'), new Date().toISOString());
}

// На время смены принимаются и прежние хеши: не все отправители уже получили новое значение.
const previousKey = (source: string) => `hooks.previous.${source}`;
const previousHashes = (db: Db, source: string) => JSON.parse(getSetting(db, previousKey(source)) || '[]') as string[];
export function keepPreviousHookSecret(db: Db, source: 'gatus' | 'komodo'): void {
  const r = db.prepare('SELECT sha256 FROM hook_secrets WHERE source = ?').get(source) as { sha256: string } | undefined;
  if (!r) return;
  const list = [...new Set([...previousHashes(db, source), r.sha256])];
  // первый это значение, действовавшее до всех неудачных попыток: его не вытесняем
  setSetting(db, previousKey(source), JSON.stringify(list.length > 5 ? [list[0], ...list.slice(-4)] : list));
}
export const hasPreviousHookSecrets = (db: Db, source: 'gatus' | 'komodo') => previousHashes(db, source).length > 0;
export const dropPreviousHookSecrets = (db: Db, source: 'gatus' | 'komodo') => setSetting(db, previousKey(source), '');

export function hookSecretAccepted(db: Db, source: string, value: string): boolean {
  const r = db.prepare('SELECT sha256 FROM hook_secrets WHERE source = ?').get(source) as { sha256: string } | undefined;
  const given = sha(value);
  return !!r && [r.sha256, ...previousHashes(db, source)].some((h) => timingSafeEqual(Buffer.from(h, 'hex'), given));
}

/** Секрет в пути не должен попасть в лог: всё после /hooks/ заменяется на ***. */
export function maskHookUrl(url: string): string {
  return url.replace(/^(\/hooks\/).*$/, '$1***');
}

/** Контекст движка из применённой топологии (а не черновика): точки, интервал, пороги, сопоставление стеков. */
export function ctxFromDb(db: Db, registry: ModuleRegistry, now = new Date()): Ctx {
  const t = appliedTopology(db);
  const m = t?.monitoring ?? {};
  // пустые points: все серверы с ролью monitoring (с учётом автоматических ролей)
  const points = m.points?.length ? m.points : (t?.servers ?? []).filter((s) => effectiveRoles(t!, registry, s).includes('monitoring')).map((s) => s.id);
  const stackObject = (server: string, stack: string) => {
    // стек принятого проекта один на все его роли: событие относится к первой
    const own = t?.servers.find((s) => s.id === server)?.adopted?.find((a) => adoptedStackName(server, a.project) === stack);
    const name = own ? Object.keys(own.roles)[0] : undefined;
    const p = t ? placedRoles(t, registry).find((x) => x.moduleId && x.role.stack && x.server.id === server && (name ? x.name === name : !isAdopted(x.server, x.name) && `${x.server.id}-${x.name}` === stack)) : undefined;
    return p ? `service:${server}:${p.moduleId}.${p.name}` : null;
  };
  const pointStacks = Object.fromEntries(points.flatMap((p) => { const o = t ? placedRoles(t, registry).find((x) => x.moduleId && x.role.stack && x.server.id === p && x.name === 'monitoring') : undefined; return o ? [[p, `service:${p}:${o.moduleId}.${o.name}`]] : []; }));
  return { now, points, pointStacks, servers: t?.servers.map((s) => s.id), defaults: { interval_s: m.interval_seconds ?? 60, failure: m.thresholds?.failure ?? 3, success: m.thresholds?.success ?? 2 }, stackObject };
}

/** Объекты применённой топологии, к которым можно привязать окно обслуживания. */
export function scopeObjects(db: Db, registry: ModuleRegistry): Set<string> {
  const t = appliedTopology(db);
  return t ? objectsOf(t, registry) : new Set();
}

/** Объекты топологии, на которые может ссылаться окно обслуживания. */
export function objectsOf(t: Topology, registry: ModuleRegistry): Set<string> {
  return new Set([
    ...t.servers.map((s) => `server:${s.id}`),
    ...t.links.map((l) => `link:${l.id}`),
    ...placedRoles(t, registry).flatMap((p) => (p.moduleId && p.role.stack ? [`service:${p.server.id}:${p.moduleId}.${p.name}`] : [])),
  ]);
}

/** Объект окна обслуживания словами, как в списке консоли. */
function scopeName(object: string, registry: ModuleRegistry): string {
  const [kind, id = object, role = ''] = object.split(':');
  if (kind === 'service') return `${moduleNames(registry)[role] ?? 'сервис'} на ${id}`;
  return `${kind === 'link' ? 'каскад' : 'сервер'} ${id}`;
}

/** Терпимый разбор: тело Gatus бывает невалидным JSON (П4). */
export function parseLoose(body: string): Record<string, unknown> {
  try {
    const v = JSON.parse(body) as unknown;
    if (v && typeof v === 'object') return v as Record<string, unknown>;
  } catch { /* ниже: регулярки */ }
  const out: Record<string, unknown> = {};
  for (const k of ['state', 'group', 'name', 'id']) {
    const m = new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`).exec(body);
    if (m) out[k] = m[1];
  }
  return out;
}

export function registerIncidents(app: FastifyInstance, db: Db, registry: ModuleRegistry, now: () => Date = () => new Date()) {
  // свой разбор тела в области /hooks: любой content-type как текст
  void app.register(async (s) => {
    s.removeAllContentTypeParsers();
    s.addContentTypeParser('*', { parseAs: 'string' }, (_req, body, done) => done(null, body));

    /** Журнал + дубли + обработка; ошибка обработки не возвращается источнику (сверка догонит). */
    function ingest(source: 'gatus' | 'komodo', key: string, body: string, handle: () => boolean, log: FastifyInstance['log']) {
      const t = now().toISOString();
      const r = db.prepare('INSERT OR IGNORE INTO events (source, dedup_key, received_at, payload) VALUES (?, ?, ?, ?)')
        .run(source, key, t, body.slice(0, 20_000));
      if (!Number(r.changes)) return;
      try {
        if (!handle()) log.warn({ source }, 'событие не создало сигнал (неизвестная проверка или тип)');
        db.prepare('UPDATE events SET processed_at = ? WHERE id = ?').run(now().toISOString(), Number(r.lastInsertRowid));
      } catch (e) {
        log.error({ err: e instanceof Error ? e.message : String(e), source }, 'обработка события не удалась, сверка догонит');
      }
    }

    // секрет проверяется до чтения тела; тела Gatus это сотни байт, алерты Komodo единицы килобайт
    const guard = (source: 'gatus' | 'komodo') => ({
      bodyLimit: HOOK_BODY_LIMIT,
      onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
        if (!hookSecretAccepted(db, source, (req.params as { secret: string }).secret)) return reply.code(404).send();
      },
    });

    s.post<{ Params: { point: string; secret: string }; Body: string }>('/hooks/gatus/:point/:secret', guard('gatus'), async (req, reply) => {
      const body = typeof req.body === 'string' ? req.body : '';
      const e = parseLoose(body);
      const state = e.state === 'TRIGGERED' || e.state === 'RESOLVED' ? e.state : null;
      const id = typeof e.id === 'string' ? e.id : '';
      if (!state || !id) return reply.code(200).send({ ok: true });
      const point = req.params.point;
      ingest('gatus', `gatus:${randomUUID()}`, body,
        () => recordGatus(db, ctxFromDb(db, registry, now()), { point, group: String(e.group ?? ''), name: String(e.name ?? ''), state, id }), req.log);
      return { ok: true };
    });

    s.post<{ Params: { secret: string }; Body: string }>('/hooks/komodo/:secret', guard('komodo'), async (req) => {
      const body = typeof req.body === 'string' ? req.body : '';
      const a = parseLoose(body) as KomodoAlert;
      ingest('komodo', komodoDedupKey(a), body, () => recordKomodo(db, ctxFromDb(db, registry, now()), a), req.log);
      return { ok: true };
    });
  });

  // ---- API для Console (сессия проверяется общим хуком /api/*) ----
  app.get<{ Querystring: { state?: string; limit?: string } }>('/api/incidents', async (req, reply) => {
    const { state } = req.query;
    if (state && state !== 'open' && state !== 'closed') return reply.code(400).send({ error: 'bad_state' });
    const where = state === 'open' ? "WHERE state IN ('open', 'absorbed')" : state === 'closed' ? "WHERE state = 'closed'" : '';
    // открытые (и поглощённые) без limit отдаются все: старый открытый инцидент не должен вытесняться новыми закрытыми
    if (state === 'open' && req.query.limit === undefined) return db.prepare(`SELECT * FROM incidents ${where} ORDER BY id DESC`).all();
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    return db.prepare(`SELECT * FROM incidents ${where} ORDER BY id DESC LIMIT ?`).all(limit);
  });

  app.get<{ Params: { id: string } }>('/api/incidents/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' });
    const inc = db.prepare('SELECT * FROM incidents WHERE id = ?').get(id);
    if (!inc) return reply.code(404).send({ error: 'not_found' });
    const signals = db.prepare(
      `SELECT s.check_id, s.point, s.role, s.at, c.title, c.location, c.object FROM incident_signals s
       LEFT JOIN checks c ON c.id = s.check_id WHERE s.incident_id = ? ORDER BY s.at`,
    ).all(id);
    const absorbed = db.prepare("SELECT * FROM incidents WHERE parent_id = ? AND state = 'absorbed'").all(id);
    return { incident: inc, signals, absorbed };
  });

  app.get('/api/monitoring/state', async () => {
    const ctx = ctxFromDb(db, registry, now());
    return { ...monitoringState(db, ctx), links: linksState(db, ctx), observed: observedSpans(db) };
  });

  app.get('/api/maintenance/objects', async () => [...scopeObjects(db, registry)]);

  app.get('/api/maintenance/windows', async () =>
    (db.prepare('SELECT * FROM maintenance_windows ORDER BY id').all() as { scope: string }[]).map((w) => ({ ...w, scope: JSON.parse(w.scope) as string[] })));

  app.post<{ Body: { title?: string; starts_at?: string; duration_minutes?: number; repeat?: string; scope?: string[] } }>('/api/maintenance/windows', async (req, reply) => {
    const b = req.body ?? {};
    const dur = b.duration_minutes;
    const repeat = b.repeat ?? 'none';
    const scope = b.scope ?? [];
    if (typeof b.starts_at !== 'string' || Number.isNaN(Date.parse(b.starts_at))) return reply.code(400).send({ error: 'bad_starts_at', message: 'Начало окна: неверная дата и время.' });
    if (!Number.isInteger(dur) || dur! < 1 || dur! > 10080) return reply.code(400).send({ error: 'bad_duration', message: 'Длительность окна: целое число минут от 1 до 10080.' });
    if (!['none', 'daily', 'weekly'].includes(repeat)) return reply.code(400).send({ error: 'bad_repeat', message: 'Повтор окна: нет, ежедневно или еженедельно.' });
    if (!Array.isArray(scope) || scope.some((x) => typeof x !== 'string' || !x)) return reply.code(400).send({ error: 'bad_scope', message: 'Объекты окна: список непустых строк.' });
    const known = scopeObjects(db, registry);
    const unknown = scope.find((x) => !known.has(x));
    if (unknown) return reply.code(400).send({ error: 'unknown_scope', message: `Объекта «${scopeName(unknown, registry)}» больше нет. Обновите страницу и выберите другой.` });
    const startsAt = new Date(b.starts_at).toISOString();
    const r = db.prepare('INSERT INTO maintenance_windows (title, starts_at, duration_minutes, repeat, scope, created_at, admin) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run(String(b.title ?? ''), startsAt, dur!, repeat, JSON.stringify(scope), now().toISOString());
    const id = Number(r.lastInsertRowid);
    addRevision(db, req.session?.username ?? 'unknown', `Окно обслуживания #${id} добавлено`, { window: { id, starts_at: startsAt, duration_minutes: dur, repeat, scope } });
    return reply.code(201).send({ id });
  });

  app.delete<{ Params: { id: string } }>('/api/maintenance/windows/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad_id' });
    const r = db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(id);
    if (!Number(r.changes)) return reply.code(404).send({ error: 'not_found' });
    addRevision(db, req.session?.username ?? 'unknown', `Окно обслуживания #${id} удалено`);
    return { ok: true };
  });
}
