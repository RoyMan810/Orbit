// API экрана Обновления. Все маршруты под /api/*: нужна сессия администратора (хук registerAuth).
import type { FastifyInstance } from 'fastify';
import { addRevision } from '../journal.ts';
import { changedSnapshot } from './pins.ts';
import { knownVersions, type AdoptedChange, type Addresses } from '../adoption/version.ts';
import type { ClientFactory } from '../servers.ts';
import { appliedTopology } from '../backup/run.ts';
import { BackupError } from '../backup/job.ts';
import { currentOf, readPins, type PinRow } from './pins.ts';
import { DEFAULT_WINDOW_MIN, isUpdating, planUpdate, rollbackDeploy, startUpdate, stacksUsing, UpdateRefusal, type StackOutcomeRow, type UpdateDeps, type UpdateRequest } from './module-update.ts';
import { getSetting } from '../setup/index.ts';
import { refusalKey } from './scheduler.ts';
import { checkOrbitRelease } from './orbit-release.ts';
import { checkVersions, isOlder, sameDigest, updatableModules } from './versions.ts';

export type UpdateRouteDeps = Omit<UpdateDeps, 'client'> & {
  clientFor: ClientFactory;
  fetch?: typeof fetch;
};

const HTTP: Record<string, number> = { busy: 409, komodo_unavailable: 502 };
const refuse = (e: unknown, reply: { code(n: number): { send(b: object): unknown } }) => {
  if (!(e instanceof UpdateRefusal)) throw e;
  return reply.code(HTTP[e.code] ?? 422).send({ error: e.code, message: e.message });
};

export function registerUpdates(app: FastifyInstance, d: UpdateRouteDeps) {
  const t = () => appliedTopology(d.db);

  app.get('/api/updates', async () => {
    const top = t();
    return {
      window_default: DEFAULT_WINDOW_MIN,
      modules: updatableModules(d.db, d.registry).map((module) => {
        const m = d.registry.get(module)!;
        // автообновление выключено: прежний отказ не актуален и не должен висеть бессрочно
        if (!top?.modules[module]?.auto_update) d.db.prepare('DELETE FROM settings WHERE key = ?').run(refusalKey(module));
        const images = m.updates!.sources.map((src) => {
          const cur = currentOf(d.db, d.registry, module, src.image);
          const v = d.db.prepare('SELECT * FROM versions WHERE module = ? AND image = ?').get(module, src.image) as Record<string, unknown> | undefined;
          const available = (v?.available_tag as string | null | undefined) ?? null;
          const orbit = !!top && stacksUsing(top, d.registry, module, src.image).length > 0;
          const adopted = (top ? knownVersions(d.db, d.registry, top, module, src.image) : []).map((i) => ({
            stack: i.stack, server: i.server, project: i.project, level: i.entry.level, pinned: !!i.pin, drifted: i.drifted, seen_at: i.seen_at, built: i.built, tag: i.current?.tag ?? null, digest: i.current?.digest || null,
            outdated: !!available && !!i.current && i.current.tag !== available && !isOlder(available, i.current.tag) && !sameDigest(i.current.digest, v?.available_digest as string | null),
          }));
          const outdated = (orbit && available && available !== cur?.tag && !(cur && isOlder(available, cur.tag)) && !sameDigest(cur?.digest, v?.available_digest as string | null)) || adopted.some((x) => x.outdated);
          return {
            adopted, image: src.image, role: cur?.role ?? '', current_tag: orbit || !adopted.length ? (cur?.tag ?? null) : null, current_digest: orbit || !adopted.length ? (cur?.digest ?? null) : null, pin_id: cur?.pinId ?? null,
            available_tag: available, available_digest: (v?.available_digest as string | null | undefined) ?? null,
            verified: !!v?.verified, checked_at: (v?.checked_at as string | undefined) ?? null, error: (v?.error as string | null | undefined) ?? null,
            // ошибка или отсутствие проверки: «неизвестно», а не «обновлений нет»
            status: top && !orbit && !adopted.length ? 'unused' : !v || v.error || (!orbit && adopted.length && adopted.every((x) => !x.tag)) ? 'unknown' : outdated ? 'update_available' : adopted.some((x) => !x.tag) ? 'unknown' : 'current',
          };
        });
        const last = d.db.prepare("SELECT id, status, error, started_at, finished_at, details FROM procedures WHERE kind = 'module.update' AND json_extract(details, '$.module') = ? ORDER BY id DESC LIMIT 1").get(module) as { details: string } | undefined;
        const details = last ? (JSON.parse(last.details) as { rollback?: { procedure_id: number } }) : {};
        // ход отката: статус и причина сбоя процедуры восстановления (карточка «Нужно решение» показывает их, пока откат не завершён успехом)
        const rollbackOf = (x: { rollback?: { procedure_id: number } }) => {
          const p = x.rollback && (d.db.prepare('SELECT id, status, error FROM procedures WHERE id = ?').get(x.rollback.procedure_id) as { id: number; status: string; error: string | null } | undefined);
          return p ? { procedure_id: p.id, status: p.status, error: p.error } : null;
        };
        return {
          module, auto_update: !!top?.modules[module]?.auto_update, allow_latest: !!top?.modules[module]?.allow_latest, updating: isUpdating(module),
          roles: [...new Set(images.map((i) => i.role))].map((role) => ({
            role, migrates_on_start: !!m.roles[role]?.migrates_on_start,
            // интерфейс предупреждает: автообновление роли с миграциями БД рискованно (откат только с восстановлением)
            auto_update_risk: !!top?.modules[module]?.auto_update && !!m.roles[role]?.migrates_on_start,
            images: images.filter((i) => i.role === role),
          })),
          auto_refusal: JSON.parse(getSetting(d.db, refusalKey(module)) ?? 'null') as unknown,
          last_update: last ? { ...last, details, rollback: rollbackOf(details) } : null,
          // все процедуры, ждущие решения (needs_restore, откат не завершён успехом), а не только последняя: следующая процедура модуля их не скрывает
          pending: (d.db.prepare("SELECT id, status, error, started_at, finished_at, details FROM procedures WHERE kind = 'module.update' AND json_extract(details, '$.module') = ? AND json_extract(details, '$.needs_restore') = 1 ORDER BY id").all(module) as { details: string }[])
            .map((r) => { const dt = JSON.parse(r.details) as { rollback?: { procedure_id: number } }; return { ...r, details: dt, rollback: rollbackOf(dt) }; }),
        };
      }),
    };
  });

  app.post('/api/updates/check', async (request) => {
    const sum = await checkVersions({ db: d.db, registry: d.registry, log: d.log, fetch: d.fetch, now: d.now, komodoVersion: async () => (await d.clientFor(request.session!.jwt).getVersion()).version });
    // новая версия самого Orbit: итог в GET /api/updates/controller
    if (await checkOrbitRelease({ db: d.db, log: d.log, fetch: d.fetch, now: d.now })) sum.errors++;
    return sum;
  });

  type Body = UpdateRequest & { role?: string; confirm?: boolean; hash?: string; confirm_dangerous?: boolean };
  /** План, затем (при confirm) запуск: общий путь для обновления и снятия закрепления. */
  async function planOrRun(request: { session?: { jwt: string; username: string } }, reply: Parameters<typeof refuse>[1], req: UpdateRequest, b: Pick<Body, 'confirm' | 'hash' | 'confirm_dangerous'>) {
    const deps: UpdateDeps = { ...d, client: d.clientFor(request.session!.jwt) };
    try {
      const plan = await planUpdate(deps, req);
      const shown = { ...plan, _pins: undefined, _adopted: undefined };
      if (!b.confirm) return { plan: shown, needs_confirm: ['confirm', 'hash', ...(plan.steps.some((s) => s.dangerous) ? ['confirm_dangerous'] : [])] };
      if (!b.hash) return reply.code(400).send({ error: 'hash_required', message: 'Для запуска передайте hash плана.' });
      if (b.hash !== plan.hash) return reply.code(409).send({ error: 'plan_stale', message: 'План устарел, обновите.' });
      if (plan.steps.some((s) => s.dangerous) && !b.confirm_dangerous) return reply.code(400).send({ error: 'confirm_dangerous', message: 'В плане есть опасные шаги (перезапуск панели), нужно отдельное подтверждение.' });
      const { id } = startUpdate(deps, plan, request.session!.username);
      return reply.code(202).send({ procedure_id: id });
    } catch (e) {
      return refuse(e, reply);
    }
  }

  app.post<{ Body: Body }>(
    '/api/updates',
    { schema: { body: { type: 'object', required: ['module', 'image', 'tag'], additionalProperties: false, properties: {
      module: { type: 'string' }, role: { type: 'string' }, image: { type: 'string' }, tag: { type: 'string', pattern: '^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$' }, digest: { type: 'string', pattern: '^sha256:[0-9a-f]{64}$' },
      confirm_unverified: { type: 'boolean' }, confirm: { type: 'boolean' }, hash: { type: 'string' }, confirm_dangerous: { type: 'boolean' },
    } } } },
    (request, reply) => planOrRun(request, reply, { module: request.body.module, image: request.body.image, tag: request.body.tag, digest: request.body.digest, confirm_unverified: request.body.confirm_unverified }, request.body),
  );

  /** Принятая роль: закрепить работающую версию (образ, собранный на сервере, заменяется опубликованным той же версии). */
  app.post<{ Body: { module: string; image: string; stack: string; restore?: boolean; confirm?: boolean; hash?: string; confirm_dangerous?: boolean } }>(
    '/api/updates/pin',
    { schema: { body: { type: 'object', required: ['module', 'image', 'stack'], additionalProperties: false, properties: {
      module: { type: 'string' }, image: { type: 'string' }, stack: { type: 'string', minLength: 1 }, restore: { type: 'boolean' }, confirm: { type: 'boolean' }, hash: { type: 'string' }, confirm_dangerous: { type: 'boolean' },
    } } } },
    (request, reply) => planOrRun(request, reply, { module: request.body.module, image: request.body.image, stack: request.body.stack, restore: request.body.restore }, request.body),
  );

  app.delete<{ Params: { id: string }; Querystring: { confirm?: string; hash?: string; confirm_dangerous?: string } }>('/api/updates/pins/:id', async (request, reply) => {
    const pin = readPins(d.db).find((p) => p.id === Number(request.params.id));
    if (!pin) return reply.code(404).send({ error: 'not_found', message: 'Закрепление не найдено.' });
    const q = request.query;
    return planOrRun(request, reply, { module: pin.module, image: pin.image }, { confirm: q.confirm === 'true', hash: q.hash, confirm_dangerous: q.confirm_dangerous === 'true' });
  });

  // Опасное действие «прежний digest и восстановление pre_update». Порядок, гарантирующий, что образ с миграциями
  // не стартует на восстановленной БД:
  //   1) проверки и план восстановления (ключ, замок сервера, копия, роли): при отказе ничего не меняется, pin остаётся;
  //   2) pre_restore (try), остановка контейнеров приложения ролей модуля, pg_restore, тома и каталоги данных, приложение НЕ запускается (no_start);
  //   3) выкатка стека с прежним digest (compose up пересоздаёт остановленный контейнер со старым образом), docker health, хук health;
  //   4) только после успеха: pin возвращается (если нет других стеков на новой версии), needs_restore снимается, окно закрывается.
  // Сбой на любом шаге оставляет карточку «Нужно решение» с причиной (details.rollback, процедура restore); приложение остаётся остановленным.
  app.post<{ Params: { id: string }; Body: { confirm_restore?: boolean } }>(
    '/api/updates/:id/rollback',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { confirm_restore: { type: 'boolean' } } } } },
    async (request, reply) => {
      const pid = Number(request.params.id);
      const row = d.db.prepare("SELECT details FROM procedures WHERE id = ? AND kind = 'module.update'").get(pid) as { details: string } | undefined;
      if (!row) return reply.code(404).send({ error: 'not_found', message: 'Процедура обновления не найдена.' });
      const det = JSON.parse(row.details) as { module: string; image: string; needs_restore?: boolean; backup_id?: number | null; backup_ids?: Record<string, number>; window_id?: number; rollback?: { procedure_id: number }; stacks?: StackOutcomeRow[]; before_pin?: PinRow | null; adopted?: Record<string, AdoptedChange>; addresses?: Record<string, Addresses> };
      const st = det.stacks?.find((s) => s.state === 'needs_restore');
      // копия именно сервера этого стека (backup_ids), для старых записей backup_id
      const backupId = st ? (det.backup_ids?.[st.server] ?? det.backup_id) : null;
      if (!det.needs_restore || !st || !backupId) return reply.code(409).send({ error: 'no_restore_needed', message: 'У этой процедуры нет сбоя с миграцией и копии pre_update.' });
      const prev = det.rollback ? (d.db.prepare('SELECT status FROM procedures WHERE id = ?').get(det.rollback.procedure_id) as { status: string } | undefined) : undefined;
      if (prev?.status === 'running') return reply.code(409).send({ error: 'rollback_running', message: 'Откат уже выполняется.', procedure_id: det.rollback!.procedure_id });
      if (!d.restore) return reply.code(501).send({ error: 'restore_unavailable', message: 'Восстановление из копии в этой сборке Orbit не подключено.' });
      if (!request.body?.confirm_restore) return reply.code(400).send({ error: 'confirm_restore', message: `Будет возвращён прежний образ и восстановлена копия #${backupId}: данные, записанные после копии, пропадут. Нужно отдельное подтверждение.`, backup_id: backupId });
      const author = request.session!.username;
      const deps: UpdateDeps = { ...d, client: d.clientFor(request.session!.jwt) };
      const adopted = det.adopted?.[st.stack];
      const role = adopted?.role ?? st.stack.slice(st.server.length + 1); // имя стека Orbit: <сервер>-<роль>
      let r: Awaited<ReturnType<NonNullable<typeof d.restore>>>;
      try {
        r = await d.restore({
          backupId, author, roles: [`${det.module}.${role}`],
          finish: () => rollbackDeploy(deps, { module: det.module, image: det.image, before: det.before_pin ?? null, st: { stack: st.stack, server: st.server, role }, outcomes: det.stacks ?? [], parent: pid, author, adopted, addresses: det.addresses?.[st.stack] }),
        });
      } catch (e) {
        if (!(e instanceof BackupError)) throw e;
        return reply.code(409).send({ error: 'restore_refused', message: e.message });
      }
      // откат запущен: процедура восстановления привязана к обновлению; needs_restore остаётся до её успеха
      d.db.prepare("UPDATE procedures SET details = json_set(details, '$.rollback', json(?)) WHERE id = ?").run(JSON.stringify({ procedure_id: r.procedure_id }), pid);
      addRevision(d.db, author, `Обновления: откат ${det.module} с восстановлением копии #${backupId}`, { procedure: pid, restore: r.procedure_id });
      void r.done.then(() => {
        const fin = d.db.prepare('SELECT status FROM procedures WHERE id = ?').get(r.procedure_id) as { status: string } | undefined;
        if (fin?.status !== 'succeeded') return;
        d.db.prepare("UPDATE procedures SET details = json_set(details, '$.needs_restore', json('false')) WHERE id = ?").run(pid);
        if (det.window_id) d.db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(det.window_id);
        const snapshot = changedSnapshot(d.db, d.registry);
        if (snapshot) addRevision(d.db, author, `Обновления: откат ${det.module} выполнен`, { procedure: pid }, snapshot);
      });
      return reply.code(202).send({ backup_id: backupId, procedure_id: r.procedure_id });
    },
  );

  // «Решено вручную»: копии pre_update нет или администратор сам восстановил данные и вернул образ. Откат Orbit не выполняется:
  // снимается только метка needs_restore и закрывается окно обслуживания. Закрепление образа не меняется (снимается отдельно на экране).
  app.post<{ Params: { id: string }; Body: { confirm_resolved?: boolean } }>(
    '/api/updates/:id/resolve',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { confirm_resolved: { type: 'boolean' } } } } },
    async (request, reply) => {
      const pid = Number(request.params.id);
      const row = d.db.prepare("SELECT details FROM procedures WHERE id = ? AND kind = 'module.update'").get(pid) as { details: string } | undefined;
      if (!row) return reply.code(404).send({ error: 'not_found', message: 'Процедура обновления не найдена.' });
      const det = JSON.parse(row.details) as { module: string; needs_restore?: boolean; window_id?: number; rollback?: { procedure_id: number } };
      if (!det.needs_restore) return reply.code(409).send({ error: 'nothing_to_resolve', message: 'У этой процедуры нет ожидающего решения.' });
      const prev = det.rollback ? (d.db.prepare('SELECT status FROM procedures WHERE id = ?').get(det.rollback.procedure_id) as { status: string } | undefined) : undefined;
      if (prev?.status === 'running') return reply.code(409).send({ error: 'rollback_running', message: 'Откат ещё выполняется.', procedure_id: det.rollback!.procedure_id });
      if (!request.body?.confirm_resolved) return reply.code(400).send({ error: 'confirm_resolved', message: 'Orbit не проверяет данные и образ: подтвердите, что состояние приложения восстановлено вручную.' });
      const author = request.session!.username;
      d.db.prepare("UPDATE procedures SET details = json_set(details, '$.needs_restore', json('false'), '$.resolved_manually', json('true')) WHERE id = ?").run(pid);
      if (det.window_id) d.db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(det.window_id);
      addRevision(d.db, author, `Обновления: ${det.module} отмечено как решённое вручную`, { procedure: pid }, changedSnapshot(d.db, d.registry));
      return reply.send({ ok: true });
    },
  );
}
