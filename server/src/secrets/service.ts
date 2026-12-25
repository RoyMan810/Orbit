// Ротация секретов (CR-48, ADR 0009). Правило: новый ключ выпускается и проверяется раньше, чем отзывается прежний.
// Ключи контейнеров меняет обычный план (пометки roles.regrant и секрета Gatus), остальное перевыпускается сразу.
// Значения секретов не попадают в ответы, логи, тексты ошибок, процедуры и SQLite.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { applyLock, loadRoleSecrets, saveVariable } from '../apply/apply.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { KEY_FILE as EXPORT_KEY_FILE } from '../export/service.ts';
import { HookError, hookRunOptions, HookUnknownError, runHook, type HookOutput, type RunOptions } from '../hooks/runner.ts';
import { setHookSecret } from '../incidents/routes.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { isUnknownOutcome, KomodoClient, KomodoError, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { markRotate, readRegrant, replaceRoleSecret } from '../monitoring/role-secrets.ts';
import { KOMODO_HOOK_VARIABLE } from '../monitoring/collect.ts';
import { buildContext, placedRoles, variableName } from '../render/context.ts';
import { SERVICE_USER } from '../setup/index.ts';
import { appliedTopology, isAdopted, type Topology } from '../topology/types.ts';
import { anyUpdating } from '../updates/module-update.ts';
import { isUpgrading } from '../updates/controller.ts';
import { msg } from '../util.ts';
import { gatusHook, noteRotated, readHookRotation, readRotatedAt, writeHookRotation } from './state.ts';

export type SecretsClient = StackApi & Pick<KomodoClient, 'listUsers' | 'createApiKeyForServiceUser' | 'deleteApiKeyForServiceUser'>;

export interface SecretsDeps {
  db: Db;
  config: Pick<Config, 'secretsDir' | 'komodoUrl'>;
  registry: ModuleRegistry;
  log: { warn(o: object, m: string): void };
  /** Клиент администратора; подменяется в тестах. */
  client?: (jwt: string) => SecretsClient;
  /** Клиент с проверяемым ключом служебного пользователя. */
  keyClient?: (key: string, secret: string) => Pick<KomodoClient, 'listServers' | 'listStacks'>;
  hook?: RunOptions;
}

export interface SecretItem {
  id: string;
  title: string;
  what: string;
  used_by: string;
  method: 'button' | 'procedure';
  /** Запрос кнопки; тело дополняется подтверждением. */
  action?: { method: 'POST'; path: string; body: object };
  rotated_at: string | null;
  available: boolean;
  reason: string | null;
  /** Что ещё не сделано (ждёт плана, отзыв прежнего). */
  pending: string | null;
}

export interface RotateResult {
  /** done: перевыпущен; planned: нужен обычный план; incomplete: новый действует, прежний не отозван. */
  status: 'done' | 'planned' | 'incomplete';
  message: string;
  procedure_id?: number;
}

export class SecretError extends Error {
  readonly code: number;
  readonly error: string;
  constructor(code: number, error: string, message: string) {
    super(message);
    this.code = code;
    this.error = error;
  }
}

/** Ключи доступа к панели, которые Orbit выпускает сам. ORBIT: токен самого Orbit, остальные держат контейнеры. */
const ORBIT_TOKEN = { module: 'remnawave', role: 'panel', secret: 'API_TOKEN', title: 'API-токен панели Remnawave', what: 'Токен, которым Orbit ходит в API панели', used_by: 'хуки Orbit (ноды, страница подписки, проверки)' };
const CONTAINER_TOKENS = [
  { module: 'bedolaga', role: 'bot', secret: 'REMNAWAVE_API_KEY', title: 'Ключ API бота Bedolaga', what: 'Токен панели, которым бот ходит в API', used_by: 'стек бота (перезапуск через план)' },
  { module: 'remnawave', role: 'subscription-page', secret: 'SUB_API_TOKEN', title: 'Токен Subscription Page', what: 'Токен панели страницы подписки', used_by: 'стек страницы подписки (перезапуск через план)' },
];
const SERVICE_KEY_ID = 'komodo-service-key';
const EXPORT_KEY_ID = 'export-git-key';

const CONTROLLER_PROCEDURES: [string, string, string][] = [
  ['KOMODO_JWT_SECRET', 'Подпись сессий Komodo', 'Komodo Core; смена отзывает все сессии'],
  ['KOMODO_DATABASE_PASSWORD', 'Пароль БД Komodo', 'Komodo Core и его БД'],
  ['KOMODO_WEBHOOK_SECRET', 'Секрет вебхуков Komodo', 'Komodo Core'],
  ['ORBIT_TELEGRAM_BOT_TOKEN', 'Токен Telegram-бота уведомлений (выдаёт BotFather)', 'Notifier Orbit (файл telegram-bot-token)'],
  ['backup-age-key', 'Ключ шифрования бэкапов', 'задания бэкапа, проверка и восстановление копий'],
];

const serviceKeyFile = (d: SecretsDeps) => join(d.config.secretsDir, 'komodo-service.json');
/** id прежних и непринятых ключей служебного пользователя, которые ещё не удалены в Komodo. Файл 600: id это половина ключа. */
const oldKeysFile = (d: SecretsDeps) => join(d.config.secretsDir, 'komodo-old-keys.json');

const readServiceKey = (d: SecretsDeps) =>
  readFile(serviceKeyFile(d), 'utf8').then((t) => JSON.parse(t) as { key?: string; secret?: string }).then((k) => (k?.key && k.secret ? { key: k.key, secret: k.secret } : null), () => null);
const readOldKeys = (d: SecretsDeps): Promise<string[]> => readFile(oldKeysFile(d), 'utf8').then((t) => JSON.parse(t) as string[], () => []);

async function writeSecretFile(path: string, value: unknown) {
  const tmp = `${path}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, path);
}
const writeOldKeys = (d: SecretsDeps, ids: string[]) => (ids.length ? writeSecretFile(oldKeysFile(d), ids) : rm(oldKeysFile(d), { force: true }));

/** Удаляет в Komodo всё из списка, кроме действующего ключа; что не удалилось, остаётся в списке. */
async function cleanupKeys(d: SecretsDeps, client: SecretsClient): Promise<number> {
  const current = (await readServiceKey(d))?.key;
  const left: string[] = [];
  for (const id of await readOldKeys(d)) {
    if (id === current) continue;
    try {
      await client.deleteApiKeyForServiceUser(id);
    } catch (e) {
      d.log.warn({ status: e instanceof KomodoError ? e.status : undefined }, 'прежний ключ служебного пользователя не удалён');
      left.push(id);
    }
  }
  await writeOldKeys(d, left);
  return left.length;
}

const placedOf = (d: SecretsDeps, t: Topology | null) => (t ? placedRoles(t, d.registry) : []);

/** Почему ключ панели сейчас нельзя перевыпустить; null: можно. */
function tokenRefusal(d: SecretsDeps, t: Topology | null, x: { module: string; role: string }): string | null {
  if (!t) return 'Ещё ничего не применено';
  const placed = placedOf(d, t);
  const own = placed.filter((p) => p.moduleId === x.module && p.name === x.role);
  if (!own.length) return `Роль ${x.module}.${x.role} не развёрнута`;
  // ключи выпускает панель: принятая панель тоже запрещает
  const panel = placed.filter((p) => p.moduleId === ORBIT_TOKEN.module && p.name === ORBIT_TOKEN.role);
  if (!panel.length) return 'Панель Remnawave не развёрнута';
  if ([...own, ...panel].some((p) => isAdopted(p.server, p.name))) return 'Принятая установка: Orbit её ключи не выпускает и не отзывает, смените вручную и введите новое значение';
  return null;
}

export async function listSecrets(d: SecretsDeps): Promise<SecretItem[]> {
  const t = appliedTopology(d.db);
  const at = readRotatedAt(d.db);
  const marks = readRegrant(d.db);
  const button = (id: string, title: string, what: string, used_by: string, reason: string | null, pending: string | null = null, action?: SecretItem['action']): SecretItem =>
    ({ id, title, what, used_by, method: 'button', action: action ?? { method: 'POST', path: `/api/secrets/${id}/rotate`, body: { confirm: true } }, rotated_at: at[id] ?? null, available: !reason, reason, pending });
  const out: SecretItem[] = [];

  const orbitId = variableName(ORBIT_TOKEN.module, ORBIT_TOKEN.secret);
  out.push(button(orbitId, ORBIT_TOKEN.title, ORBIT_TOKEN.what, ORBIT_TOKEN.used_by, tokenRefusal(d, t, ORBIT_TOKEN)));
  for (const x of CONTAINER_TOKENS) {
    const id = variableName(x.module, x.secret);
    const mark = marks.find((m) => m.variable === id);
    const pending = !mark ? null : mark.phase === 'revoke' ? 'Прежний ключ ещё не отозван: примените план' : 'Ждёт применения плана';
    out.push(button(id, x.title, x.what, x.used_by, tokenRefusal(d, t, x), pending));
  }
  const oldKeys = (await readOldKeys(d)).length;
  out.push(button(SERVICE_KEY_ID, 'Ключ служебного пользователя Komodo', 'API-ключ, с которым Orbit работает в фоне', 'мониторинг, бэкапы, обновления, экспорт',
    (await readServiceKey(d)) ? null : 'Файл komodo-service.json не найден', oldKeys ? `Не удалено прежних ключей: ${oldKeys} (повторите перевыпуск или удалите в Komodo)` : null));
  const gatus = t ? gatusHook(d.registry, t) : null;
  if (gatus) {
    const adopted = gatus.roles.some((p) => isAdopted(p.server, p.name));
    out.push(button(gatus.variable, 'Секрет приёмника событий Gatus', 'Секрет в адресе, по которому Gatus сообщает о сбоях', 'стеки Gatus (перезапуск через план)',
      adopted ? 'Принятая установка: Orbit её не меняет' : null, readHookRotation(d.db) ? 'Ждёт применения плана' : null));
  }
  const komodoHook = d.db.prepare("SELECT 1 FROM hook_secrets WHERE source = 'komodo'").get();
  out.push(button(KOMODO_HOOK_VARIABLE, 'Секрет приёмника событий Komodo', 'Секрет в адресе alerter Komodo', 'alerter orbit в Komodo', komodoHook ? null : 'Приёмник ещё не настроен: примените план с мониторингом'));
  const exported = d.db.prepare("SELECT created_at FROM revisions WHERE summary = 'Настройки: заменён ключ репозитория экспорта' ORDER BY id DESC LIMIT 1").get() as { created_at: string } | undefined;
  out.push({
    ...button(EXPORT_KEY_ID, 'Ключ экспорта Git', 'SSH-ключ репозитория экспорта; после замены добавьте новый открытый ключ в репозиторий', 'отправка конфигурации в Git',
      existsSync(join(d.config.secretsDir, EXPORT_KEY_FILE)) ? null : 'Ключ ещё не создан', null, { method: 'POST', path: '/api/export/key', body: { replace: true } }),
    rotated_at: exported?.created_at ?? null,
  });

  const procedure = (id: string, title: string, used_by: string): SecretItem =>
    ({ id, title, what: title, used_by, method: 'procedure', rotated_at: at[id] ?? null, available: false, reason: 'Процедура описана в docs/secrets.md', pending: null });
  const buttons = new Set(out.map((x) => x.id));
  const roles = new Map<string, Set<string>>();
  for (const p of placedOf(d, t)) {
    for (const s of p.moduleId ? [...(p.role.stack?.secrets ?? []), ...(p.role.stack?.hook_secrets ?? [])] : []) {
      const id = variableName(p.moduleId!, s);
      if (!buttons.has(id)) roles.set(id, (roles.get(id) ?? new Set()).add(`${p.server.id}-${p.name}`));
    }
  }
  for (const [id, used] of roles) out.push(procedure(id, `Секрет ${id}`, [...used].join(', ')));
  for (const [id, title, used] of CONTROLLER_PROCEDURES) out.push(procedure(id, title, used));
  return out;
}

export async function rotateSecret(d: SecretsDeps, id: string, jwt: string, author: string): Promise<RotateResult> {
  const item = (await listSecrets(d)).find((x) => x.id === id);
  if (!item) throw new SecretError(404, 'not_found', 'Такого секрета нет');
  if (item.method !== 'button' || id === EXPORT_KEY_ID) throw new SecretError(409, 'no_button', id === EXPORT_KEY_ID ? 'Замените ключ через POST /api/export/key' : 'Для этого секрета есть только процедура в docs/secrets.md');
  if (!item.available) throw new SecretError(409, 'unavailable', item.reason!);
  if (applyLock.running || anyUpdating() || isUpgrading(d.db)) throw new SecretError(409, 'busy', 'Идёт применение или обновление: перевыпуск после него');

  const container = CONTAINER_TOKENS.find((x) => variableName(x.module, x.secret) === id);
  const t = appliedTopology(d.db);
  if (container) {
    markRotate(d.db, id, `r${Date.now().toString(36)}`);
    addRevision(d.db, author, `Запрошен перевыпуск: ${id}`);
    return { status: 'planned', message: 'Новый ключ выпустит план: он перезапустит потребителя и после проверки отзовёт прежний' };
  }
  if (t && gatusHook(d.registry, t)?.variable === id) {
    writeHookRotation(d.db, 'create');
    addRevision(d.db, author, `Запрошен перевыпуск: ${id}`);
    return { status: 'planned', message: 'Новый секрет выпустит план: он перезапустит Gatus, прежний принимается до этого' };
  }

  // applyLock: план не должен строиться на половине замены
  applyLock.running = true;
  const hidden = new Set<string>();
  const scrub = (text: string) => [...hidden].reduce((acc, v) => (v ? acc.split(v).join('***') : acc), text);
  const procedure = startProcedure(d.db, 'secret.rotate', author, { secret: id });
  try {
    const client = (d.client ?? ((token) => new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'jwt', jwt: token } })))(jwt);
    const note = id === SERVICE_KEY_ID ? await rotateServiceKey(d, client, hidden)
      : id === KOMODO_HOOK_VARIABLE ? await rotateKomodoHook(d, client, hidden)
      : await rotateOrbitToken(d, client, t!, hidden);
    noteRotated(d.db, id, author);
    finishProcedure(d.db, procedure, note ? 'failed' : 'succeeded', note ? scrub(note) : undefined);
    return { status: note ? 'incomplete' : 'done', message: scrub(note ?? 'Перевыпущен, прежний ключ отозван'), procedure_id: procedure };
  } catch (e) {
    const unknown = !(e instanceof SecretError) && !(e instanceof HookError) && (e instanceof HookUnknownError || isUnknownOutcome(e));
    // тело ответа Komodo может повторять запрос со значением: наружу идёт только статус
    const text = scrub(e instanceof KomodoError ? `Komodo ответил HTTP ${e.status}` : msg(e));
    const message = unknown ? `Исход неизвестен, прежний ключ не отзывался; повторите перевыпуск. ${text}` : text;
    finishProcedure(d.db, procedure, unknown ? 'unknown' : 'failed', message);
    throw new SecretError(502, unknown ? 'outcome_unknown' : 'rotate_failed', message);
  } finally {
    applyLock.running = false;
  }
}

/** Возвращает замечание, если новый ключ действует, а прежний отозвать не вышло. */
async function rotateServiceKey(d: SecretsDeps, client: SecretsClient, hidden: Set<string>): Promise<string | null> {
  const old = (await readServiceKey(d))!;
  hidden.add(old.secret);
  await cleanupKeys(d, client); // хвосты прерванной замены
  const user = (await client.listUsers()).find((u) => u.username === SERVICE_USER);
  if (!user) throw new SecretError(409, 'rotate_failed', `Пользователя ${SERVICE_USER} в Komodo нет`);
  // ответ потерян: id ключа неизвестен, такой ключ orbit-* удаляется только в Komodo
  const made = await client.createApiKeyForServiceUser({ user_id: user._id.$oid, name: `orbit-${randomBytes(4).toString('hex')}`, expires: 0 });
  hidden.add(made.secret);
  // в списке оба: что бы ни оборвалось дальше, удалится тот, который не действует
  await writeOldKeys(d, [...new Set([...(await readOldKeys(d)), made.key, old.key])]);
  try {
    const probe = (d.keyClient ?? ((key, secret) => new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'apiKey', apiKey: key, apiSecret: secret } })))(made.key, made.secret);
    await probe.listServers();
    await probe.listStacks();
  } catch (e) {
    const left = await cleanupKeys(d, client);
    const why = e instanceof KomodoError ? `Komodo ответил HTTP ${e.status}` : 'Komodo не ответил';
    throw new SecretError(502, 'rotate_failed', `Новый ключ не прошёл проверку (${why}), прежний действует${left ? '; новый ключ не удалён, удалите его в Komodo' : ''}`);
  }
  await writeSecretFile(serviceKeyFile(d), { key: made.key, secret: made.secret });
  return (await cleanupKeys(d, client)) ? 'Новый ключ действует, но прежний не удалён: повторите перевыпуск или удалите его в Komodo' : null;
}

/** Alerter Komodo берёт значение из Variable по ссылке, перезапуск не нужен: хеш меняется сразу после проверенной записи. */
async function rotateKomodoHook(d: SecretsDeps, client: SecretsClient, hidden: Set<string>): Promise<null> {
  const value = randomBytes(32).toString('base64url');
  hidden.add(value);
  let failure: unknown;
  await saveVariable(client, KOMODO_HOOK_VARIABLE, value).catch((e: unknown) => (failure = e));
  // сверка: запись могла примениться без ответа
  const now = await client.getVariable(KOMODO_HOOK_VARIABLE).then((v) => v.value, () => null);
  if (now !== value) throw failure ?? new SecretError(502, 'rotate_failed', 'Новое значение не записано в Komodo, прежнее действует');
  setHookSecret(d.db, 'komodo', value);
  return null;
}

async function rotateOrbitToken(d: SecretsDeps, client: SecretsClient, t: Topology, hidden: Set<string>): Promise<string | null> {
  const { module, role, secret } = ORBIT_TOKEN;
  const manifest = d.registry.get(module)!;
  const server = placedRoles(t, d.registry).find((p) => p.moduleId === module && p.name === role)!.server.id;
  const variable = variableName(module, secret);
  const id = `r${Date.now().toString(36)}`;
  const load = async () => {
    const s = await loadRoleSecrets(client, d.registry, module, role);
    Object.values(s).forEach((v) => hidden.add(v));
    return s;
  };
  const hook = async (name: 'grant' | 'health', secrets: Record<string, string>, action?: 'issue' | 'discard' | 'revoke'): Promise<HookOutput> => {
    const out = await runHook(
      join(d.registry.dirOf(module), manifest.hooks![name]!),
      {
        hook: name, module, role, server, context: buildContext(t, d.registry, server, role), secrets,
        ...(action ? { grant: { capability: 'remnawave.api', scopes: [], consumer: { module, role: 'api', server }, ...{ rotate: { action, id } } } } : {}),
      },
      hookRunOptions(manifest, d.hook),
    );
    if (out.secret) hidden.add(out.secret);
    return out;
  };
  const apply = async (value: string) => {
    await saveVariable(client, variable, value);
    await replaceRoleSecret({ db: d.db, registry: d.registry, topology: t, secretsDir: d.config.secretsDir }, module, secret, value);
  };

  const before = await load();
  const issued = await hook('grant', before, 'issue');
  if (issued.status === 'fail' || !issued.secret) throw new SecretError(502, 'rotate_failed', issued.message ?? 'Новый токен не выпущен, прежний действует');
  await apply(issued.secret);
  // проверка потребителя: health панели с токеном, прочитанным из Variable
  const checked = await load().then((s) => hook('health', s)).catch((e: unknown) => ({ status: 'fail' as const, message: msg(e) }));
  const old = before[secret];
  if (checked.status !== 'ok') {
    // прежнего не было: возвращать нечего, новый остаётся
    if (!old) throw new SecretError(502, 'rotate_failed', `Проверка на новом токене не прошла: ${checked.message ?? ''}`);
    await apply(old); // новый убирается только после того, как прежний вернулся в Variable
    await hook('grant', before, 'discard').catch(() => null); // не удалился: отзовётся при следующем перевыпуске
    throw new SecretError(502, 'rotate_failed', `Проверка на новом токене не прошла, прежний возвращён: ${checked.message ?? ''}`);
  }
  const revoked = await hook('grant', before, 'revoke').catch((e: unknown) => ({ status: 'fail' as const, message: msg(e) }));
  return revoked.status === 'ok' ? null : `Новый токен действует, прежний не отозван: ${revoked.message ?? ''}. Повторите перевыпуск`;
}
