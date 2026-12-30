// Передача копий через контроллер: сервер -> Orbit (PUT по одноразовой ссылке), Orbit -> сервер (GET по одноразовой ссылке),
// загрузка и скачивание администратором. Каталог передачи: <dataDir>/transfer (700), файлы 600, автоочистка старше 24 часов.
// Файлы идут потоком (stream.pipeline), в памяти не буферизуются; расшифровка на контроллере не выполняется.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { readResult } from '../setup/controller-restore.ts';
import { BackupError, DEFAULT_LOCAL_DIR, FILE_PATTERN } from './job.ts';
import { readIdentities } from './key.ts';
import { runOp, type OpsDeps } from './ops.ts';
import { appliedTopology, BACKUP_CHECK_TERMINAL, isBusy, onHost, serviceClient } from './run.ts';
import { issueToken, redeemToken, tokenUrl, type TokenInfo } from './tokens.ts';
import { msg, shellQuote as q } from '../util.ts';

/** Предел размера копии при передаче (защита диска контроллера); копия сервиса сотни МБ. */
export const MAX_TRANSFER_BYTES = 4 * 1024 ** 3;
export const TRANSFER_MAX_AGE_MS = 24 * 3600_000;
/** Начало любого файла age: проверка, что загружена именно копия, без расшифровки. */
const AGE_MAGIC = Buffer.from('age-encryption.org/v1\n');

export interface TransferRow { id: number; file: string; scope: 'service' | 'controller'; source: string; sha256: string; bytes: number; created_at: string }
export const transferDir = (d: Pick<OpsDeps, 'config'>) => join(d.config.dataDir, 'transfer');
// scope по шаблону имени, а не по подстроке: сервер может называться хоть my-ctl-1
const scopeOf = (file: string): 'service' | 'controller' => (/-(svc|ctl)-[a-z_]+-\d{8}T\d{6}Z\.tar\.gz\.age$/.exec(file)?.[1] === 'ctl' ? 'controller' : 'service');
export const getTransfer = (d: Pick<OpsDeps, 'db'>, id: number) => d.db.prepare('SELECT * FROM transfers WHERE id = ?').get(id) as TransferRow | undefined;

/**
 * Потоковая запись копии в каталог передачи: хеш и размер считаются на лету, лимит и магия age проверяются по ходу.
 * expect: ожидаемые sha256 и размер (из записи backups); несовпадение удаляет файл. Бросает BackupError.
 */
export async function receiveFile(d: Pick<OpsDeps, 'db' | 'config' | 'now'>, stream: Readable, file: string, source: string, expect: { sha256?: string | null; bytes?: number | null } = {}): Promise<TransferRow> {
  if (!FILE_PATTERN.test(file)) throw new BackupError('Имя файла копии не соответствует шаблону <сервер>-<svc|ctl>-<уровень>-<UTC>.tar.gz.age');
  const dir = transferDir(d);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `${file}.part-${randomBytes(4).toString('hex')}`);
  const hash = createHash('sha256');
  let bytes = 0;
  let head = Buffer.alloc(0);
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > MAX_TRANSFER_BYTES) return cb(new BackupError(`Файл больше предела ${MAX_TRANSFER_BYTES} байт`));
      if (head.length < AGE_MAGIC.length) {
        head = Buffer.concat([head, chunk.subarray(0, AGE_MAGIC.length - head.length)]);
        if (head.length >= AGE_MAGIC.length && !head.equals(AGE_MAGIC)) return cb(new BackupError('Файл не похож на копию (нет заголовка age)'));
      }
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(stream, meter, createWriteStream(tmp, { mode: 0o600 }));
    if (bytes === 0 || head.length < AGE_MAGIC.length) throw new BackupError('Файл пуст или слишком короток для копии');
    const sha = hash.digest('hex');
    if (expect.sha256 && expect.sha256 !== sha) throw new BackupError('sha256 полученного файла не совпал с записью о копии');
    if (expect.bytes && expect.bytes !== bytes) throw new BackupError('Размер полученного файла не совпал с записью о копии');
    await chmod(tmp, 0o600);
    await rename(tmp, join(dir, file));
    const at = (d.now ?? (() => new Date()))().toISOString();
    d.db.prepare('INSERT INTO transfers (file, scope, source, sha256, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (file) DO UPDATE SET scope = excluded.scope, source = excluded.source, sha256 = excluded.sha256, bytes = excluded.bytes, created_at = excluded.created_at')
      .run(file, scopeOf(file), source, sha, bytes, at);
    return d.db.prepare('SELECT * FROM transfers WHERE file = ?').get(file) as unknown as TransferRow;
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e instanceof BackupError ? e : new BackupError(`Приём файла не удался: ${msg(e)}`);
  }
}

/** Копия с сервера-источника на контроллер: контейнер источника шлёт файл curl -T на одноразовый upload. */
export async function pullFromServer(d: OpsDeps, copy: { server: string; file: string; dir: string | null; sha256: string | null; bytes: number | null }, procedure?: number): Promise<TransferRow> {
  const out = await runOp(d, { server: copy.server, mode: 'put', file: copy.file, dir: copy.dir ?? undefined, token: { kind: 'upload', sha256: copy.sha256 ?? undefined }, procedure });
  if (out.state === 'unknown') throw new BackupError(`исход неизвестен: ${out.detail}`);
  if (out.state === 'failed') throw new BackupError(out.result.error ?? 'контейнер не смог отправить копию');
  const row = d.db.prepare('SELECT * FROM transfers WHERE file = ?').get(copy.file) as TransferRow | undefined;
  // файл мог принять Orbit, а итог потеряться: смотрим запись; при несовпадении sha256 запись уже отклонена в receiveFile
  if (!row || (copy.sha256 && row.sha256 !== copy.sha256)) throw new BackupError('копия не появилась в каталоге передачи контроллера');
  return row;
}


/** Удаляет файл копии в каталоге копий сервера (на контроллере через пространства имён хоста). Бросает при сбое терминала. */
export async function removeFromTarget(d: OpsDeps, server: string, file: string): Promise<void> {
  const dir = (appliedTopology(d.db)?.backups?.local_dir ?? DEFAULT_LOCAL_DIR).replace(/\/+$/, '');
  const r = await (await serviceClient(d)).executeTerminal(server, onHost(d.db, server, `rm -f -- ${q(`${dir}/${file}`)}`), BACKUP_CHECK_TERMINAL);
  if (r.exitCode !== 0) throw new Error(`rm: код выхода ${r.exitCode ?? 'неизвестен'}`);
}

/**
 * Контроллер -> сервер: контейнер цели скачивает файл curl по одноразовой ссылке в свой local_dir; sha256 итога сверяется с записью.
 * created=false: файл с таким именем уже был на цели (скрипт его не перезаписывает) и совпал по sha256: использовать, но не удалять.
 * Битый файл (sha256 не совпал), который создал этот перенос, удаляется с цели.
 */
export async function pushToServer(d: OpsDeps, server: string, row: TransferRow, procedure?: number, locked?: boolean): Promise<{ created: boolean }> {
  const out = await runOp(d, { server, mode: 'get', file: row.file, token: { kind: 'transfer' }, procedure, locked });
  if (out.state === 'unknown') throw new BackupError(`исход неизвестен: ${out.detail}`);
  if (out.state === 'failed') {
    if (!out.result.exists) throw new BackupError(out.result.error ?? 'контейнер не смог скачать копию');
    if (out.result.sha256 === row.sha256) return { created: false };
    throw new BackupError('на сервере уже есть файл с таким именем и другим содержимым: перенос отменён, файл не тронут');
  }
  if (out.result.sha256 !== row.sha256) {
    await removeFromTarget(d, server, row.file).catch((e: unknown) => d.log.warn({ server, err: msg(e) }, 'не удалось убрать битый файл на цели'));
    throw new BackupError('sha256 файла на сервере не совпал с копией на контроллере: файл повреждён при передаче');
  }
  return { created: true };
}

/** Удаляет записи и файлы старше 24 часов, записи без файла (каталог передачи не входит в копию контроллера), а также старые файлы без записи. Возвращает число удалённых записей. */
export async function cleanupTransfers(d: Pick<OpsDeps, 'db' | 'config' | 'now'>): Promise<number> {
  const now = (d.now ?? (() => new Date()))().getTime();
  const rows = d.db.prepare('SELECT * FROM transfers').all() as unknown as TransferRow[];
  let n = 0;
  for (const r of rows) {
    const missing = !(await stat(join(transferDir(d), r.file)).catch(() => null));
    if (!missing && now - Date.parse(r.created_at) <= TRANSFER_MAX_AGE_MS) continue;
    await rm(join(transferDir(d), r.file), { force: true });
    d.db.prepare('DELETE FROM transfers WHERE id = ?').run(r.id);
    n++;
  }
  const dir = transferDir(d);
  // файлы без записи (брошенные .part, копия мастера, обрыв между rename и INSERT) иначе лежали бы вечно; файл из маркера восстановления учтён только им
  const known = new Set([...(d.db.prepare('SELECT file FROM transfers').all() as { file: string }[]).map((x) => x.file), (await readResult(d.config))?.file]);
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (known.has(f)) continue;
    const st = await stat(join(dir, f)).catch(() => null);
    if (st?.isFile() && now - st.mtimeMs > TRANSFER_MAX_AGE_MS) await rm(join(dir, f), { force: true });
  }
  return n;
}

export function startTransferCleanup(d: Pick<OpsDeps, 'db' | 'config' | 'now' | 'log'>): { stop(): void } {
  const tick = () => void cleanupTransfers(d).catch((e: unknown) => d.log.warn({ err: msg(e) }, 'очистка каталога передачи'));
  tick();
  const timer = setInterval(tick, 15 * 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export function registerTransfer(app: FastifyInstance, d: OpsDeps) {
  // отдельный контекст: сырой поток для любых Content-Type действует только на маршрутах загрузки.
  // Парсеры сняты целиком (в том числе JSON): иначе тело application/json читалось бы в память до проверки токена.
  void app.register(async (sub) => {
    sub.removeAllContentTypeParsers();
    sub.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    const noStore = { 'Cache-Control': 'no-store' };
    // ключ age: токен действует один раз, ответ не кэшируется; ключ не логируется (тело не пишется, URL маскируется)
    sub.get<{ Params: { token: string } }>('/api/backup/key/:token', async (request, reply) => {
      const info = redeemToken(request.params.token, 'key');
      if (!info) return reply.code(404).headers(noStore).send({ error: 'not_found' });
      const key = await readIdentities(d.config.secretsDir);
      if (!key) return reply.code(404).headers(noStore).send({ error: 'not_found' });
      return reply.code(200).headers({ ...noStore, 'Content-Type': 'text/plain; charset=utf-8' }).send(`${key}\n`);
    });

    // токен гасится в onRequest, до чтения тела: неверный токен получает 404 и закрытие соединения, тело не читается
    const uploads = new WeakMap<object, TokenInfo>();
    const checkUpload = async (request: { params: unknown }, reply: FastifyReply) => {
      const info = redeemToken((request.params as { token: string }).token, 'upload');
      if (!info?.file || !info.server) return reply.code(404).headers({ ...noStore, Connection: 'close' }).send({ error: 'not_found' });
      uploads.set(request, info);
    };
    sub.put<{ Params: { token: string } }>('/api/backup/upload/:token', { bodyLimit: MAX_TRANSFER_BYTES, onRequest: checkUpload }, async (request, reply) => {
      const info = uploads.get(request) as TokenInfo & { file: string; server: string };
      try {
        const row = d.db.prepare('SELECT bytes FROM backups WHERE server = ? AND file = ? AND deleted_at IS NULL').get(info.server, info.file) as { bytes: number | null } | undefined;
        await receiveFile(d, request.body as Readable, info.file, info.server, { sha256: info.sha256, bytes: row?.bytes });
        return reply.code(201).headers(noStore).send({ ok: true });
      } catch (e) {
        return reply.code(e instanceof BackupError ? 422 : 500).headers(noStore).send({ error: 'upload_failed', message: msg(e) });
      }
    });

    const serve = (kind: 'transfer' | 'download') => async (request: { params: { token: string } }, reply: FastifyReply) => {
      const info = redeemToken(request.params.token, kind);
      const row = info?.file ? (d.db.prepare('SELECT * FROM transfers WHERE file = ?').get(info.file) as TransferRow | undefined) : undefined;
      if (!info || !row) return reply.code(404).headers(noStore).send({ error: 'not_found' });
      return reply.code(200).headers({ ...noStore, 'Content-Type': 'application/octet-stream', 'Content-Length': String(row.bytes), 'Content-Disposition': `attachment; filename="${row.file}"` })
        .send(createReadStream(join(transferDir(d), row.file)));
    };
    sub.get<{ Params: { token: string } }>('/api/backup/transfer/:token', serve('transfer'));
    sub.get<{ Params: { token: string } }>('/api/backup/download/:token', serve('download'));

    // администратор: загрузка файла копии потоком (PUT с телом файла), без расшифровки
    sub.put<{ Querystring: { name?: string } }>('/api/transfers/upload', { bodyLimit: MAX_TRANSFER_BYTES }, async (request, reply) => {
      const name = request.query.name ?? '';
      try {
        const row = await receiveFile(d, request.body as Readable, name, 'upload');
        addRevision(d.db, request.session!.username, `Бэкапы: загружен файл копии ${row.file}`, { id: row.id, bytes: row.bytes });
        return reply.code(201).send(row);
      } catch (e) {
        return reply.code(e instanceof BackupError ? 422 : 500).send({ error: 'upload_failed', message: msg(e) });
      }
    });
  });

  app.get('/api/transfers', async () => ({ transfers: d.db.prepare('SELECT * FROM transfers ORDER BY id DESC').all() }));

  app.delete<{ Params: { id: string } }>('/api/transfers/:id', async (request, reply) => {
    const row = getTransfer(d, Number(request.params.id));
    if (!row) return reply.code(404).send({ error: 'not_found', message: 'Запись передачи не найдена.' });
    await rm(join(transferDir(d), row.file), { force: true });
    d.db.prepare('DELETE FROM transfers WHERE id = ?').run(row.id);
    addRevision(d.db, request.session!.username, `Бэкапы: удалена переданная копия ${row.file}`, { id: row.id });
    return { ok: true };
  });

  // одноразовая ссылка скачивания в браузер: сама ссылка работает без сессии, но выдаётся только сессии
  app.post<{ Params: { id: string } }>('/api/transfers/:id/link', async (request, reply) => {
    const row = getTransfer(d, Number(request.params.id));
    if (!row) return reply.code(404).send({ error: 'not_found', message: 'Запись передачи не найдена.' });
    return { url: tokenUrl(d.config.orbitDomain, 'download', issueToken({ kind: 'download', file: row.file })) };
  });

  // сервер -> контроллер для скачивания или последующего восстановления на другом сервере
  app.post<{ Params: { id: string } }>('/api/backups/:id/fetch', async (request, reply) => {
    const c = d.db.prepare('SELECT server, file, dir, sha256, bytes FROM backups WHERE id = ? AND deleted_at IS NULL').get(Number(request.params.id)) as { server: string; file: string; dir: string | null; sha256: string | null; bytes: number | null } | undefined;
    if (!c) return reply.code(404).send({ error: 'not_found', message: 'Копия не найдена.' });
    if (isBusy(c.server)) return reply.code(409).send({ error: 'busy', message: `На сервере "${c.server}" идёт бэкап или операция с копиями.` });
    const id = startProcedure(d.db, 'backup.fetch', request.session!.username, { server: c.server, file: c.file });
    void pullFromServer(d, c, id).then(
      () => void finishProcedure(d.db, id, 'succeeded'),
      (e: unknown) => void finishProcedure(d.db, id, /исход неизвестен/.test(msg(e)) ? 'unknown' : 'failed', msg(e)),
    );
    return reply.code(202).send({ procedure_id: id });
  });
}
