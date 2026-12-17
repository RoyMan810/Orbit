// API экрана Обновления (ТЗ 13). Все маршруты под /api/*: нужна сессия администратора (хук registerAuth).
import type { FastifyInstance } from 'fastify';
import { addRevision } from '../journal.ts';
import type { ClientFactory } from '../servers.ts';
import { appliedTopology } from '../backup/run.ts';
import { BackupError } from '../backup/job.ts';
import { currentOf, readPins, setPin, removePin } from './pins.ts';
import { isUpdating, planUpdate, startUpdate, UpdateRefusal, type UpdateDeps, type UpdateRequest } from './module-update.ts';
import { checkVersions, updatableModules } from './versions.ts';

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
      modules: updatableModules(d.db, d.registry).map((module) => {
        const m = d.registry.get(module)!;
        const images = m.updates!.sources.map((src) => {
          const cur = currentOf(d.db, d.registry, module, src.image);
          const v = d.db.prepare('SELECT * FROM versions WHERE module = ? AND image = ?').get(module, src.image) as Record<string, unknown> | undefined;
          const available = (v?.available_tag as string | null | undefined) ?? null;
          return {
            image: src.image, role: cur?.role ?? '', current_tag: cur?.tag ?? null, current_digest: cur?.digest ?? null, pin_id: cur?.pinId ?? null,
            available_tag: available, available_digest: (v?.available_digest as string | null | undefined) ?? null,
            verified: !!v?.verified, checked_at: (v?.checked_at as string | undefined) ?? null, error: (v?.error as string | null | undefined) ?? null,
            // ошибка или отсутствие проверки: «неизвестно», а не «обновлений нет»
            status: !v || v.error ? 'unknown' : available && available !== cur?.tag ? 'update_available' : 'current',
          };
        });
        const last = d.db.prepare("SELECT id, status, error, started_at, finished_at, details FROM procedures WHERE kind = 'module.update' AND json_extract(details, '$.module') = ? ORDER BY id DESC LIMIT 1").get(module) as { details: string } | undefined;
        return {
          module, auto_update: !!top?.modules[module]?.auto_update, allow_latest: !!top?.modules[module]?.allow_latest, updating: isUpdating(module),
          roles: [...new Set(images.map((i) => i.role))].map((role) => ({
            role, migrates_on_start: !!m.roles[role]?.migrates_on_start,
            // интерфейс предупреждает: автообновление роли с миграциями БД рискованно (откат только с восстановлением)
            auto_update_risk: !!top?.modules[module]?.auto_update && !!m.roles[role]?.migrates_on_start,
            images: images.filter((i) => i.role === role),
          })),
          last_update: last ? { ...last, details: JSON.parse(last.details) as object } : null,
        };
      }),
    };
  });

  app.post('/api/updates/check', async () => checkVersions({ db: d.db, registry: d.registry, log: d.log, fetch: d.fetch, now: d.now }));

  type Body = UpdateRequest & { role?: string; confirm?: boolean; hash?: string; confirm_dangerous?: boolean };
  /** План, затем (при confirm) запуск: общий путь для обновления и снятия закрепления. */
  async function planOrRun(request: { session?: { jwt: string; username: string } }, reply: Parameters<typeof refuse>[1], req: UpdateRequest, b: Pick<Body, 'confirm' | 'hash' | 'confirm_dangerous'>) {
    const deps: UpdateDeps = { ...d, client: d.clientFor(request.session!.jwt) };
    try {
      const plan = await planUpdate(deps, req);
      const shown = { ...plan, _pins: undefined };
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
      module: { type: 'string' }, role: { type: 'string' }, image: { type: 'string' }, tag: { type: 'string', minLength: 1 }, digest: { type: 'string' },
      confirm_unverified: { type: 'boolean' }, confirm: { type: 'boolean' }, hash: { type: 'string' }, confirm_dangerous: { type: 'boolean' },
    } } } },
    (request, reply) => planOrRun(request, reply, { module: request.body.module, image: request.body.image, tag: request.body.tag, digest: request.body.digest, confirm_unverified: request.body.confirm_unverified }, request.body),
  );

  app.delete<{ Params: { id: string }; Querystring: { confirm?: string; hash?: string; confirm_dangerous?: string } }>('/api/updates/pins/:id', async (request, reply) => {
    const pin = readPins(d.db).find((p) => p.id === Number(request.params.id));
    if (!pin) return reply.code(404).send({ error: 'not_found', message: 'Закрепление не найдено.' });
    const q = request.query;
    return planOrRun(request, reply, { module: pin.module, image: pin.image }, { confirm: q.confirm === 'true', hash: q.hash, confirm_dangerous: q.confirm_dangerous === 'true' });
  });

  // Опасное действие «прежний digest и восстановление pre_update» (ADR 0007): само восстановление делает задача T4 (deps.restore)
  app.post<{ Params: { id: string }; Body: { confirm_restore?: boolean } }>(
    '/api/updates/:id/rollback',
    { schema: { body: { type: 'object', additionalProperties: false, properties: { confirm_restore: { type: 'boolean' } } } } },
    async (request, reply) => {
      const row = d.db.prepare("SELECT details FROM procedures WHERE id = ? AND kind = 'module.update'").get(Number(request.params.id)) as { details: string } | undefined;
      if (!row) return reply.code(404).send({ error: 'not_found', message: 'Процедура обновления не найдена.' });
      const det = JSON.parse(row.details) as { module: string; image: string; needs_restore?: boolean; backup_id?: number | null; window_id?: number; before_pin?: { role: string; tag: string; digest: string; prev_tag: string | null; prev_digest: string | null; verified: number } | null };
      if (!det.needs_restore || !det.backup_id) return reply.code(409).send({ error: 'no_restore_needed', message: 'У этой процедуры нет сбоя с миграцией и копии pre_update.' });
      if (!d.restore) return reply.code(501).send({ error: 'restore_unavailable', message: 'Восстановление из копии в этой сборке Orbit не подключено.' });
      if (!request.body?.confirm_restore) return reply.code(400).send({ error: 'confirm_restore', message: `Будет возвращён прежний образ и восстановлена копия #${det.backup_id}: данные, записанные после копии, пропадут. Нужно отдельное подтверждение.`, backup_id: det.backup_id });
      const author = request.session!.username;
      // прежний digest: закрепление возвращается до восстановления, чтобы оно подняло старый образ
      const b = det.before_pin;
      if (b) setPin(d.db, { module: det.module, role: b.role, image: det.image, tag: b.tag, digest: b.digest, prev: b.prev_tag ? { tag: b.prev_tag, digest: b.prev_digest ?? '' } : null, verified: !!b.verified, author });
      else removePin(d.db, det.module, det.image);
      addRevision(d.db, author, `Обновления: откат ${det.module} с восстановлением копии #${det.backup_id}`, { procedure: Number(request.params.id) });
      let r: Awaited<ReturnType<NonNullable<typeof d.restore>>>;
      try {
        r = await d.restore(det.backup_id, author);
      } catch (e) {
        if (!(e instanceof BackupError)) throw e;
        return reply.code(409).send({ error: 'restore_refused', message: e.message });
      }
      // решение принято: карточка «нужно решение» на экране больше не показывается
      d.db.prepare("UPDATE procedures SET details = json_set(details, '$.needs_restore', json('false')) WHERE id = ?").run(Number(request.params.id));
      if (det.window_id) d.db.prepare('DELETE FROM maintenance_windows WHERE id = ?').run(det.window_id);
      return reply.code(202).send({ backup_id: det.backup_id, ...(r ?? {}) });
    },
  );
}
