// Движок инцидентов: чистые функции над Db, время приходит параметром.
import type { Db } from '../db/index.ts';

export interface Ctx {
  now: Date;
  /** topology.monitoring.points */
  points: string[];
  defaults: { interval_s: number; failure: number; success: number };
  /** Серверы применённой топологии (имена Komodo); undefined: топологии нет, серверы не отсеиваются. */
  servers?: string[];
  /** Объект сервиса по имени стека Komodo (из применённой топологии): service:<сервер>:<модуль>.<роль>; null: стек не наш. */
  stackObject?: (server: string, stack: string) => string | null;
  /** Точка -> объект стека её роли monitoring (service:<сервер>:<модуль>.<роль>): открытый инцидент стека делает точку недоступной. */
  pointStacks?: Record<string, string>;
}

interface Check {
  updated_at: string;
  id: string;
  source: 'gatus' | 'orbit' | 'komodo';
  object: string;
  depends: string;
  title: string;
  location: string;
  interval_s: number;
  failure_threshold: number;
  success_threshold: number;
  gatus_key: string | null;
  /** JSON: точки, где проверка отрендерена; пусто = все точки топологии. */
  points?: string;
}
interface Sig { check_id: string; point: string; state: 'ok' | 'fail' | 'unknown'; fails: number; oks: number; first_fail_at: string | null }
interface Incident { id: number; object: string; state: 'open' | 'closed' | 'absorbed'; cause_check: string; title: string; started_at: string; closed_at: string | null; parent_id: number | null; level: 'warning' | 'critical' | null; message: string }

const FLAP_MS = 10 * 60_000;
/** Срок хранения входящих событий и уведомлений; инциденты не удаляются. */
const KEEP_MS = 30 * 86_400_000;
/** Сколько интервалов проверки прежний итог считается свежим: пропущенный проход не должен давать мигание. */
const STALE_INTERVALS = 10;
const iso = (d: Date) => d.toISOString();
const rows = <T>(db: Db, sql: string, ...p: (string | number)[]) => db.prepare(sql).all(...p) as unknown as T[];
const row = <T>(db: Db, sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) as unknown as T | undefined;
const getCheck = (db: Db, id: string) => row<Check>(db, 'SELECT * FROM checks WHERE id = ?', id);
const dependsOf = (c: Check): string[] => JSON.parse(c.depends) as string[];

// ---------- состояние проверки по точкам ----------

/** Точка недоступна, если открыт инцидент monitoring:<точка> или server:<точка>. */
function pointDown(db: Db, ctx: Ctx, point: string): boolean {
  // нечитаемая точка (statuses не получены) в кворум не входит: её сигналы unknown, отказ на другой точке не должен теряться
  if (row(db, 'SELECT 1 FROM point_status WHERE point = ? AND readable = 0', point)) return true;
  return !!row(db, "SELECT 1 FROM incidents WHERE state = 'open' AND object IN (?, ?, ?)", `monitoring:${point}`, `server:${point}`, ctx.pointStacks?.[point] ?? '');
}

type Eff = 'ok' | 'fail' | 'unknown';
/** Итог проверки с учётом точек и «предупреждение наблюдения» (fail только в части точек). */
function effective(db: Db, ctx: Ctx, c: Check): { state: Eff; warning: boolean } {
  const sigs = rows<Sig>(db, 'SELECT * FROM signals WHERE check_id = ?', c.id);
  if (c.source !== 'gatus') return { state: sigs[0]?.state ?? 'unknown', warning: false };
  const live = (pts: string[]) => pts.filter((p) => !pointDown(db, ctx, p));
  const own = c.points ? (JSON.parse(c.points) as string[]) : [];
  // кворум по точкам проверки; при пустом списке по всем точкам топологии
  const states = live(own.length ? ctx.points.filter((p) => own.includes(p)) : ctx.points).map((p) => sigs.find((s) => s.point === p)?.state ?? 'unknown');
  if (!states.length) return { state: 'unknown', warning: false };
  const fails = states.filter((s) => s === 'fail').length;
  if (fails === states.length) return { state: 'fail', warning: false };
  if (states.includes('ok')) return { state: 'ok', warning: fails > 0 };
  return { state: 'unknown', warning: fails > 0 };
}

// ---------- окна обслуживания ----------

interface Win { starts_at: string; duration_minutes: number; repeat: 'none' | 'daily' | 'weekly'; scope: string }
function windowActive(w: Win, now: Date): boolean {
  const start = Date.parse(w.starts_at);
  const dur = w.duration_minutes * 60_000;
  const period = w.repeat === 'daily' ? 86_400_000 : w.repeat === 'weekly' ? 7 * 86_400_000 : 0;
  const t = now.getTime();
  if (t < start) return false;
  const k = period ? Math.floor((t - start) / period) : 0;
  return t < start + k * period + dur;
}
function suppressed(db: Db, now: Date, object: string, depends: string[]): boolean {
  return rows<Win>(db, 'SELECT * FROM maintenance_windows').some((w) => {
    if (!windowActive(w, now)) return false;
    const scope = JSON.parse(w.scope) as string[];
    return !scope.length || scope.includes(object) || depends.some((d) => scope.includes(d));
  });
}

// ---------- очередь уведомлений ----------

function notify(db: Db, ctx: Ctx, kind: string, inc: Incident, extra: Record<string, unknown> = {}) {
  const cause = getCheck(db, inc.cause_check);
  const skipped = rows<{ title: string }>(
    db,
    "SELECT c.title FROM incident_signals s JOIN checks c ON c.id = s.check_id WHERE s.incident_id = ? AND s.role = 'skipped'",
    inc.id,
  ).map((s) => ({ check_title: s.title }));
  const payload: Record<string, unknown> = {
    incident_id: inc.id, object: inc.object, title: inc.title, location: cause?.location ?? '',
    started_at: inc.started_at, level: inc.level ?? undefined, ...extra,
  };
  if (inc.state === 'open') payload.message = inc.message || row<{ message: string }>(db, "SELECT message FROM signals WHERE check_id = ? AND state = 'fail' AND message <> ''", inc.cause_check)?.message;
  if (kind === 'incident.open' || kind === 'incident.reopen') payload.count_7d = row<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM incidents WHERE object = ? AND started_at >= ?', inc.object, iso(new Date(ctx.now.getTime() - 7 * 86_400_000)))!.n;
  if (skipped.length) payload.skipped = skipped;
  if (inc.closed_at && inc.state === 'closed') {
    payload.closed_at = inc.closed_at;
    payload.duration_s = Math.round((Date.parse(inc.closed_at) - Date.parse(inc.started_at)) / 1000);
  }
  const t = iso(ctx.now);
  db.prepare('INSERT INTO notify_queue (kind, payload, created_at, next_at) VALUES (?, ?, ?, ?)').run(kind, JSON.stringify(payload), t, t);
}

// ---------- ядро ----------

const active = (db: Db, object: string) =>
  row<Incident>(db, "SELECT * FROM incidents WHERE object = ? AND state IN ('open', 'absorbed') ORDER BY id DESC LIMIT 1", object);

function firstFail(db: Db, c: Check, ctx: Ctx): string {
  const t = rows<Sig>(db, "SELECT * FROM signals WHERE check_id = ? AND state = 'fail' AND first_fail_at IS NOT NULL", c.id)
    .map((s) => s.first_fail_at!).sort()[0];
  return t ?? iso(ctx.now);
}

function addSignal(db: Db, ctx: Ctx, incident: number, c: Check, role: 'cause' | 'member' | 'skipped') {
  // снятая в unchecked проверка (skipped), упав снова, опять держит инцидент
  db.prepare(`INSERT INTO incident_signals (incident_id, check_id, point, role, at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (incident_id, check_id, point) DO UPDATE SET role = excluded.role WHERE role = 'skipped' AND excluded.role = 'member'`)
    .run(incident, c.id, '', role, iso(ctx.now));
}

function closeIncident(db: Db, ctx: Ctx, inc: Incident, reason?: string) {
  db.prepare("UPDATE incidents SET state = 'closed', closed_at = ? WHERE id = ?").run(iso(ctx.now), inc.id);
  const closed = row<Incident>(db, 'SELECT * FROM incidents WHERE id = ?', inc.id)!;
  if (inc.state === 'open') notify(db, ctx, 'incident.close', closed, reason ? { reason } : {});
  // Сигналы зависимых устарели: пока родитель стоял, их отказы могли быть следствием. Неуспешные сбрасываются в
  // «неизвестно» и откроют инцидент только по свежему событию/результату (с порогом заново). Поглощённые закрываются
  // молча; если отказ жив, свежий сигнал откроет инцидент уже с уведомлением.
  const stale = (checkId: string) =>
    db.prepare("UPDATE signals SET state = 'unknown', fails = 0, oks = 0, first_fail_at = NULL, changed_at = ? WHERE check_id = ? AND state = 'fail'").run(iso(ctx.now), checkId);
  // вся цепочка поглощённых вниз, иначе потомок навсегда остаётся absorbed при закрытом родителе
  const release = (id: number) => {
    for (const sk of rows<{ check_id: string }>(db, "SELECT check_id FROM incident_signals WHERE incident_id = ? AND role = 'skipped'", id)) stale(sk.check_id);
    for (const ch of rows<Incident>(db, "SELECT * FROM incidents WHERE parent_id = ? AND state = 'absorbed'", id)) {
      db.prepare("UPDATE incidents SET state = 'closed', closed_at = ? WHERE id = ?").run(iso(ctx.now), ch.id);
      for (const m of rows<{ check_id: string }>(db, "SELECT DISTINCT check_id FROM incident_signals WHERE incident_id = ? AND role IN ('cause', 'member')", ch.id)) stale(m.check_id);
      release(ch.id);
    }
  };
  release(inc.id);
}

/** Объекты-предки по depends транзитивно (через depends проверок объектов-родителей из каталога). */
function ancestors(db: Db, depends: string[]): string[] {
  const seen: string[] = [];
  const queue = [...depends];
  while (queue.length) {
    const o = queue.shift()!;
    if (seen.includes(o)) continue;
    seen.push(o);
    for (const c of rows<Check>(db, 'SELECT * FROM checks WHERE object = ?', o)) queue.push(...dependsOf(c));
  }
  return seen;
}

/** Уровень и текст инцидента ресурса по самой тяжёлой из его живых тревог; рост до «Срочно» уведомляет. */
function refreshResource(db: Db, ctx: Ctx, id: number) {
  const inc = row<Incident>(db, 'SELECT * FROM incidents WHERE id = ?', id)!;
  if (!inc.object.startsWith('resource:')) return;
  const sigs = rows<{ state: string; message: string; level: string }>(
    db,
    `SELECT s.state, s.message, s.level FROM incident_signals i JOIN signals s ON s.check_id = i.check_id
     WHERE i.incident_id = ? AND i.role IN ('cause', 'member') ORDER BY s.level = 'critical' DESC`,
    id,
  );
  const s = sigs.find((x) => x.state === 'fail');
  if (!s) return;
  let level: 'warning' | 'critical' = s.level === 'critical' ? 'critical' : 'warning';
  // пока часть тревог «неизвестна» (Komodo недоступен), уровень не падает: иначе их возврат уведомил бы повторно
  if (inc.level === 'critical' && sigs.some((x) => x.state === 'unknown')) level = 'critical';
  const raised = inc.level === 'warning' && level === 'critical' && inc.state === 'open';
  // под окном обслуживания уровень не растёт: первый tick после окна поднимет его и уведомит
  if (raised && suppressed(db, ctx.now, inc.object, ancestors(db, dependsOf(getCheck(db, inc.cause_check)!)))) return;
  db.prepare('UPDATE incidents SET level = ?, message = ? WHERE id = ?').run(level, s.message, id);
  if (raised) notify(db, ctx, 'incident.critical', { ...inc, level, message: s.message });
}

/** Приводит инциденты в соответствие с текущим состоянием проверки. */
function reevaluate(db: Db, ctx: Ctx, checkId: string, closeReason?: string) {
  const c = getCheck(db, checkId);
  if (!c) return;
  const eff = effective(db, ctx, c).state;
  const held = rows<Incident>(
    db,
    `SELECT i.* FROM incidents i JOIN incident_signals s ON s.incident_id = i.id
     WHERE s.check_id = ? AND s.role IN ('cause', 'member') AND i.state IN ('open', 'absorbed')`,
    checkId,
  );
  if (eff === 'ok') {
    for (const inc of held) {
      const members = rows<{ check_id: string }>(db, "SELECT DISTINCT check_id FROM incident_signals WHERE incident_id = ? AND role IN ('cause', 'member')", inc.id);
      if (members.every((m) => { const mc = getCheck(db, m.check_id); return !mc || effective(db, ctx, mc).state === 'ok'; } /* снятая проверка инцидент не держит */)) closeIncident(db, ctx, inc, closeReason);
      else refreshResource(db, ctx, inc.id); // текст от восстановившейся тревоги не остаётся
    }
    return;
  }
  if (eff !== 'fail') return;
  if (held.length) return held.forEach((i) => refreshResource(db, ctx, i.id));

  const deps = dependsOf(c);
  const own = active(db, c.object);
  if (own) {
    addSignal(db, ctx, own.id, c, 'member');
    return refreshResource(db, ctx, own.id);
  }
  for (const d of ancestors(db, deps)) {
    let parent = active(db, d);
    // у поглощённого инцидента сигнал прикрепляется к его корню
    while (parent?.state === 'absorbed' && parent.parent_id) parent = row<Incident>(db, 'SELECT * FROM incidents WHERE id = ?', parent.parent_id);
    if (parent?.state === 'open') return addSignal(db, ctx, parent.id, c, 'skipped');
  }
  if (suppressed(db, ctx.now, c.object, ancestors(db, deps))) return;

  const last = row<Incident>(db, "SELECT * FROM incidents WHERE object = ? AND state = 'closed' AND cause_check = ? ORDER BY closed_at DESC LIMIT 1", c.object, c.id);
  // объединяется повторное открытие «того же инцидента», то есть с той же причиной; другая причина на том же объекте даёт новый
  if (last?.closed_at && ctx.now.getTime() - Date.parse(last.closed_at) <= FLAP_MS) {
    // уровень и текст прежнего открытия не переносятся: новое начинается с уровня новой тревоги
    db.prepare("UPDATE incidents SET state = 'open', closed_at = NULL, reopen_count = reopen_count + 1, level = NULL, message = '' WHERE id = ?").run(last.id);
    addSignal(db, ctx, last.id, c, 'member');
    refreshResource(db, ctx, last.id);
    const reopened = row<Incident>(db, 'SELECT * FROM incidents WHERE id = ?', last.id)!;
    notify(db, ctx, 'incident.reopen', reopened);
    return absorbDependents(db, ctx, reopened);
  }

  const r = db.prepare('INSERT INTO incidents (object, state, cause_check, title, started_at, opened_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(c.object, 'open', c.id, c.title, firstFail(db, c, ctx), iso(ctx.now));
  const id = Number(r.lastInsertRowid);
  addSignal(db, ctx, id, c, 'cause');
  refreshResource(db, ctx, id);
  const inc = row<Incident>(db, 'SELECT * FROM incidents WHERE id = ?', id)!;
  notify(db, ctx, 'incident.open', inc);
  absorbDependents(db, ctx, inc);
}

/** Зависимые объекты, открытые раньше родителя, поглощаются. */
function absorbDependents(db: Db, ctx: Ctx, inc: Incident) {
  for (const o of rows<Incident>(db, "SELECT * FROM incidents WHERE state = 'open' AND id <> ?", inc.id)) {
    const oc = getCheck(db, o.cause_check);
    if (oc && ancestors(db, dependsOf(oc)).includes(inc.object)) {
      db.prepare("UPDATE incidents SET state = 'absorbed', parent_id = ? WHERE id = ?").run(inc.id, o.id);
      notify(db, ctx, 'incident.absorbed', { ...o, state: 'absorbed' }, { cause: { incident_id: inc.id, object: inc.object, title: inc.title } });
    }
  }
}

function setSignal(db: Db, ctx: Ctx, checkId: string, point: string, state: Eff, o: { message?: string; level?: string; alert?: string; fails?: number; oks?: number; firstFail?: string } = {}) {
  const prev = row<Sig>(db, 'SELECT * FROM signals WHERE check_id = ? AND point = ?', checkId, point);
  const changed = !prev || prev.state !== state;
  const ff = state === 'fail' ? (prev?.state === 'fail' && prev.first_fail_at ? prev.first_fail_at : o.firstFail ?? iso(ctx.now)) : null;
  db.prepare(
    `INSERT INTO signals (check_id, point, state, message, level, alert_id, fails, oks, first_fail_at, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (check_id, point) DO UPDATE SET state = excluded.state, message = excluded.message, level = excluded.level,
       alert_id = CASE WHEN excluded.alert_id = '' THEN alert_id ELSE excluded.alert_id END, fails = excluded.fails,
       oks = excluded.oks, first_fail_at = excluded.first_fail_at, changed_at = CASE WHEN ? THEN excluded.changed_at ELSE changed_at END`,
  ).run(checkId, point, state, o.message ?? '', o.level ?? '', o.alert ?? '', o.fails ?? prev?.fails ?? 0, o.oks ?? prev?.oks ?? 0, ff, iso(ctx.now), changed ? 1 : 0);
}

// ---------- входы ----------

function recordGatusImpl(db: Db, ctx: Ctx, e: { point: string; group?: string; name?: string; state: 'TRIGGERED' | 'RESOLVED'; id: string }): boolean {
  const c = getCheck(db, e.id);
  if (!c) return false;
  const fail = e.state === 'TRIGGERED';
  const first = iso(new Date(ctx.now.getTime() - (c.failure_threshold - 1) * c.interval_s * 1000));
  // серия неудач началась при лежащем предке: решает сверка по результатам после его восстановления
  // сигнал точки при этом «неизвестно», а не прежнее «ок»: экран не должен показывать здоровье, которого мы не знаем
  if (fail && Date.parse(first) <= parentRecoveredAt(db, c) && !active(db, c.object)) {
    setSignal(db, ctx, c.id, e.point, 'unknown');
    return true;
  }
  setSignal(db, ctx, c.id, e.point, fail ? 'fail' : 'ok', { firstFail: first });
  reevaluate(db, ctx, c.id);
  return true;
}

export interface OrbitSignal {
  id: string; object: string; depends?: string[]; title: string; location?: string; ok: boolean; unchecked?: boolean; message: string;
  first_fail_at?: string; failure?: number; success?: number; interval_s?: number;
}
function recordOrbitImpl(db: Db, ctx: Ctx, s: OrbitSignal): void {
  // сигнал Orbit без текста причины недопустим: инцидент с пустым message ничего не объясняет
  if (!s.message?.trim()) s = { ...s, message: s.ok ? 'проверка пройдена' : 'проверка не прошла, источник не указал причину' };
  db.prepare(
    `INSERT INTO checks (id, source, object, depends, title, location, interval_s, failure_threshold, success_threshold, updated_at)
     VALUES (?, 'orbit', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET object = excluded.object, depends = excluded.depends, title = excluded.title, location = excluded.location,
       interval_s = excluded.interval_s, failure_threshold = excluded.failure_threshold, success_threshold = excluded.success_threshold, updated_at = excluded.updated_at`,
  ).run(s.id, s.object, JSON.stringify(s.depends ?? []), s.title, s.location ?? '', s.interval_s ?? ctx.defaults.interval_s,
    s.failure ?? ctx.defaults.failure, s.success ?? ctx.defaults.success, iso(ctx.now));
  const c = getCheck(db, s.id)!;
  if (s.unchecked) {
    if (heldBy(db, s.id)) {
      // проверить больше нечем: инцидент без других живых причин закрывается, остальные держат его сами
      setSignal(db, ctx, s.id, '', 'ok', { message: s.message, fails: 0, oks: 0 });
      reevaluate(db, ctx, s.id, 'проверка больше не выполняется');
      db.prepare("UPDATE incident_signals SET role = 'skipped' WHERE check_id = ? AND role IN ('cause', 'member') AND incident_id IN (SELECT id FROM incidents WHERE state IN ('open', 'absorbed'))").run(s.id);
    }
    return setSignal(db, ctx, s.id, '', 'unknown', { message: s.message, fails: 0, oks: 0 });
  }
  const prev = row<Sig>(db, "SELECT * FROM signals WHERE check_id = ? AND point = ''", s.id);
  // неудачи, накопленные при лежащем предке, его следствие: после восстановления серия начинается заново
  const stale = prev?.state !== 'fail' && !!prev?.fails && !!prev.first_fail_at && Date.parse(prev.first_fail_at) <= parentRecoveredAt(db, c);
  const fails = s.ok ? 0 : (stale ? 0 : prev?.fails ?? 0) + 1;
  const oks = s.ok ? (prev?.oks ?? 0) + 1 : 0;
  let state: Eff = prev?.state ?? 'unknown';
  if (fails >= c.failure_threshold) state = 'fail';
  else if (oks >= c.success_threshold) state = 'ok';
  const firstFail = fails === 1 ? s.first_fail_at ?? iso(ctx.now) : prev?.first_fail_at ?? undefined;
  setSignal(db, ctx, s.id, '', state, { message: s.message, fails, oks, firstFail });
  // first_fail_at хранится и при накоплении неудач до порога
  if (state !== 'fail' && fails > 0) db.prepare("UPDATE signals SET first_fail_at = ? WHERE check_id = ? AND point = ''").run(firstFail ?? null, s.id);
  reevaluate(db, ctx, s.id);
}

export interface KomodoAlert {
  _id?: { $oid?: string }; ts?: number; resolved?: boolean; target?: { type?: string; id?: string };
  data?: { type?: string; data?: Record<string, unknown> };
  /** OK | WARNING | CRITICAL; растёт у той же тревоги (тот же _id). */
  level?: string;
}
export function komodoDedupKey(a: KomodoAlert): string {
  return `${a._id?.$oid ?? `${a.data?.type}+${a.target?.id}+${a.ts}`}:${a.resolved ? 1 : 0}:${a.level ?? ''}`;
}

/** StackState Komodo: отказ только stopped/down/dead/unhealthy/paused; переходные состояния null. */
function stackState(to: string): Eff | null {
  const t = to.toLowerCase();
  return t === 'running' ? 'ok' : t === 'unknown' ? 'unknown' : ['stopped', 'down', 'dead', 'unhealthy', 'paused'].includes(t) ? 'fail' : null;
}

/** «занято 81%»; пусто, если объём неизвестен. */
function usage(d: Record<string, unknown>): string {
  const p = d.percentage ?? (Number(d.total_gb) ? (Number(d.used_gb) / Number(d.total_gb)) * 100 : undefined);
  // диск называется по точке монтирования: при двух дисках иначе непонятно, какой занят
  return p === undefined ? '' : `занято ${Math.round(Number(p))}%${d.path ? ` на ${String(d.path)}` : ''}`;
}

const KIND: Record<string, [string, string]> = { ServerCpu: ['cpu', 'CPU'], ServerMem: ['mem', 'память'], ServerDisk: ['disk', 'диск'] };

// ContainerStateChange сигнала не даёт: пишется только в events (событие не приходило, формат не проверен).
/** Определяет проверку Komodo по тревоге; создаёт строку каталога, если её нет. null: тип не ведёт сигналов. */
function komodoCheck(db: Db, ctx: Ctx, a: KomodoAlert): { id: string; state: Eff; message?: string; level?: string } | null {
  const d = a.data?.data ?? {};
  const name = String(d.name ?? '');
  const type = a.data?.type ?? '';
  let id: string; let object: string; let depends: string[] = []; let title = ''; let state: Eff;
  let load: { message: string; level: string } | undefined;
  if (!name) return null;
  // тревога по серверу вне топологии: иначе снятая проверка тут же появится снова
  if (type !== 'StackStateChange' && ctx.servers && !ctx.servers.includes(name)) return null;
  if (type === 'ServerUnreachable') {
    id = `komodo.server.${name}`; object = `server:${name}`; title = 'Сервер недоступен (Komodo)'; state = a.resolved ? 'ok' : 'fail';
  } else if (type === 'StackStateChange') {
    id = `komodo.stack.${name}`;
    const server = String(d.server_name ?? '');
    // StackState Komodo: отказ только stopped/down/dead/unhealthy/paused;
    // deploying, restarting, created, removing и прочие переходные не дают ложный инцидент при каждом применении
    const st = stackState(String(d.to ?? ''));
    if (!st) return null;
    // план сам останавливает этот стек (удаление роли, смена ingress). Если применение сорвётся, отказ заметит сверка состояния
    if (st === 'fail' && db.prepare(
      "SELECT 1 FROM procedures p, json_each(p.details, '$.plan.steps') s WHERE p.kind = 'apply' AND p.status = 'running' AND json_extract(s.value, '$.id') IN (?, ?)",
    ).get(`${name}:stack.remove`, `${name}:ingress.switch`)) return null;
    state = st;
    const o = ctx.stackObject?.(server, name);
    const ex = getCheck(db, id);
    if (ex) {
      object = '';
      if (o && ex.object !== o) {
        // каталог со старым объектом переписывается на service:<сервер>:<модуль>.<роль>
        db.prepare('UPDATE checks SET object = ?, depends = ?, updated_at = ? WHERE id = ?').run(o, JSON.stringify([`server:${server}`]), iso(ctx.now), id);
      } else if (!o && ex.object === `service:${server}:${name}`) {
        // старая запись неизвестного стека: убрать вместе с сигналом
        db.prepare('DELETE FROM signals WHERE check_id = ?').run(id);
        db.prepare('DELETE FROM checks WHERE id = ?').run(id);
        return null;
      }
    } else {
      if (!o) return null; // неизвестный стек: только журнал events
      object = o; depends = [`server:${server}`]; title = `Стек ${name}`;
    }
  } else if (KIND[type]) {
    const [kind, label] = KIND[type];
    // у дисков проверка на каждый путь: закрытие тревоги одного не закрывает сбой другого
    id = `komodo.resource.${name}.${kind}${kind === 'disk' ? `:${String(d.path ?? '')}` : ''}`; object = `resource:${name}:${kind}`; depends = [`server:${name}`];
    title = `Ресурс ${label}${kind === 'disk' && d.path ? ` ${String(d.path)}` : ''}: ${name}`; state = a.resolved ? 'ok' : 'fail';
    load = { message: usage(d), level: a.level === 'CRITICAL' ? 'critical' : 'warning' };
  } else return null;
  if (object) {
    db.prepare(
      `INSERT OR IGNORE INTO checks (id, source, object, depends, title, location, interval_s, failure_threshold, success_threshold, updated_at)
       VALUES (?, 'komodo', ?, ?, ?, '', ?, ?, ?, ?)`,
    ).run(id, object, JSON.stringify(depends), title, ctx.defaults.interval_s, ctx.defaults.failure, ctx.defaults.success, iso(ctx.now));
  }
  return { id, state, ...load };
}

function recordKomodoImpl(db: Db, ctx: Ctx, a: KomodoAlert): boolean {
  const k = komodoCheck(db, ctx, a);
  if (!k) return false;
  const alert = a._id?.$oid;
  if (k.level && alert && !a.resolved) {
    // опоздавший вебхук той же тревоги: она уже закрыта или уже «Срочно» (уровень одной тревоги только растёт)
    const prev = row<{ state: string; level: string; alert_id: string }>(db, "SELECT state, level, alert_id FROM signals WHERE check_id = ? AND point = ''", k.id);
    if (prev?.alert_id === alert && (prev.state === 'ok' || (prev.level === 'critical' && k.level !== 'critical'))) return true;
  }
  setSignal(db, ctx, k.id, '', k.state, { message: k.message, level: k.level, alert, firstFail: iso(new Date(a.ts ?? ctx.now.getTime())) });
  reevaluate(db, ctx, k.id);
  return true;
}

/** Всё, что раньше этого момента (мс), для проверки устарело. */
const staleBefore = (ctx: Ctx, c: Check) => ctx.now.getTime() - STALE_INTERVALS * Math.max(c.interval_s, ctx.defaults.interval_s) * 1000;

function tickImpl(db: Db, ctx: Ctx): void {
  // хук давно не сообщал о проверке: прежний итог больше не факт (updated_at пишет каждый recordOrbit)
  for (const c of rows<Check>(db, "SELECT * FROM checks WHERE source = 'orbit'")) {
    if (Date.parse(c.updated_at) < staleBefore(ctx, c)) setSignal(db, ctx, c.id, '', 'unknown', { message: 'проверка давно не выполнялась', fails: 0, oks: 0 });
  }
  for (const c of rows<Check>(db, 'SELECT * FROM checks')) reevaluate(db, ctx, c.id);
  // все проверки инцидента сняты (удалили связь или стек): закрыть его больше некому
  for (const inc of rows<Incident>(db, `SELECT * FROM incidents i WHERE i.state = 'open' AND NOT EXISTS (
    SELECT 1 FROM incident_signals s JOIN checks c ON c.id = s.check_id WHERE s.incident_id = i.id AND s.role IN ('cause', 'member'))`)) closeIncident(db, ctx, inc, 'проверка снята');
  const old = iso(new Date(ctx.now.getTime() - KEEP_MS));
  db.prepare('DELETE FROM events WHERE received_at < ?').run(old);
  db.prepare('DELETE FROM notify_queue WHERE created_at < ?').run(old); // по created_at: у недоставленных sent_at пуст
}

// ---------- сверка ----------

export interface GatusStatus { key: string; results?: { success: boolean; timestamp?: string }[] }

/** Время последнего закрытия инцидента на объекте-предке проверки (мс) или 0. */
function parentRecoveredAt(db: Db, c: Check): number {
  const objs = ancestors(db, dependsOf(c));
  if (!objs.length) return 0;
  const r = row<{ t: string | null }>(db, `SELECT MAX(closed_at) AS t FROM incidents WHERE object IN (${objs.map(() => '?').join(',')})`, ...objs);
  return r?.t ? Date.parse(r.t) : 0;
}

/** statuses = null: точка недоступна, её сигналы «неизвестно». */
function reconcileGatusImpl(db: Db, ctx: Ctx, point: string, statuses: GatusStatus[] | null): void {
  db.prepare('INSERT INTO point_status (point, readable, at) VALUES (?, ?, ?) ON CONFLICT (point) DO UPDATE SET readable = excluded.readable, at = excluded.at').run(point, statuses === null ? 0 : 1, iso(ctx.now));
  for (const c of rows<Check>(db, "SELECT * FROM checks WHERE source = 'gatus'")) {
    if (statuses === null) { setSignal(db, ctx, c.id, point, 'unknown'); reevaluate(db, ctx, c.id); continue; }
    let res = statuses.find((s) => s.key === c.gatus_key)?.results ?? [];
    const newest = res.at(-1);
    if (!newest || Date.parse(newest.timestamp ?? '') < staleBefore(ctx, c)) {
      // без строки сигнала и так «неизвестно»; не заводим её для точек, где проверки нет
      if (row(db, "SELECT 1 FROM signals WHERE check_id = ? AND point = ? AND state <> 'unknown'", c.id, point)) {
        setSignal(db, ctx, c.id, point, 'unknown');
        reevaluate(db, ctx, c.id);
      }
      continue;
    }
    // после сброса сигнала в unknown (закрытие родителя, недоступная точка) верны только результаты позже сброса
    const prev = row<Sig & { changed_at: string }>(db, 'SELECT * FROM signals WHERE check_id = ? AND point = ?', c.id, point);
    if (prev?.state === 'unknown') res = res.filter((r) => Date.parse(r.timestamp ?? '') > Date.parse(prev.changed_at));
    // и только позже последнего восстановления предка: отказы при лежащем родителе его следствие, даже если сигнала
    // ещё не было или он не дошёл до порога (пример: сервер панели закрылся, через 1 с открылись его сайты)
    const recovered = parentRecoveredAt(db, c);
    if (recovered) res = res.filter((r) => Date.parse(r.timestamp ?? '') > recovered);
    const tail = (n: number) => (res.length >= n ? res.slice(-n) : []);
    const okRun = tail(c.success_threshold);
    const failRun = tail(c.failure_threshold);
    if (okRun.length && okRun.every((r) => r.success)) setSignal(db, ctx, c.id, point, 'ok');
    else if (failRun.length && failRun.every((r) => !r.success)) setSignal(db, ctx, c.id, point, 'fail', { firstFail: failRun[0].timestamp ?? iso(ctx.now) });
    else continue;
    reevaluate(db, ctx, c.id);
  }
}

export interface StackInfo { server: string; stack: string; state: string }

/** openAlerts = null: Komodo недоступен. stacks: текущие состояния стеков (undefined: не сверять; null: недоступны, сигналы стеков unknown). */
function reconcileKomodoImpl(db: Db, ctx: Ctx, openAlerts: KomodoAlert[] | null, stacks?: StackInfo[] | null): void {
  if (stacks === null) {
    for (const c of rows<Check>(db, "SELECT * FROM checks WHERE id LIKE 'komodo.stack.%'")) { setSignal(db, ctx, c.id, '', 'unknown'); reevaluate(db, ctx, c.id); }
  }
  for (const st of stacks ?? []) {
    const k = komodoCheck(db, ctx, { resolved: true, data: { type: 'StackStateChange', data: { name: st.stack, server_name: st.server, to: st.state } } });
    if (!k) continue;
    setSignal(db, ctx, k.id, '', k.state);
    reevaluate(db, ctx, k.id);
  }
  // стека больше нет в топологии (снят с управления, роль убрана): Komodo о нём уже не сообщит
  if (ctx.stackObject) {
    for (const c of rows<Check>(db, "SELECT * FROM checks WHERE id LIKE 'komodo.stack.%'")) {
      const server = dependsOf(c).find((d) => d.startsWith('server:'))?.slice('server:'.length);
      if (server && !ctx.stackObject(server, c.id.slice('komodo.stack.'.length))) dropCheck(db, ctx, c.id);
    }
  }
  // стек вне списка (пропал из ListStacks или без проекта compose): прежнее «ок» больше нечем подтвердить
  if (stacks) {
    const seen = new Set(stacks.map((st) => `komodo.stack.${st.stack}`));
    for (const s of rows<Sig>(db, "SELECT * FROM signals WHERE check_id LIKE 'komodo.stack.%' AND state = 'ok'")) {
      if (!seen.has(s.check_id)) setSignal(db, ctx, s.check_id, '', 'unknown');
    }
  }
  const serverSql = "SELECT * FROM checks WHERE source = 'komodo' AND (id LIKE 'komodo.server.%' OR id LIKE 'komodo.resource.%')";
  // сервера больше нет в топологии: тревоги по нему не придут ни «открытыми», ни «закрытыми»
  if (ctx.servers) {
    for (const c of rows<Check>(db, serverSql)) if (!ctx.servers.includes(c.object.split(':')[1]!)) dropCheck(db, ctx, c.id);
  }
  const serverChecks = rows<Check>(db, serverSql);
  if (openAlerts === null) {
    for (const c of serverChecks) { setSignal(db, ctx, c.id, '', 'unknown'); reevaluate(db, ctx, c.id); }
    return;
  }
  const open = new Set<string>();
  for (const a of openAlerts) {
    if (a.resolved !== false || !a.data?.type || a.data.type === 'StackStateChange') continue;
    const k = komodoCheck(db, ctx, a);
    if (!k) continue;
    open.add(k.id);
    // список прочитан раньше, чем пришёл вебхук о «Срочно»: уровень одной тревоги только растёт
    const prev = row<{ state: string; level: string; alert_id: string }>(db, "SELECT state, level, alert_id FROM signals WHERE check_id = ? AND point = ''", k.id);
    if (prev?.state === 'fail' && prev.level === 'critical' && k.level !== 'critical' && prev.alert_id === a._id?.$oid) continue;
    setSignal(db, ctx, k.id, '', 'fail', { message: k.message, level: k.level, alert: a._id?.$oid, firstFail: iso(new Date(a.ts ?? ctx.now.getTime())) });
    reevaluate(db, ctx, k.id);
  }
  for (const c of serverChecks) {
    if (open.has(c.id)) continue;
    setSignal(db, ctx, c.id, '', 'ok');
    reevaluate(db, ctx, c.id);
    // прежняя общая проверка дисков (без пути) больше не получит тревог: удаляется, когда отпустит инцидент
    if (c.id.endsWith('.disk') && c.id.startsWith('komodo.resource.') && !heldBy(db, c.id)) dropCheck(db, ctx, c.id);
  }
}

// Обработка одного события в одной транзакции: сбой не оставляет половину изменений.
function atomic<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export const recordGatus = (db: Db, ctx: Ctx, e: Parameters<typeof recordGatusImpl>[2]) => atomic(db, () => recordGatusImpl(db, ctx, e));
/** Сигналы Orbit объекта (проверки source='orbit') -> unknown: источник не выполнен. Открытый инцидент не закрывается, закроется по ok. */
function orbitUnknownImpl(db: Db, ctx: Ctx, object: string, message: string): void {
  for (const c of rows<{ id: string }>(db, "SELECT id FROM checks WHERE source = 'orbit' AND object = ?", object)) {
    setSignal(db, ctx, c.id, '', 'unknown', { message, fails: 0, oks: 0 });
    reevaluate(db, ctx, c.id);
  }
}
/** Проверки хуков, о которых полный цикл хуков больше не сообщает (сменился протокол связи, убран служебный пользователь,
 *  удалена связь): удаляются, иначе экран навсегда показывает последний итог. Инцидент, который держит такая проверка,
 *  закрывается с пометкой «проверка снята» (уведомление уходит как обычно); если его держат ещё и живые проверки, она остаётся. */
function pruneOrbitImpl(db: Db, ctx: Ctx, keep: Set<string>): void {
  for (const { id } of rows<{ id: string }>(db, "SELECT id FROM checks WHERE source = 'orbit'")) if (!keep.has(id)) dropCheck(db, ctx, id);
}

function heldBy(db: Db, id: string): boolean {
  return !!row(db, "SELECT 1 AS x FROM incident_signals s JOIN incidents i ON i.id = s.incident_id WHERE s.check_id = ? AND s.role IN ('cause', 'member') AND i.state IN ('open', 'absorbed')", id);
}

function dropCheck(db: Db, ctx: Ctx, id: string): void {
  if (heldBy(db, id)) {
    setSignal(db, ctx, id, '', 'ok', { message: 'проверка снята', fails: 0, oks: 0 });
    reevaluate(db, ctx, id, 'проверка снята');
    if (heldBy(db, id)) return;
  }
  db.prepare('DELETE FROM signals WHERE check_id = ?').run(id);
  db.prepare('DELETE FROM checks WHERE id = ?').run(id);
}
export const pruneOrbit = (db: Db, ctx: Ctx, keep: Set<string>) => atomic(db, () => pruneOrbitImpl(db, ctx, keep));
export const recordOrbitUnknown = (db: Db, ctx: Ctx, object: string, message: string) => atomic(db, () => orbitUnknownImpl(db, ctx, object, message));
export const recordOrbit = (db: Db, ctx: Ctx, s: OrbitSignal) => atomic(db, () => recordOrbitImpl(db, ctx, s));
export const recordKomodo = (db: Db, ctx: Ctx, a: KomodoAlert) => atomic(db, () => recordKomodoImpl(db, ctx, a));
export const tick = (db: Db, ctx: Ctx) => atomic(db, () => tickImpl(db, ctx));
export const reconcileGatus = (db: Db, ctx: Ctx, point: string, st: GatusStatus[] | null) => atomic(db, () => reconcileGatusImpl(db, ctx, point, st));
export const reconcileKomodo = (db: Db, ctx: Ctx, a: KomodoAlert[] | null, stacks?: StackInfo[] | null) => atomic(db, () => reconcileKomodoImpl(db, ctx, a, stacks));

/** Источники читать нечем: прежние «ок» неизвестны. Отказы остаются: приёмники ещё работают, и по ним набирается кворум точек. */
function forgetOkImpl(db: Db, ctx: Ctx): void {
  for (const s of rows<Sig>(db, "SELECT * FROM signals WHERE state = 'ok'")) setSignal(db, ctx, s.check_id, s.point, 'unknown', { fails: 0, oks: 0 });
}
export const forgetOk = (db: Db, ctx: Ctx) => atomic(db, () => forgetOkImpl(db, ctx));

// ---------- для API ----------

export function monitoringState(db: Db, ctx: Ctx) {
  const out = rows<Check>(db, 'SELECT * FROM checks ORDER BY object, id').map((c) => {
    const e = effective(db, ctx, c);
    return {
      id: c.id, object: c.object, title: c.title, location: c.location, state: e.state, observation_warning: e.warning,
      signals: rows<Sig & { message: string; changed_at: string }>(db, 'SELECT * FROM signals WHERE check_id = ? ORDER BY point', c.id),
    };
  });
  return { points: ctx.points.map((p) => ({ point: p, available: !pointDown(db, ctx, p) })), checks: out };
}
