// API экспорта в Git (CR-43). Все маршруты под /api/*: нужна сессия администратора, изменяющие проверяются по Origin.
// Ответ большинства маршрутов это состояние (GET /api/export):
//   { status: off|no_key|no_host_key|not_confirmed|hold|occupied|public|error|unknown|waiting_apply|pending|ok,
//     address, branch, private_confirmed, public_key|null, host_key|null: {type, fingerprint}, host_key_pending|null,
//     visibility: public|private|unknown|null, revision, sent|null: {revision, commit, at},
//     error|null, failing_since|null, next_retry_at|null, hold, warnings: [{code, message}] }
// PUT    /api/export                  {address, branch?, private_confirmed?}  -> состояние; 400 bad_address|bad_branch
// DELETE /api/export                  отключить (ключ остаётся)               -> состояние
// POST   /api/export/key              {replace?}                              -> {public_key}; 409 key_exists
// POST   /api/export/host-key                                                 -> {type, fingerprint}; 409 no_address; 502 host_key_failed
// POST   /api/export/host-key/confirm {fingerprint}                           -> состояние; 409 fingerprint_mismatch
// POST   /api/export/check                                                    -> {ok, error, state}
// POST   /api/export/send             отправить сейчас                        -> состояние
// POST   /api/export/occupied         {action: import|replace}                -> состояние; 409 not_occupied
// POST   /api/export/import-done                                              -> состояние; 409 no_import
// GET    /api/export/download         -> {format: 'orbit-export', version: 1, revision, files: {путь: текст}}
//        ?file=topology.yaml          -> один файл как text/plain; 404 not_found. 409 nothing_applied
import { rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { addRevision } from '../journal.ts';
import { appliedTopology } from '../topology/types.ts';
import { msg } from '../util.ts';
import { generateKey, isBranch, parseAddress, scrub } from './git.ts';
import { emptyConfig, type ExportService } from './service.ts';
import type { Db } from '../db/index.ts';
import { getSetting, setSetting } from '../setup/index.ts';

const body = (properties: object, required: string[] = []) => ({ schema: { body: { type: 'object', additionalProperties: false, required, properties } } });
const fail = (reply: FastifyReply, status: number, error: string, message: string) => reply.code(status).send({ error, message });

export function registerExport(app: FastifyInstance, db: Db, x: ExportService) {
  const log = (author: string, text: string, diff: object = {}) => addRevision(db, author, `Настройки: ${text}`, diff);

  app.get('/api/export', async () => x.view());

  app.put<{ Body: { address: string; branch?: string; private_confirmed?: boolean } }>(
    '/api/export',
    body({ address: { type: 'string', maxLength: 500 }, branch: { type: 'string', maxLength: 100 }, private_confirmed: { type: 'boolean' } }, ['address']),
    async (request, reply) => {
      const address = request.body.address.trim();
      const parsed = parseAddress(address);
      if (!parsed) return fail(reply, 400, 'bad_address', 'Адрес репозитория: ssh://пользователь@хост/путь или пользователь@хост:путь, без пароля.');
      const branch = request.body.branch?.trim() || 'main';
      if (!isBranch(branch)) return fail(reply, 400, 'bad_branch', 'Недопустимое имя ветки.');
      await x.lock(() => {
        const before = x.readConfig();
        const old = parseAddress(before.address);
        const sameHost = old?.host === parsed.host && old.port === parsed.port;
        const next = {
          address, branch,
          // подтверждение приватности относится к конкретному репозиторию
          private_confirmed: request.body.private_confirmed ?? (before.address === address && before.private_confirmed),
          host_key: sameHost ? before.host_key : null,
          host_pending: sameHost ? before.host_pending : null,
        };
        x.writeConfig(next);
        x.patch({ public: null, occupied: null });
        // разрешения и несверенная отправка относятся к паре «адрес и ветка»
        if (x.pairOf(before) !== x.pairOf(next)) {
          const f = x.state().failure;
          x.patch({ pending: null, foreign: null, allow: null, failure: f && { ...f, unknown: false } });
        }
        x.retryNow();
        log(request.session!.username, 'экспорт в Git', { address: { from: before.address, to: address }, branch: { from: before.branch, to: branch }, private_confirmed: next.private_confirmed });
      });
      return x.view();
    },
  );

  app.delete('/api/export', async (request) => {
    await x.lock(() => {
      x.writeConfig(emptyConfig());
      // идущий импорт держит отправку и без настроек: иначе после повторной настройки в Git ушла бы неполная топология
      x.patch({ failure: null, pending: null, foreign: null, public: null, occupied: null, komodo_error: null, allow: null, hold: !!getSetting(db, 'import.state') });
      log(request.session!.username, 'экспорт в Git отключён');
    });
    return x.view();
  });

  app.post<{ Body: { replace?: boolean } | null }>('/api/export/key', async (request, reply) =>
    x.lock(async () => {
      const replaced = existsSync(x.keyFile);
      if (replaced && request.body?.replace !== true) return fail(reply, 409, 'key_exists', 'Ключ уже создан. Для замены нужно отдельное подтверждение.');
      try {
        const publicKey = await generateKey(x.keyFile);
        x.retryNow();
        log(request.session!.username, replaced ? 'заменён ключ репозитория экспорта' : 'создан ключ репозитория экспорта', { public_key: publicKey });
        return { public_key: publicKey };
      } catch (e) {
        await rm(`${x.keyFile}.tmp`, { force: true });
        app.log.error({ err: scrub(msg(e)) }, 'настройки: ключ экспорта');
        return fail(reply, 500, 'key_failed', 'Ключ не создан.');
      }
    }));

  app.post('/api/export/host-key', async (_request, reply) =>
    x.lock(async () => {
      const c = x.readConfig();
      const a = parseAddress(c.address);
      if (!a) return fail(reply, 409, 'no_address', 'Сначала сохраните адрес репозитория.');
      try {
        const host_pending = await x.scan(a);
        x.writeConfig({ ...c, host_pending });
        return { type: host_pending.type, fingerprint: host_pending.fingerprint };
      } catch (e) {
        return fail(reply, 502, 'host_key_failed', scrub(msg(e)));
      }
    }));

  // подтверждается ровно тот ключ, отпечаток которого показали
  app.post<{ Body: { fingerprint: string } }>('/api/export/host-key/confirm', body({ fingerprint: { type: 'string', maxLength: 100 } }, ['fingerprint']), async (request, reply) => {
    const ok = await x.lock(() => {
      const c = x.readConfig();
      if (c.host_pending?.fingerprint !== request.body.fingerprint) return false;
      x.writeConfig({ ...c, host_key: c.host_pending, host_pending: null });
      x.retryNow();
      log(request.session!.username, 'подтверждён ключ сервера Git', { fingerprint: request.body.fingerprint });
      return true;
    });
    return ok ? x.view() : fail(reply, 409, 'fingerprint_mismatch', 'Отпечаток не совпадает с полученным: запросите ключ сервера заново.');
  });

  app.post('/api/export/check', async () => ({ ...(await x.check()), state: await x.view() }));

  app.post('/api/export/send', async () => {
    await x.lock(x.send);
    return x.view();
  });

  app.post<{ Body: { action: 'import' | 'replace' } }>('/api/export/occupied', body({ action: { enum: ['import', 'replace'] } }, ['action']), async (request, reply) => {
    const { action } = request.body;
    const ok = await x.lock(() => {
      const pair = x.pairOf(x.readConfig());
      if (x.state().occupied !== pair) return false;
      x.patch(action === 'import' ? { hold: true, occupied: null, allow: pair } : { occupied: null, allow: pair });
      x.retryNow();
      log(request.session!.username, action === 'import' ? 'экспорт: выбран импорт из репозитория' : 'экспорт: конфигурацию в репозитории заменить');
      return true;
    });
    return ok ? x.view() : fail(reply, 409, 'not_occupied', 'Репозиторий не занят: выбирать нечего.');
  });

  app.post('/api/export/import-done', async (request, reply) => {
    const ok = await x.lock(() => {
      if (!x.state().hold) return false;
      x.patch({ hold: false });
      // «Импорт завершён» с экрана экспорта закрывает и сам импорт (import/routes.ts)
      setSetting(db, 'import.state', '');
      x.retryNow();
      log(request.session!.username, 'экспорт: импорт завершён, отправка возобновлена');
      return true;
    });
    return ok ? x.view() : fail(reply, 409, 'no_import', 'Импорт не идёт.');
  });

  app.get<{ Querystring: { file?: string } }>('/api/export/download', async (request, reply) => {
    // топология и номер ревизии читаются подряд, до сетевых ожиданий
    const snapshot = await x.lock(async () => {
      const applied = appliedTopology(db);
      if (!applied) return null;
      const revision = x.lastRevision();
      return { revision, all: await x.files(applied) };
    });
    if (!snapshot) return fail(reply, 409, 'nothing_applied', 'Ещё ничего не применено: выгружать нечего.');
    const { revision, all } = snapshot;
    const files = Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => typeof e[1] === 'string'));
    const { file } = request.query;
    if (file === undefined) {
      return reply.header('content-disposition', 'attachment; filename="orbit-export.json"').send({ format: 'orbit-export', version: 1, revision, files });
    }
    if (!Object.hasOwn(files, file)) return fail(reply, 404, 'not_found', 'Такого файла в экспорте нет.');
    return reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${file.split('/').pop()}"`).send(files[file]);
  });
}
