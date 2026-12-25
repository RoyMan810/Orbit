// Мастер первого запуска M1 (ТЗ 16.1): адреса администратора, администратор с 2FA, Telegram.
// Пароли, JWT, токен бота и ключи живут только в памяти процесса и в файлах секретов, не в SQLite и не в логах.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { confirmKey, createCandidate, hasKey } from '../backup/key.ts';
import { CONFIRM_BODY, KEY_MISMATCH } from './backup-settings.ts';
import { addRevision } from '../journal.ts';
import { KomodoClient, KomodoError } from '../komodo/client.ts';
import * as komodoAuth from '../komodo/auth.ts';
import { routeOf } from '../auth/index.ts';
import { formatMessage } from '../notifier/texts.ts';
import { writeToken } from '../notifier/token.ts';
import { controllerOptions, ensureControllerDraft } from '../topology/controller.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { registerControllerRestore } from './controller-restore.ts';

type WizardClient = Pick<
  KomodoClient,
  | 'listUsers' | 'listUserGroups' | 'createUserGroup' | 'addUserToUserGroup' | 'updatePermissionOnResourceType'
  | 'createServiceUser' | 'createApiKeyForServiceUser' | 'createVariable' | 'getVariable' | 'updateVariableValue' | 'executeTerminal'
>;

/** Внешние вызовы мастера, подменяемые в тестах. */
export interface WizardDeps {
  loginLocalUser: typeof komodoAuth.loginLocalUser;
  completeTotpLogin: typeof komodoAuth.completeTotpLogin;
  beginTotpEnrollment: typeof komodoAuth.beginTotpEnrollment;
  confirmTotpEnrollment: typeof komodoAuth.confirmTotpEnrollment;
  updateUsername: typeof komodoAuth.updateUsername;
  updatePassword: typeof komodoAuth.updatePassword;
  client(baseUrl: string, jwt: string): WizardClient;
  fetch: typeof fetch;
}
export const defaultWizardDeps: WizardDeps = {
  loginLocalUser: komodoAuth.loginLocalUser,
  completeTotpLogin: komodoAuth.completeTotpLogin,
  beginTotpEnrollment: komodoAuth.beginTotpEnrollment,
  confirmTotpEnrollment: komodoAuth.confirmTotpEnrollment,
  updateUsername: komodoAuth.updateUsername,
  updatePassword: komodoAuth.updatePassword,
  client: (baseUrl, jwt) => new KomodoClient({ baseUrl, auth: { type: 'jwt', jwt } }),
  fetch: (...a) => fetch(...a),
};

const BOOTSTRAP_USER = 'orbit-bootstrap';
export const SERVICE_USER = 'orbit-service';
const SERVICE_GROUP = 'orbit-service';
const SESSION_TTL_MS = 60 * 60_000;
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60_000;

export function getSetting(db: Db, key: string): string | null {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r?.value ?? null;
}
export function setSetting(db: Db, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, new Date().toISOString());
}

/** IPv4/IPv6 или CIDR. */
export function isValidAllowEntry(entry: string): boolean {
  const [ip, prefix, ...rest] = entry.split('/');
  const v = isIP(ip);
  if (!v || rest.length) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (v === 4 ? 32 : 128);
}

const digest = (s: string) => createHash('sha256').update(s).digest();

// Состояние в памяти: сессии мастера теряются при перезапуске (код вводится заново).
interface SetupSession {
  expires: number;
  /** JWT нового администратора после шага 2. */
  adminJwt?: string;
  username?: string;
  totpDone?: boolean;
  recoveryCodes?: string[];
  /** cookie Komodo второго шага входа при повторном входе. */
  loginCookie?: string;
  /** cookie `id` подключения TOTP из BeginTotpEnrollment (Komodo держит её 180 с) */
  enrollCookie?: string;
  enrollAt?: number;
  telegram?: { token: string; chat_id: string; topic_id?: number };
}

export async function registerSetup(app: FastifyInstance, config: Config, db: Db, deps: WizardDeps, registry?: ModuleRegistry) {
  const sessions = new Map<string, SetupSession>();
  const fails = new Map<string, number[]>();
  const url = config.komodoUrl;
  const codeFile = join(config.secretsDir, 'wizard-code');
  const bootstrapFile = join(config.secretsDir, 'bootstrap-admin');
  const keyFile = join(config.secretsDir, 'komodo-service.json');
  const readKey = () =>
    readFile(keyFile, 'utf8').then((t) => {
      const j = JSON.parse(t) as { key?: unknown; secret?: unknown };
      return typeof j.key === 'string' && j.key && typeof j.secret === 'string' && j.secret ? j : null;
    }, () => null).catch(() => null);
  const cookieOpts = { httpOnly: true, secure: true, sameSite: 'strict', path: '/' } as const;

  const err = (reply: FastifyReply, status: number, error: string, message: string) =>
    reply.code(status).send({ error, message });
  const komodoMsg = (e: unknown, what: string) => {
    // в лог только имя и статус: тело ответа Komodo не логируем
    return `${what}: ${e instanceof KomodoError ? `Komodo ответил HTTP ${e.status}` : 'Komodo недоступен'}`;
  };

  app.addHook('onRequest', async (request, reply) => {
    const path = routeOf(request); // шаблон маршрута, не сырой URL: %73etup раскодируется роутером
    if (!/^\/api\/setup(\/|$)/.test(path)) return;
    if (getSetting(db, 'setup.completed') === 'true') return err(reply, 410, 'gone', 'Мастер уже завершён, войдите обычным способом.');
    if (path === '/api/setup/start') return;
    const id = request.cookies.orbit_setup;
    const s = id ? sessions.get(id) : undefined;
    if (!id || !s || s.expires < Date.now()) return err(reply, 401, 'no_setup_session', 'Введите код мастера.');
    (request as unknown as { setup: SetupSession }).setup = s;
  });
  const sess = (request: unknown) => (request as { setup: SetupSession }).setup;

  /** Секунды ожидания, если лимит неудач по ключу исчерпан, иначе 0. */
  const blockedFor = (key: string) => {
    const recent = (fails.get(key) ?? []).filter((t) => Date.now() - t < FAIL_WINDOW_MS);
    fails.set(key, recent);
    return recent.length >= MAX_FAILS ? Math.ceil((recent[0] + FAIL_WINDOW_MS - Date.now()) / 1000) : 0;
  };
  const addFail = (key: string) => fails.set(key, [...(fails.get(key) ?? []), Date.now()]);

  app.post<{ Body: { code: string } }>(
    '/api/setup/start',
    { schema: { body: { type: 'object', required: ['code'], additionalProperties: false, properties: { code: { type: 'string', minLength: 1, maxLength: 256 } } } } },
    async (request, reply) => {
      const key = request.ip;
      const wait = blockedFor(key);
      if (wait) return reply.code(429).header('Retry-After', wait).send({ error: 'too_many_attempts', retryAfter: wait });
      const expected = await readFile(codeFile, 'utf8').then((t) => t.trim(), () => '');
      // сравнение дайджестов одинаковой длины; пустой файл кода = вход закрыт
      if (!expected || !timingSafeEqual(digest(expected), digest(request.body.code.trim()))) {
        addFail(key);
        return err(reply, 401, 'invalid_code', 'Неверный код мастера.');
      }
      const id = randomBytes(32).toString('hex');
      sessions.set(id, { expires: Date.now() + SESSION_TTL_MS });
      return reply.setCookie('orbit_setup', id, { ...cookieOpts, maxAge: SESSION_TTL_MS / 1000 }).send({ ok: true });
    },
  );

  const allowList = (): string[] => {
    const saved = getSetting(db, 'admin.allow');
    return saved ? (JSON.parse(saved) as string[]) : config.adminAllow;
  };

  app.get('/api/setup/state', async () => ({
    steps: { addresses: getSetting(db, 'setup.step1') === '1', admin: getSetting(db, 'setup.step2') === '1', telegram: getSetting(db, 'setup.step3') === '1', backupKey: getSetting(db, 'setup.step4') === '1' },
    backupKeyCreated: hasKey(db) || !!getSetting(db, 'backup.age_pending'),
    orbitDomain: config.orbitDomain,
    komodoHost: new URL(config.komodoPublicUrl).host,
    adminAllow: allowList(),
    adminUsername: getSetting(db, 'setup.admin_username') ?? getSetting(db, 'setup.admin_username_pending'),
    telegram: { chat_id: getSetting(db, 'telegram.chat_id'), topic_id: getSetting(db, 'telegram.topic_id') },
  }));

  // Шаг 1
  app.post<{ Body: { allow: string[] } }>(
    '/api/setup/addresses',
    { schema: { body: { type: 'object', required: ['allow'], additionalProperties: false, properties: { allow: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', maxLength: 64 } } } } } },
    async (request, reply) => {
      const allow = request.body.allow.map((a) => a.trim());
      const bad = allow.filter((a) => !isValidAllowEntry(a));
      if (bad.length) return err(reply, 400, 'invalid_address', `Некорректные адреса: ${bad.join(', ')}`);
      const before = allowList();
      setSetting(db, 'admin.allow', JSON.stringify(allow));
      setSetting(db, 'setup.step1', '1');
      addRevision(db, 'setup', 'Мастер: адреса администратора', { allow: { from: before, to: allow } });
      return { ok: true };
    },
  );

  // Шаг 2, часть 1: временная учётная запись становится администратором, начало подключения TOTP
  app.post<{ Body: { username: string; password: string } }>(
    '/api/setup/admin',
    {
      schema: { body: { type: 'object', required: ['username', 'password'], additionalProperties: false, properties: {
        username: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$' },
        password: { type: 'string', minLength: 12, maxLength: 1024 },
      } } },
    },
    async (request, reply) => {
      const s = sess(request);
      const { username, password } = request.body;
      if (getSetting(db, 'setup.step2') === '1') return err(reply, 409, 'already_done', 'Администратор уже создан.');
      // Komodo блокирует учётную запись после серии неудачных входов (стенд: «You have N attempts remaining»), а повтор шага
      // может дать до двух неудачных пробных входов: ограничиваем повторы до обращения к Komodo
      const limitKey = `admin:${request.ip}`;
      const wait = blockedFor(limitKey);
      if (wait) return reply.code(429).header('Retry-After', wait).send({ error: 'too_many_attempts', retryAfter: wait });
      if (username === BOOTSTRAP_USER || username === SERVICE_USER) return err(reply, 400, 'reserved_name', 'Это имя зарезервировано.');
      const bootPassword = await readFile(bootstrapFile, 'utf8').then((t) => t.trim(), () => '');
      if (!bootPassword) return err(reply, 409, 'bootstrap_missing', 'Нет файла bootstrap-admin: временная учётная запись уже стала администратором. Войдите заново.');
      let step = 'вход временной учётной записью';
      try {
        // Временная учётная запись (init admin Komodo) суперадмин: её нельзя ни отключить (стенд: UpdateUserBasePermissions 500),
        // ни удалить (docs.rs DeleteUser). Поэтому она сама становится администратором: сначала новое имя, потом пароль.
        // Повтор после сбоя: имя могло уже смениться при временном пароле, или сменились оба.
        const tryLogin = (name: string, pass: string) => deps.loginLocalUser(url, name, pass).catch((e: unknown) => {
          if (e instanceof KomodoError && e.status === 401) return null;
          throw e;
        });
        let boot = await tryLogin(BOOTSTRAP_USER, bootPassword);
        let admin: komodoAuth.LoginResult | null = null;
        if (boot?.type === 'jwt') {
          // до переименования: если ответ потеряется, в Orbit останется, во что переименован суперадмин
          setSetting(db, 'setup.admin_username_pending', username);
          step = 'смена имени временной учётной записи';
          await deps.updateUsername(url, boot.jwt, username);
        } else if (!boot) {
          // обычный повтор: имя и пароль уже сменены, неудачных входов в Komodo (счётчик блокировки) нет
          admin = await tryLogin(username, password);
          if (!admin) boot = await tryLogin(username, bootPassword);
          if (!admin && !boot) throw new KomodoError('/auth/login/LoginLocalUser', 401, '');
        }
        if (boot) {
          if (boot.type !== 'jwt') throw new Error('у временной учётной записи включён TOTP');
          step = 'смена пароля';
          await deps.updatePassword(url, boot.jwt, password);
        }
        step = 'вход администратором';
        const res = admin ?? (await deps.loginLocalUser(url, username, password));
        if (res.type !== 'jwt') {
          // TOTP уже подтверждён прошлой попыткой мастера (сбой или перезапуск дальше по шагу 2): продолжить через relogin
          if (username === getSetting(db, 'setup.admin_username_pending')) return err(reply, 409, 'admin_session_lost', 'Подключение TOTP уже подтверждено. Войдите с кодом TOTP, чтобы завершить шаг.');
          return err(reply, 409, 'totp_already_enabled', 'У пользователя уже включён TOTP: удалите его в Komodo или выберите другое имя.');
        }
        // имя сохраняем сразу: после сбоя дальше по шагу 2 работает relogin
        setSetting(db, 'setup.admin_username_pending', username);
        step = 'начало подключения TOTP';
        const totp = await deps.beginTotpEnrollment(url, res.jwt);
        s.adminJwt = res.jwt;
        s.username = username;
        s.totpDone = false;
        s.enrollCookie = totp.cookie;
        s.enrollAt = Date.now();
        return { uri: totp.uri, png: totp.png };
      } catch (e) {
        request.log.error({ step, status: e instanceof KomodoError ? e.status : undefined }, 'мастер: шаг 2');
        if (e instanceof KomodoError && e.status === 401) {
          addFail(limitKey);
          const pending = getSetting(db, 'setup.admin_username_pending');
          return err(reply, 401, 'komodo_denied', `Komodo отклонил запрос (${step}). Проверьте имя и пароль${pending && pending !== username ? `: прошлая попытка задала имя ${pending}` : ''}.`);
        }
        return err(reply, 502, 'komodo_failed', komodoMsg(e, step));
      }
    },
  );

  // Шаг 2, часть 2: подтверждение TOTP и завершение (повтор после сбоя пропускает уже сделанное)
  app.post<{ Body: { code: string } }>(
    '/api/setup/admin/totp',
    { schema: { body: { type: 'object', required: ['code'], additionalProperties: false, properties: { code: { type: 'string', minLength: 1, maxLength: 32 } } } } },
    async (request, reply) => {
      const s = sess(request);
      if (!s.adminJwt || !s.username) return err(reply, 409, 'no_admin_step', 'Сначала введите имя и пароль администратора.');
      let step = 'подтверждение TOTP';
      try {
        if (!s.totpDone) {
          // Komodo держит подключение 180 с; позже любой код отклоняется, и «попробуйте ещё раз» зациклило бы мастер
          if (!s.enrollCookie || Date.now() - (s.enrollAt ?? 0) > 175_000) {
            s.enrollCookie = undefined;
            return err(reply, 409, 'no_admin_step', 'Подключение TOTP истекло: введите имя и пароль ещё раз.');
          }
          const r = await deps.confirmTotpEnrollment(url, s.adminJwt, s.enrollCookie, request.body.code.trim());
          s.totpDone = true;
          s.recoveryCodes = r.recovery_codes;
        }
        step = 'служебный пользователь';
        const c = deps.client(url, s.adminJwt);
        const users = await c.listUsers();
        const existing = users.find((u) => u.username === SERVICE_USER);
        const svc = existing ?? (await c.createServiceUser({ username: SERVICE_USER, description: 'Orbit' }));
        // ТЗ 17: права служебного пользователя через группу на тип ресурса (стенд M2): терминал на любом сервере и чтение стеков; изменения идут от администратора
        step = 'права служебного пользователя';
        let group = (await c.listUserGroups()).find((g) => g.name === SERVICE_GROUP);
        if (!group) {
          await c.createUserGroup(SERVICE_GROUP);
          // UpdatePermissionOnResourceType проверен на стенде только по _id группы (имя принимают AddUserToUserGroup и UpdatePermissionOnTarget)
          group = (await c.listUserGroups()).find((g) => g.name === SERVICE_GROUP);
          if (!group) throw new Error('группа orbit-service не найдена после создания');
        }
        const groupId = group._id.$oid;
        if (!group.users?.includes(svc._id.$oid)) await c.addUserToUserGroup({ user_group: SERVICE_GROUP, user: SERVICE_USER });
        await c.updatePermissionOnResourceType({ group: groupId, resource_type: 'Server', level: 'Read', specific: ['Terminal'] });
        // CR-29 п. 2: Write на стеки, чтобы автообновление и бэкапы деплоили без сессии администратора (стенд M6, S6)
        await c.updatePermissionOnResourceType({ group: groupId, resource_type: 'Stack', level: 'Write' });
        // готовность ключа: валидный JSON с key и secret; иначе (в т.ч. оборванный файл) выпускаем заново
        if (!(await readKey())) {
          step = 'ключ служебного пользователя';
          // Пользователь уже был, а файла нет: прошлый ключ мог быть выпущен (исход неизвестен), поэтому новый ключ с уникальным именем.
          // Такой осиротевший ключ Orbit не знает по id: удаляется вручную в Komodo (перевыпуск кнопкой: secrets/service.ts).
          const name = existing ? `orbit-${randomBytes(4).toString('hex')}` : 'orbit';
          const k = await c.createApiKeyForServiceUser({ user_id: svc._id.$oid, name, expires: 0 });
          const tmp = `${keyFile}.tmp`;
          await writeFile(tmp, JSON.stringify({ key: k.key, secret: k.secret }), { mode: 0o600 });
          await rename(tmp, keyFile); // атомарно: файл либо целый, либо его нет
        }
        await rm(bootstrapFile, { force: true }); // временный пароль уже заменён, файл не нужен
        setSetting(db, 'setup.admin_username', s.username);
        setSetting(db, 'setup.step2', '1');
        addRevision(db, 'setup', `Мастер: администратор ${s.username} (бывшая ${BOOTSTRAP_USER}) с 2FA, служебный пользователь ${SERVICE_USER}`);
        const codes = s.recoveryCodes ?? [];
        s.recoveryCodes = undefined; // коды показываются один раз
        return { ok: true, recoveryCodes: codes };
      } catch (e) {
        request.log.error({ step, status: e instanceof KomodoError ? e.status : undefined }, 'мастер: подтверждение TOTP');
        // не ответ Komodo (сеть, таймаут): запрос мог дойти, исход неизвестен
        if (!(e instanceof KomodoError)) return err(reply, 502, 'outcome_unknown', `Исход неизвестен (${step}). Войдите заново (relogin) и повторите.`);
        if (!s.totpDone) {
          // Komodo сбрасывает подключение после первого же неверного кода (стенд: верный код следом получает 401): сразу начинаем новое
          s.enrollCookie = undefined;
          const totp = await deps.beginTotpEnrollment(url, s.adminJwt).catch(() => null);
          if (!totp) return err(reply, 409, 'no_admin_step', 'Код не принят, подключение TOTP сброшено: введите имя и пароль ещё раз.');
          s.enrollCookie = totp.cookie;
          s.enrollAt = Date.now();
          return reply.code(400).send({ error: 'totp_rejected', message: 'Код не принят, прежний QR больше не действует. Удалите запись в приложении, отсканируйте новый QR и введите новый код.', uri: totp.uri, png: totp.png });
        }
        return err(reply, 502, 'komodo_failed', komodoMsg(e, step) + '. Повторите: подтверждение TOTP уже выполнено.');
      }
    },
  );

  // Повторный вход администратора, если Orbit перезапускали между шагами 2 и 3
  app.post<{ Body: { username: string; password: string; code?: string } }>(
    '/api/setup/relogin',
    { schema: { body: { type: 'object', required: ['username', 'password'], additionalProperties: false, properties: {
      username: { type: 'string', maxLength: 256 }, password: { type: 'string', maxLength: 1024 }, code: { type: 'string', maxLength: 32 },
    } } } },
    async (request, reply) => {
      const s = sess(request);
      const { username, password, code } = request.body;
      const limitKey = `relogin:${request.ip}`;
      const wait = blockedFor(limitKey);
      if (wait) return reply.code(429).header('Retry-After', wait).send({ error: 'too_many_attempts', retryAfter: wait });
      if (username !== (getSetting(db, 'setup.admin_username') ?? getSetting(db, 'setup.admin_username_pending'))) {
        addFail(limitKey);
        return err(reply, 401, 'invalid_credentials', 'Неверное имя или пароль.');
      }
      try {
        let jwt: string;
        let viaTotp = false;
        if (code && s.loginCookie) {
          jwt = await deps.completeTotpLogin(url, s.loginCookie, code.trim());
          viaTotp = true;
        } else {
          const res = await deps.loginLocalUser(url, username, password);
          if (res.type === 'totp') {
            s.loginCookie = res.cookie;
            return { totp: true };
          }
          if (res.type === 'passkey') return err(reply, 409, 'passkey_unsupported', 'Запись Komodo защищена ключом доступа (passkey). Замените его в профиле Komodo на TOTP и войдите снова.');
          jwt = res.jwt;
        }
        s.adminJwt = jwt;
        s.username = username;
        s.totpDone = viaTotp; // вход с TOTP = подключение уже подтверждено, повторно не подтверждаем
        s.loginCookie = undefined;
        fails.delete(limitKey);
        return { ok: true };
      } catch (e) {
        request.log.warn({ status: e instanceof KomodoError ? e.status : undefined, err: e instanceof KomodoError ? undefined : (e as Error).name }, 'мастер: relogin');
        addFail(limitKey);
        s.loginCookie = undefined;
        return err(reply, 401, 'invalid_credentials', 'Неверное имя, пароль или код.');
      }
    },
  );

  // Шаг 3: тестовое сообщение
  app.post<{ Body: { token: string; chat_id: string; topic_id?: number; lang?: 'ru' | 'en' } }>(
    '/api/setup/telegram/test',
    { schema: { body: { type: 'object', required: ['token', 'chat_id'], additionalProperties: false, properties: {
      token: { type: 'string', pattern: '^[0-9]{3,20}:[A-Za-z0-9_-]{20,128}$' },
      chat_id: { type: 'string', pattern: '^(-?[0-9]{1,20}|@[A-Za-z0-9_]{3,64})$' },
      topic_id: { type: 'integer', minimum: 1 },
      lang: { enum: ['ru', 'en'] },
    } } } },
    async (request, reply) => {
      const s = sess(request);
      const { token, chat_id, topic_id, lang } = request.body;
      const text = lang === 'en' ? '🧪 <b>Orbit test message</b>\n\nIf you see it, notifications work.' : formatMessage('test', {});
      try {
        const res = await deps.fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id, text, parse_mode: 'HTML', ...(topic_id ? { message_thread_id: topic_id } : {}) }),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          const d = (await res.json().catch(() => ({}))) as { description?: string };
          const reason = (d.description ?? `HTTP ${res.status}`).replaceAll(token, '***');
          return err(reply, 400, 'telegram_failed', `Telegram отклонил сообщение: ${reason}`);
        }
      } catch {
        // текст сетевой ошибки может содержать URL с токеном: не пересказываем
        return err(reply, 502, 'telegram_unreachable', 'Не удалось связаться с Telegram.');
      }
      s.telegram = { token, chat_id, topic_id };
      return { ok: true };
    },
  );

  // Шаг 3: «сообщение пришло» -> токен в секрет Komodo, чат в настройки
  app.post('/api/setup/telegram/confirm', async (request, reply) => {
    const s = sess(request);
    if (!s.telegram) return err(reply, 409, 'no_test', 'Сначала отправьте тестовое сообщение.');
    if (!s.adminJwt) return err(reply, 409, 'admin_session_lost', 'Нужен повторный вход администратора.');
    const { token, chat_id, topic_id } = s.telegram;
    await writeToken(config.secretsDir, token); // файл токена для Notifier (CR-28 п. 1)
    const c = deps.client(url, s.adminJwt);
    const name = 'ORBIT_TELEGRAM_BOT_TOKEN';
    try {
      // повтор: переменная уже есть, тогда обновляем значение
      try {
        await c.createVariable({ name, value: token, is_secret: true });
      } catch (e) {
        // повтор: переменная уже есть. Не секретную не трогаем: токен попал бы в открытую переменную.
        const v = await c.getVariable(name).catch(() => null);
        if (!v) throw e;
        // TODO: смена is_secret у существующей переменной через API не подтверждена, поэтому только ошибка
        if (!v.is_secret) return err(reply, 409, 'variable_not_secret', `Переменная ${name} в Komodo уже есть и не секретная: удалите её или отметьте секретной и повторите.`);
        await c.updateVariableValue({ name, value: token });
      }
    } catch (e) {
      request.log.error({ status: e instanceof KomodoError ? e.status : undefined }, 'мастер: секрет Telegram');
      return err(reply, 502, 'komodo_failed', komodoMsg(e, 'сохранение токена в секретах Komodo'));
    }
    setSetting(db, 'telegram.chat_id', chat_id);
    setSetting(db, 'telegram.topic_id', topic_id ? String(topic_id) : '');
    setSetting(db, 'setup.step3', '1');
    addRevision(db, 'setup', 'Мастер: Telegram (токен в секрете Komodo)', { chat_id, topic_id: topic_id ?? null });
    s.telegram = undefined;
    return { ok: true };
  });

  // Шаг 3 можно пропустить (CR-53): с сервера бывает недоступен Telegram; «Обзор» напоминает, пока чат не задан
  app.post('/api/setup/telegram/skip', async (_request, reply) => {
    if (getSetting(db, 'setup.step2') !== '1') return err(reply, 409, 'no_admin_step', 'Сначала создайте администратора.');
    if (getSetting(db, 'setup.step3') !== '1') {
      setSetting(db, 'setup.step3', '1');
      addRevision(db, 'setup', 'Мастер: Telegram пропущен', {});
    }
    return { ok: true };
  });

  // Шаг 4: ключ бэкапов. Приватный главный ключ возвращается только этим ответом. Пока шаг не подтверждён, создание можно повторять:
  // иначе потеря ответа (обновили страницу) зашла бы в тупик. Неподтверждённый ключ не действует.
  app.post('/api/setup/backup-key', async (request, reply) => {
    if (getSetting(db, 'setup.step4') === '1') return err(reply, 409, 'already_done', 'Ключ уже создан и подтверждён.');
    try {
      const previous = !!getSetting(db, 'backup.age_public');
      const key = await createCandidate(db, config.secretsDir);
      return { privateKey: key.privateKey, publicKey: key.publicKey, previous, filename: 'age-key.txt' };
    } catch (e) {
      request.log.error({ err: (e as Error).name }, 'мастер: ключ бэкапов');
      return err(reply, 500, 'key_failed', 'Не удалось создать ключ бэкапов.');
    }
  });
  app.post<{ Body: { publicKey: string } }>('/api/setup/backup-key/confirm', { schema: { body: CONFIRM_BODY } }, async (request, reply) => {
    const { publicKey } = request.body;
    try {
      if ((await confirmKey(db, config.secretsDir, publicKey)) === 'mismatch') return reply.code(409).send(KEY_MISMATCH);
    } catch (e) {
      request.log.error({ err: (e as Error).name }, 'мастер: подтверждение ключа бэкапов');
      return err(reply, 500, 'key_failed', 'Не удалось включить ключ бэкапов. Повторите подтверждение.');
    }
    if (getSetting(db, 'setup.step4') !== '1') {
      setSetting(db, 'setup.step4', '1');
      addRevision(db, 'setup', 'Мастер: администратор подтвердил, что сохранил ключ бэкапов вне контроллера', { age_public: publicKey });
    }
    return { ok: true };
  });

  // Восстановление контроллера из бэкапа (ТЗ 14.2): те же ворота, что у остальных /api/setup (мастер не пройден, сессия по коду)
  if (registry) {
    registerControllerRestore(app, {
      config, db, registry,
      wizardStarted: () => getSetting(db, 'setup.step2') === '1' || !!getSetting(db, 'setup.admin_username_pending'),
      // терминалу нужен вход: временная учётная запись установщика, пока мастер не сменил её имя и пароль
      terminal: async () => {
        const pass = await readFile(bootstrapFile, 'utf8').then((t) => t.trim(), () => '');
        if (!pass) throw new Error('нет файла bootstrap-admin: временная учётная запись установщика недоступна');
        const res = await deps.loginLocalUser(url, BOOTSTRAP_USER, pass);
        if (res.type !== 'jwt') throw new Error('у временной учётной записи включён TOTP');
        return deps.client(url, res.jwt);
      },
    });
  }

  app.post('/api/setup/complete', async (request, reply) => {
    const state = ['setup.step1', 'setup.step2', 'setup.step3', 'setup.step4'].map((k) => getSetting(db, k) === '1');
    if (!state.every(Boolean)) return err(reply, 409, 'steps_incomplete', 'Пройдены не все шаги.');
    setSetting(db, 'setup.completed', 'true');
    // адреса администратора из мастера попадают в firewall.admin_allow_from черновика контроллера (отложено из M1)
    ensureControllerDraft(db, controllerOptions(config, allowList()));
    await rm(codeFile, { force: true });
    addRevision(db, 'setup', 'Мастер первого запуска завершён');
    sessions.clear();
    return reply.clearCookie('orbit_setup', { path: '/' }).send({ ok: true });
  });
}
