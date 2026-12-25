// API ротации секретов (CR-48). Все маршруты под /api/*: нужна сессия администратора, изменяющие проверяются по Origin.
// GET  /api/secrets                -> {secrets: [{id, title, what, used_by, method: button|procedure,
//                                     apply?: now|plan, action?: {method, path, body}, rotated_at|null, available, reason|null, pending|null}]}
// apply только у перевыпуска кнопкой (не у ключа экспорта Git): секрет сменится сразу или после применения плана.
// POST /api/secrets/:id/rotate     {confirm: true}
//        -> {status: done|planned|incomplete, message, procedure_id?}; planned: дальше обычный план (GET /api/plan, POST /api/apply)
//        400 confirm_dangerous; 404 not_found; 409 unavailable|no_button|busy; 502 rotate_failed|outcome_unknown
// Значения секретов в ответах не бывает. Ключ экспорта Git: action указывает на POST /api/export/key.
import type { FastifyInstance } from 'fastify';
import { listSecrets, rotateSecret, SecretError, type SecretsDeps } from './service.ts';

export function registerSecrets(app: FastifyInstance, d: SecretsDeps) {
  app.get('/api/secrets', async () => ({ secrets: await listSecrets(d) }));

  app.post<{ Params: { id: string }; Body: { confirm?: boolean } | null }>('/api/secrets/:id/rotate', async (request, reply) => {
    if (request.body?.confirm !== true) return reply.code(400).send({ error: 'confirm_dangerous', message: 'Перевыпуск секрета нужно подтвердить отдельно' });
    try {
      return await rotateSecret(d, request.params.id, request.session!.jwt, request.session!.username);
    } catch (e) {
      if (e instanceof SecretError) return reply.code(e.code).send({ error: e.error, message: e.message });
      throw e;
    }
  });
}
