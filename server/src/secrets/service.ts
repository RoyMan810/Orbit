// Ротация секретов. Правило: новый ключ выпускается и проверяется раньше, чем отзывается прежний.
// Ключи контейнеров меняет обычный план (пометки roles.regrant и секрета Gatus), остальное перевыпускается сразу.
// Значения секретов не попадают в ответы, логи, тексты ошибок, процедуры и SQLite.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { applyLock, loadRoleSecrets, saveVariable } from '../apply/apply.ts';
import { tryLock } from '../backup/run.ts';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { KEY_FILE as EXPORT_KEY_FILE } from '../export/service.ts';
import { HookError, hookRunOptions, HookUnknownError, runHook, type HookOutput, type RunOptions } from '../hooks/runner.ts';
import { dropPreviousHookSecrets, hasPreviousHookSecrets, keepPreviousHookSecret, setHookSecret } from '../incidents/routes.ts';
import { addRevision, finishProcedure, startProcedure } from '../journal.ts';
import { isUnknownOutcome, KomodoClient, KomodoError, needsRelogin, RELOGIN, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { isMasked, markRotate, readRegrant, replaceRoleSecret, writeSecretJson } from '../monitoring/role-secrets.ts';
import { KOMODO_HOOK_VARIABLE } from '../monitoring/collect.ts';
import { buildContext, capabilityProvider, grantNeeds, placedRoles, variableName } from '../render/context.ts';
import { getSetting, SERVICE_USER } from '../setup/index.ts';
import { appliedTopology, isAdopted, type Topology } from '../topology/types.ts';
import { anyUpdating } from '../updates/module-update.ts';
import { isUpgrading } from '../updates/controller.ts';
import { msg } from '../util.ts';
import { gatusHook, noteRotated, readHookRotation, readRotatedAt, readTokens, FOREIGN_TOKEN, tokenCleanup, tokenCurrent, tokenForeignPending, tokenIssued, tokenLabel, tokenReplaced, tokenRevoked, type TokenRecord, unrevoked, writeHookRotation } from './state.ts';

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
  /** Только у перевыпуска кнопкой: секрет сменится сразу или после применения плана. */
  apply?: 'now' | 'plan';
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

const writeOldKeys = (d: SecretsDeps, ids: string[]) => (ids.length ? writeSecretJson(oldKeysFile(d), ids) : rm(oldKeysFile(d), { force: true }));

/** Удаляет в Komodo всё из списка, кроме действующего ключа; что не удалилось, остаётся в списке. */
async function cleanupKeys(d: SecretsDeps, client: SecretsClient): Promise<number> {
  const current = (await readServiceKey(d))?.key;
  // действующий ключ неизвестен (файл не читается): любой из списка может им быть
  if (!current) return (await readOldKeys(d)).length;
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
type Placed = ReturnType<typeof placedRoles>[number];

/** Токен, объявленный модулем: потребитель (requires[].secret) или собственный (tokens роли). Ядро имён модулей не знает. */
interface TokenSpec {
  id: string;
  module: string;
  role: string;
  secret: string;
  title: string;
  what: string;
  used_by: string;
  /** Секрет только для хуков: перевыпускается сразу; иначе контейнер перезапускает план. */
  immediate: boolean;
  capability: string;
  consumers: Placed[];
  /** Роль, чей хук grant выпускает токен. */
  provider?: Placed;
}

function tokenSpecs(d: SecretsDeps, t: Topology | null): TokenSpec[] {
  const all = placedOf(d, t);
  const out = new Map<string, TokenSpec>();
  for (const p of all) {
    if (!p.moduleId) continue;
    const needs = grantNeeds(d.registry, p.moduleId, p.role);
    const declared = p.role.tokens ?? {};
    for (const secret of new Set([...needs.map((n) => n.secret), ...Object.keys(declared)])) {
      const id = variableName(p.moduleId, secret);
      const have = out.get(id);
      if (have) {
        have.consumers.push(p);
        continue;
      }
      const need = needs.find((n) => n.secret === secret);
      const immediate = !need && !!p.role.stack?.hook_secrets?.includes(secret);
      const required = [...(p.role.requires ?? []), ...(d.registry.get(p.moduleId)?.requires ?? [])].map((r) => r.capability);
      const capability = need?.capability ?? (immediate ? p.role.provides?.[0]?.capability : required.find((c) => capabilityProvider(all, d.registry, c, p.server.id)?.moduleId === p.moduleId)) ?? '';
      const info = declared[secret];
      out.set(id, {
        id, module: p.moduleId, role: p.name, secret, immediate, capability, consumers: [p],
        title: info?.title ?? `Ключ ${secret} роли ${p.moduleId}.${p.name}`,
        what: info?.what ?? `Токен возможности ${capability}`,
        used_by: info?.used_by ?? `стек роли ${p.name}`,
        provider: immediate ? p : capabilityProvider(all, d.registry, capability, p.server.id),
      });
    }
  }
  return [...out.values()];
}

/** Умеет ли поставщик перевыпускать: без grant_rotation у секрета только процедура. */
const rotatable = (d: SecretsDeps, x: TokenSpec) => {
  const m = x.provider && d.registry.get(x.provider.moduleId!);
  return !!m?.grant_rotation && !!m.hooks?.grant && (!x.immediate || !!m.hooks.health);
};

const tokenRefusal = (x: TokenSpec): string | null =>
  [...x.consumers, x.provider!].some((p) => isAdopted(p.server, p.name)) ? 'Принятая установка: Orbit её ключи не выпускает и не отзывает, смените вручную и введите новое значение' : null;

/** Что осталось живым в панели после прежних перевыпусков (имена и начало uuid, не значения). */
function leftovers(r: TokenRecord | undefined): string[] {
  if (!r) return [];
  const names = unrevoked(r).map((x) => tokenLabel(r.ids, x));
  return [
    ...(names.length ? [`Не отозвано прежних токенов: ${names.length} (${names.join(', ')})`] : []),
    ...(r.foreign ? [FOREIGN_TOKEN] : []),
  ];
}
/** Пока не все точки перезапущены, Gatus-приёмник принимает и прежний секрет. */
function hookPending(d: SecretsDeps, hook: NonNullable<ReturnType<typeof gatusHook>>): string | null {
  const state = readHookRotation(d.db);
  if (!state && !hasPreviousHookSecrets(d.db, 'gatus')) return null;
  const waiting = new Set((d.db.prepare('SELECT stack FROM pending_redeploy').all() as { stack: string }[]).map((r) => r.stack));
  const stacks = hook.stacks.filter((x) => waiting.has(x));
  return state === 'deploy' && stacks.length ? `Прежний секрет ещё принимается: не перезапущены ${stacks.join(', ')}` : 'Ждёт применения плана';
}

export async function listSecrets(d: SecretsDeps): Promise<SecretItem[]> {
  const t = appliedTopology(d.db);
  const at = readRotatedAt(d.db);
  const marks = readRegrant(d.db);
  const button = (id: string, title: string, what: string, used_by: string, reason: string | null, pending: string | null = null, apply?: SecretItem['apply'], action?: SecretItem['action']): SecretItem =>
    ({ id, title, what, used_by, method: 'button', ...(apply ? { apply } : {}), action: action ?? { method: 'POST', path: `/api/secrets/${id}/rotate`, body: { confirm: true } }, rotated_at: at[id] ?? null, available: !reason, reason, pending });
  const out: SecretItem[] = [];

  const records = readTokens(d.db);
  const specs = tokenSpecs(d, t);
  for (const x of specs) {
    const mark = marks.find((m) => m.variable === x.id);
    const waiting = !mark ? null : mark.phase === 'revoke' ? 'Прежний ключ ещё не отозван: примените план' : 'Ждёт применения плана';
    const pending = [...(waiting ? [waiting] : []), ...leftovers(records[x.id])].join('; ') || null;
    if (rotatable(d, x)) out.push(button(x.id, x.title, x.what, x.used_by, tokenRefusal(x), pending, x.immediate ? 'now' : 'plan'));
    else out.push({ ...button(x.id, x.title, x.what, x.used_by, 'Модуль не умеет перевыпускать этот ключ: процедура в docs/secrets.md', pending), method: 'procedure', action: undefined });
  }
  // роль убрана из топологии, а выпущенные ей токены остались в панели
  for (const [id, r] of Object.entries(records)) {
    const names = Object.keys(r.ids).map((x) => tokenLabel(r.ids, x));
    if (t && names.length && !specs.some((x) => x.id === id)) {
      out.push({ id, title: `Токены ${id}`, what: 'Токены роли, убранной из топологии', used_by: 'никто', method: 'procedure', rotated_at: at[id] ?? null, available: false, reason: 'Роли больше нет: удалите токены в панели вручную', pending: `Остались в панели: ${names.join(', ')}` });
    }
  }
  const current = (await readServiceKey(d))?.key;
  const oldKeys = (await readOldKeys(d)).filter((x) => x !== current).length;
  out.push(button(SERVICE_KEY_ID, 'Ключ служебного пользователя Komodo', 'API-ключ, с которым Orbit работает в фоне', 'мониторинг, бэкапы, обновления, экспорт',
    current ? null : 'Файл komodo-service.json не найден', oldKeys ? `Не удалено прежних ключей: ${oldKeys} (повторите перевыпуск или удалите в Komodo)` : null, 'now'));
  const gatus = t ? gatusHook(d.registry, t) : null;
  if (gatus) {
    const adopted = gatus.roles.some((p) => isAdopted(p.server, p.name));
    out.push(button(gatus.variable, 'Секрет приёмника событий Gatus', 'Секрет в адресе, по которому Gatus сообщает о сбоях', 'стеки Gatus (перезапуск через план)',
      adopted ? 'Принятая установка: Orbit её не меняет' : null, hookPending(d, gatus), 'plan'));
  }
  const komodoHook = d.db.prepare("SELECT 1 FROM hook_secrets WHERE source = 'komodo'").get();
  out.push(button(KOMODO_HOOK_VARIABLE, 'Секрет приёмника событий Komodo', 'Секрет в адресе alerter Komodo', 'alerter orbit в Komodo', komodoHook ? null : 'Приёмник ещё не настроен: примените план с мониторингом',
    hasPreviousHookSecrets(d.db, 'komodo') ? 'Прежний секрет ещё принимается: примените план' : null, 'now'));
  const exported = d.db.prepare("SELECT created_at FROM revisions WHERE summary = 'Настройки: заменён ключ репозитория экспорта' ORDER BY id DESC LIMIT 1").get() as { created_at: string } | undefined;
  out.push({
    ...button(EXPORT_KEY_ID, 'Ключ экспорта Git', 'SSH-ключ репозитория экспорта; после замены добавьте новый открытый ключ в репозиторий', 'отправка конфигурации в Git',
      existsSync(join(d.config.secretsDir, EXPORT_KEY_FILE)) ? null : 'Ключ ещё не создан', null, undefined, { method: 'POST', path: '/api/export/key', body: { replace: true } }),
    rotated_at: exported?.created_at ?? null,
  });

  const procedure = (id: string, title: string, what: string, used_by: string): SecretItem =>
    ({ id, title, what, used_by, method: 'procedure', rotated_at: at[id] ?? null, available: false, reason: 'Процедура описана в docs/secrets.md', pending: null });
  const buttons = new Set(out.map((x) => x.id));
  const roles = new Map<string, Set<string>>();
  for (const p of placedOf(d, t)) {
    for (const s of p.moduleId ? [...(p.role.stack?.secrets ?? []), ...(p.role.stack?.hook_secrets ?? [])] : []) {
      const id = variableName(p.moduleId!, s);
      if (!buttons.has(id)) roles.set(id, (roles.get(id) ?? new Set()).add(`${p.server.id}-${p.name}`));
    }
  }
  for (const [id, used] of roles) out.push(procedure(id, id, 'Секрет модуля', [...used].join(', ')));
  for (const [id, title, used] of CONTROLLER_PROCEDURES) out.push(procedure(id, title, 'Секрет контроллера', used));
  return out;
}

export async function rotateSecret(d: SecretsDeps, id: string, jwt: string, author: string): Promise<RotateResult> {
  const item = (await listSecrets(d)).find((x) => x.id === id);
  if (!item) throw new SecretError(404, 'not_found', 'Такого секрета нет');
  if (item.method !== 'button' || id === EXPORT_KEY_ID) throw new SecretError(409, 'no_button', id === EXPORT_KEY_ID ? 'Замените ключ через POST /api/export/key' : 'Для этого секрета есть только процедура в docs/secrets.md');
  if (!item.available) throw new SecretError(409, 'unavailable', item.reason!);
  const t = appliedTopology(d.db);
  // замки серверов те же, что у бэкапа, проверки копий и восстановления. Ключ Komodo нужен им всем, токен панели только её серверу,
  // пометки для плана и секрет приёмника Komodo серверов не занимают
  const panel = tokenSpecs(d, t).find((x) => x.id === id && x.immediate)?.provider?.server.id;
  const servers = id === SERVICE_KEY_ID ? (t?.servers ?? []).map((s) => s.id) : panel ? [panel] : [];
  const locks: (() => void)[] = [];
  try {
    for (const server of servers) {
      const unlock = tryLock(server, 'идёт перевыпуск секрета');
      if (!unlock) throw new SecretError(409, 'busy', 'Идёт бэкап или восстановление: перевыпуск после них');
      locks.push(unlock);
    }
    if (applyLock.running || anyUpdating() || isUpgrading(d.db)) throw new SecretError(409, 'busy', 'Идёт применение или обновление: перевыпуск после них');
    if (getSetting(d.db, 'import.state')) throw new SecretError(409, 'busy', 'Идёт импорт конфигурации: перевыпуск после него');
    return await startRotation(d, id, jwt, author, t);
  } finally {
    locks.forEach((unlock) => unlock());
  }
}

async function startRotation(d: SecretsDeps, id: string, jwt: string, author: string, t: Topology | null): Promise<RotateResult> {
  const token = tokenSpecs(d, t).find((x) => x.id === id);
  if (token && !token.immediate) {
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
    const client = (d.client ?? ((jwtToken) => new KomodoClient({ baseUrl: d.config.komodoUrl, auth: { type: 'jwt', jwt: jwtToken } })))(jwt);
    const note = id === SERVICE_KEY_ID ? await rotateServiceKey(d, client, hidden)
      : id === KOMODO_HOOK_VARIABLE ? await rotateKomodoHook(d, client, hidden)
      : await rotateToken(d, client, t!, token!, hidden);
    // напоминание о чужом прежнем токене не делает перевыпуск незавершённым
    const incomplete = !!note && note !== FOREIGN_TOKEN;
    noteRotated(d.db, id, author, note ? scrub(note) : undefined);
    finishProcedure(d.db, procedure, incomplete ? 'failed' : 'succeeded', incomplete ? scrub(note) : undefined);
    const message = incomplete ? note : note ? `Перевыпущен. ${note}` : 'Перевыпущен, прежний ключ отозван';
    return { status: incomplete ? 'incomplete' : 'done', message: scrub(message), procedure_id: procedure };
  } catch (e) {
    const unknown = e instanceof SecretError ? e.error === 'outcome_unknown' : !(e instanceof HookError) && (e instanceof HookUnknownError || isUnknownOutcome(e));
    // тело ответа Komodo может повторять запрос со значением: наружу идёт только статус
    const text = needsRelogin(e) ? RELOGIN : scrub(e instanceof KomodoError ? `Komodo ответил HTTP ${e.status}` : msg(e));
    const message = unknown && !(e instanceof SecretError) ? `Исход неизвестен, прежний ключ не отзывался; повторите перевыпуск. ${text}` : text;
    finishProcedure(d.db, procedure, unknown ? 'unknown' : 'failed', message);
    throw new SecretError(e instanceof SecretError ? e.code : 502, unknown ? 'outcome_unknown' : e instanceof SecretError ? e.error : 'rotate_failed', message);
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
  const name = `orbit-${randomBytes(4).toString('hex')}`;
  // ответ потерян: id ключа неизвестен, такой ключ удаляется только в Komodo
  const made = await client.createApiKeyForServiceUser({ user_id: user._id.$oid, name, expires: 0 }).catch((e: unknown) => {
    if (!isUnknownOutcome(e)) throw e;
    throw new SecretError(502, 'outcome_unknown', `Исход неизвестен, прежний ключ действует. В Komodo мог остаться ключ "${name}" пользователя ${SERVICE_USER}: удалите его там`);
  });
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
  await writeSecretJson(serviceKeyFile(d), { key: made.key, secret: made.secret });
  return (await cleanupKeys(d, client)) ? 'Новый ключ действует, но прежний не удалён: повторите перевыпуск или удалите его в Komodo' : null;
}

/** Alerter Komodo берёт значение из Variable по ссылке, перезапуск не нужен. Пока запись не подтверждена, принимаются оба значения. */
async function rotateKomodoHook(d: SecretsDeps, client: SecretsClient, hidden: Set<string>): Promise<null> {
  const value = randomBytes(32).toString('base64url');
  hidden.add(value);
  keepPreviousHookSecret(d.db, 'komodo');
  setHookSecret(d.db, 'komodo', value);
  let failure: unknown;
  await saveVariable(client, KOMODO_HOOK_VARIABLE, value).catch((e: unknown) => (failure = e));
  // сверка: запись могла примениться без ответа
  const now = await client.getVariable(KOMODO_HOOK_VARIABLE).then((v) => v.value, () => undefined);
  if (now === undefined) throw new SecretError(502, 'outcome_unknown', 'Исход неизвестен: записано ли новое значение, проверить не удалось. Принимаются оба значения; повторите перевыпуск или примените план');
  if (!isMasked(now)) {
    hidden.add(now);
    setHookSecret(d.db, 'komodo', now);
    dropPreviousHookSecrets(d.db, 'komodo');
  }
  if (now !== value) throw failure ?? new SecretError(502, 'rotate_failed', 'Новое значение не записано в Komodo, прежнее действует');
  return null;
}

/** Секрет только для хуков: выпуск grant, проверка health на новом, отзыв прежних. Возвращает оговорку, если что-то прежнее осталось живым. */
async function rotateToken(d: SecretsDeps, client: SecretsClient, t: Topology, x: TokenSpec, hidden: Set<string>): Promise<string | null> {
  const module = x.provider!.moduleId!;
  const role = x.provider!.name;
  const manifest = d.registry.get(module)!;
  const server = x.provider!.server.id;
  const rotation = `r${Date.now().toString(36)}`;
  const load = async () => {
    // fresh: фон мог выпустить токен, которого в Variable ещё нет; прежним считается он
    const s = await loadRoleSecrets(client, d.registry, module, role, undefined, { db: d.db, secretsDir: d.config.secretsDir });
    Object.values(s).forEach((v) => hidden.add(v));
    return s;
  };
  const hook = async (name: 'grant' | 'health', secrets: Record<string, string>, action?: 'issue' | 'discard' | 'revoke', extra: object = {}): Promise<HookOutput> => {
    const out = await runHook(
      join(d.registry.dirOf(module), manifest.hooks![name]!),
      {
        hook: name, module, role, server, context: buildContext(t, d.registry, server, role), secrets,
        ...(action ? { grant: { capability: x.capability, scopes: [], consumer: { module: x.module, role: x.role, server }, secret: x.secret, rotate: { action, id: rotation }, ...extra } } : {}),
      },
      hookRunOptions(manifest, d.hook),
    );
    if (out.secret) hidden.add(out.secret);
    return out;
  };
  const apply = async (value: string) => {
    await saveVariable(client, x.id, value);
    await replaceRoleSecret({ db: d.db, registry: d.registry, topology: t, secretsDir: d.config.secretsDir }, x.module, x.secret, value);
  };

  const before = await load();
  const oldId = readTokens(d.db)[x.id]?.current;
  // до выпуска: падение посреди проверки не должно потерять напоминание
  if (before[x.secret] && !oldId) tokenForeignPending(d.db, x.id);
  const issued = await hook('grant', before, 'issue').catch((e: unknown) => {
    if (!(e instanceof HookUnknownError)) throw e;
    throw new SecretError(502, 'outcome_unknown', `Исход неизвестен, прежний токен действует. В панели мог остаться токен с именем на "-${rotation}": удалите его там`);
  });
  if (issued.status === 'fail' || !issued.secret) throw new SecretError(502, 'rotate_failed', issued.message ?? 'Новый токен не выпущен, прежний действует');
  tokenIssued(d.db, x.id, issued.token, issued.also);
  await apply(issued.secret);
  tokenCurrent(d.db, x.id, issued.token);
  // проверка потребителя: health с токеном, прочитанным из Variable
  const checked = await load().then((s) => hook('health', s)).catch((e: unknown) => ({ status: 'fail' as const, message: msg(e) }));
  const old = before[x.secret];
  if (checked.status !== 'ok') {
    // прежнего не было: возвращать нечего, новый остаётся
    if (!old) throw new SecretError(502, 'rotate_failed', `Проверка на новом токене не прошла: ${checked.message ?? ''}`);
    await apply(old); // новый убирается только после того, как прежний вернулся в Variable
    tokenCurrent(d.db, x.id, oldId);
    if (issued.token) {
      // не удалился: остаётся в списке неотозванных
      const dropped = await hook('grant', before, 'discard', { revoke: [issued.token.id] }).catch(() => null);
      if (dropped?.status === 'ok') tokenRevoked(d.db, x.id, dropped.revoked);
    }
    throw new SecretError(502, 'rotate_failed', `Проверка на новом токене не прошла, прежний возвращён: ${checked.message ?? ''}`);
  }
  // новый действует: с этого места напоминание о чужом прежнем токене не зависит от исхода отзыва
  const foreign = tokenReplaced(d.db, x.id);
  const revoked = await load().then((s) => hook('grant', s, 'revoke', tokenCleanup(d.db, x.id, 'rest'))).catch((e: unknown) => ({ status: 'fail' as const, message: msg(e) }) as HookOutput);
  if (revoked.status !== 'ok') return `Новый токен действует, прежний не отозван: ${revoked.message ?? ''}. Повторите перевыпуск`;
  tokenRevoked(d.db, x.id, revoked.revoked);
  return foreign ? FOREIGN_TOKEN : null;
}
