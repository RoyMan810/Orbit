// Клиент API Komodo 2.4 (работает и с 2.3) на встроенном fetch (npm-пакет komodo_client не используем, он под GPL).
// Справочник запросов: https://docs.rs/komodo_client/latest/komodo_client/api/index.html
import { msg } from '../util.ts';

/** Ключ служебного пользователя или JWT вошедшего пользователя. */
export type KomodoAuth =
  | { type: 'apiKey'; apiKey: string; apiSecret: string }
  | { type: 'jwt'; jwt: string };

export interface KomodoOptions {
  /** https://KOMODO_HOST, без завершающего слэша. */
  baseUrl: string;
  auth: KomodoAuth;
}

export type KomodoGroup = 'read' | 'write' | 'execute';

/** Ошибка HTTP от Komodo. Komodo на неверный JWT отвечает 500, а не 401. */
export class KomodoError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(path: string, status: number, body: string) {
    super(`Komodo ${path}: HTTP ${status}: ${body}`);
    this.name = 'KomodoError';
    this.status = status;
    this.body = body;
  }
}

/** Komodo 2.4 выпускает ключи и служебных пользователей только в первые 15 минут после входа (reauthentication_window_seconds). */
export const needsRelogin = (e: unknown): boolean => e instanceof KomodoError && e.status === 403 && e.body.includes('Reauthentication required');
/** Отсутствующая Variable отвечает 500 с этим текстом; прочие ошибки Komodo не значат «нет». */
export const missingVariable = (e: unknown): boolean => e instanceof KomodoError && e.body.includes('no variable found');
export const RELOGIN = 'Komodo разрешает это действие только в первые 15 минут после входа. Выйдите из Orbit, войдите снова и повторите.';

/** Core отказал, не отправив команду: до следующего опроса он считает сервер недоступным (первый текст у Komodo 2.3, второй у 2.4). */
const notReachable = (e: unknown): boolean =>
  (e instanceof UpdateFailedError || e instanceof KomodoError) && /Cannot send command when Server is unreachable|Cannot [a-z ]+: Server '[^']*' is not reachable/.test(e.message);

/** Komodo только по HTTPS (иначе ключи и пароль уйдут открытым текстом); http допустим только на loopback (контроллер, мимо ingress). */
export function assertHttps(baseUrl: string): void {
  const u = new URL(baseUrl);
  if (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) return;
  if (u.protocol !== 'https:') throw new Error('Komodo: baseUrl должен быть https');
}

const DEFAULT_TIMEOUT_MS = 30_000;
const TERMINAL_TIMEOUT_MS = 10 * 60_000;
/** Чтение для экранов: если связь с агентом оборвалась посреди команды, Core не отвечает вовсе, а терминал занят до тайм-аута. */
export const READ_TIMEOUT_MS = 60_000;

/** fetch без редиректов (иначе ключи и тело с секретами уйдут на чужой адрес) и с таймаутом. */
export function komodoFetch(url: string, init: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
  return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
}

export function authHeaders(auth: KomodoAuth): Record<string, string> {
  return auth.type === 'apiKey'
    ? { 'X-Api-Key': auth.apiKey, 'X-Api-Secret': auth.apiSecret }
    : { Authorization: `Bearer ${auth.jwt}` };
}

const EXIT_MARKER = '__KOMODO_EXIT_CODE:';

/** Разбор потока терминала: строки вывода и код выхода из последней строки-маркера. */
export function parseTerminalStream(text: string): { lines: string[]; exitCode: number | null } {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let exitCode: number | null = null;
  const last = lines.at(-1);
  if (last?.startsWith(EXIT_MARKER)) {
    const raw = last.slice(EXIT_MARKER.length).trim();
    // пустой или нечисловой маркер = исход неизвестен (Number("") дал бы 0, то есть ложный успех)
    exitCode = /^-?\d+$/.test(raw) ? Number(raw) : null;
    lines.pop();
  }
  // null = маркера нет: исход неизвестен, не выдаём за успех
  return { lines, exitCode };
}

/** Пороги тревог сервера, проценты. */
export type ServerThresholds = Record<`${'cpu' | 'mem' | 'disk'}_${'warning' | 'critical'}`, number>;

export interface KomodoServerItem {
  id: string;
  name: string;
  // В info есть и другие, они не нужны.
  info: {
    state?: string;
    version?: string;
    /** Komodo 2.4.0: объект ошибки, а не строка. */
    err?: { error: string; trace?: string[] } | null;
    address?: string;
    /** Действующие пороги тревог (свои или умолчания Komodo). */
    alerting_thresholds?: ServerThresholds;
  };
}

/** Нужные поля SystemStats и SystemStatsRecord (Komodo 2.4.0). */
export interface KomodoStats {
  cpu_perc: number;
  mem_used_gb: number;
  mem_total_gb: number;
  disks: { mount: string; used_gb: number; total_gb: number }[];
}

export interface OnboardingKey {
  public_key: string;
  name: string;
  enabled?: boolean;
  /** Абсолютное unix-время в мс, 0 = бессрочный. */
  expires?: number;
  /** Серверы, подключённые этим ключом. */
  onboarded?: string[];
}

export interface KomodoUser {
  _id: { $oid: string };
  username: string;
  admin?: boolean;
  enabled?: boolean;
}

/** Update Komodo: результат execute/* и write/WriteStackFileContents. */
export interface KomodoUpdate {
  _id?: { $oid: string };
  id?: string;
  status?: string;
  success?: boolean;
  logs?: { stage?: string; command?: string; stdout?: string; stderr?: string; success?: boolean }[];
}

/** Строки прогресса docker compose pull: при обрыве скачивания их сотни КБ, а причина стоит в самом конце. */
const PULL_PROGRESS = /^\s*[0-9a-f]{12} (Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)\b.*$/gm;
const LOG_MAX = 4000;

/** Update завершился с success:false: отказ определённый, не «исход неизвестен». */
export class UpdateFailedError extends Error {
  /** Core не дождался ответа Periphery («Timed out waiting for message»), а операция на сервере продолжается: исход неизвестен. */
  readonly timedOut: boolean;
  constructor(update: KomodoUpdate) {
    const last = update.logs?.at(-1);
    // Komodo размечает журнал HTML (span со стилями): в текст ошибки Orbit идёт только текст
    const text = (last?.stderr || last?.stdout || '').replace(/<[^>]*>/g, '').replace(/\r/g, '\n').replace(PULL_PROGRESS, '').replace(/\s+/g, ' ').trim();
    super(`Komodo: операция не удалась${last ? `: ${last.stage ?? ''} ${text.length > LOG_MAX ? `…${text.slice(-LOG_MAX)}` : text}`.trimEnd() : ''}`);
    this.name = 'UpdateFailedError';
    this.timedOut = /Timed out waiting for message/i.test(text);
  }
}

export interface StackConfig {
  server_id: string;
  files_on_host: boolean;
  run_directory: string;
  file_paths: string[];
  project_name: string;
  config_files: { path: string; services: string[]; requires: 'None' | 'Redeploy' | 'Restart' }[];
  environment: string;
  /** Команда на хосте в run_directory перед compose up (shell_mode true, Komodo дописывает перевод строки). */
  pre_deploy?: { path: string; command: string; shell_mode: boolean };
  /** То же после compose up (этап «Post Deploy», рабочий каталог run_directory). */
  post_deploy?: { path: string; command: string; shell_mode: boolean };
  /** Только у принятых стеков: pull перед compose up (в Komodo по умолчанию true), сборка и автообновление. */
  auto_pull?: boolean;
  run_build?: boolean;
  auto_update?: boolean;
}

/** Нужные Orbit поля GetStack: config и info.remote_contents. */
export interface KomodoStack {
  name?: string;
  /** Из ListStacks (info.state === 'running' и project_missing false): проект compose запущен, даже если Komodo его не деплоил. */
  running?: boolean;
  /** info.state из ListStacks (running, down, unhealthy, ...). */
  state?: string;
  config: Partial<StackConfig>;
  info?: {
    remote_contents?: { path: string; contents: string }[] | null;
    /** Файлы на момент последнего деплоя; null у стека, который не деплоили. */
    deployed_contents?: { path: string; contents: string }[] | null;
    remote_errors?: unknown[] | null;
  };
}

/**
 * nginx контроллера после reload через 60 с (worker_shutdown_timeout) рвёт соединения агентов. Агент возвращается сразу,
 * но Core до следующего опроса считает сервер недоступным и отказывает, не отправив команду: повторить безопасно. Всего ждём 30 интервалов.
 */
export async function whenConnected<T>(run: () => Promise<T>, intervalMs = 1000, onRetry?: () => void): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await run();
    } catch (e) {
      if (n === 6 || !notReachable(e)) throw e;
      onRetry?.();
      await new Promise((r) => setTimeout(r, 5 * intervalMs));
    }
  }
}

/** Исход неизвестен: сетевой сбой, таймаут или 502/503/504 от nginx на write-запрос (Komodo сам отвечает 500). */
export function isUnknownOutcome(e: unknown): boolean {
  if (e instanceof KomodoError) return [502, 503, 504].includes(e.status);
  return !(e instanceof UpdateFailedError) || e.timedOut;
}

/** Хвост очереди терминала «сервер/имя»: общий для всех клиентов процесса. */
const terminalQueue = new Map<string, Promise<void>>();

/**
 * Komodo пишет команду в терминал, не дожидаясь готовности bash. Пока он запускается, ядро обрезает строку до 4095 символов:
 * конец команды теряется, и запрос висит до таймаута. Поэтому длинная команда идёт короткими строками base64.
 */
export function shortLines(command: string): string {
  if (Buffer.byteLength(command) <= 3000) return command;
  return `eval "$(echo '${Buffer.from(command, 'utf8').toString('base64').replace(/.{1000}(?=.)/g, '$&\n')}' | base64 -d)"`;
}

export class KomodoClient {
  private readonly opts: KomodoOptions;
  constructor(opts: KomodoOptions) {
    assertHttps(opts.baseUrl);
    this.opts = opts;
  }

  private async post(path: string, body: unknown, timeoutMs?: number): Promise<Response> {
    const res = await komodoFetch(
      `${this.opts.baseUrl}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders(this.opts.auth) },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    if (!res.ok) throw new KomodoError(path, res.status, await res.text());
    return res;
  }

  async call<T = unknown>(group: KomodoGroup, type: string, params: object = {}): Promise<T> {
    const res = await this.post(`/${group}`, { type, params });
    return (await res.json()) as T;
  }

  getVersion() {
    return this.call<{ version: string }>('read', 'GetVersion');
  }

  listServers() {
    return this.call<KomodoServerItem[]>('read', 'ListServers');
  }

  /** Без замера (сервер не подключён) отвечает 500. */
  getSystemStats(server: string) {
    return this.call<KomodoStats & { refresh_ts: number }>('read', 'GetSystemStats', { server });
  }

  /** Первая страница: до 200 точек, новые первыми. */
  getHistoricalServerStats(server: string, granularity: '30-sec' | '10-min' | '2-hr') {
    return this.call<{ stats: (KomodoStats & { ts: number })[] }>('read', 'GetHistoricalServerStats', { server, granularity, page: 0 });
  }

  /** Меняет только названные поля; нужно право Write на сервер. */
  updateServer(id: string, config: Partial<ServerThresholds>) {
    return this.call('write', 'UpdateServer', { id, config });
  }

  deleteServer(id: string) {
    return this.call('write', 'DeleteServer', { id });
  }

  /** expires: абсолютное unix-время в мс, 0 = без срока. */
  createOnboardingKey(p: { name: string; expires?: number }) {
    return this.call<{ private_key: string; created: OnboardingKey }>('write', 'CreateOnboardingKey', p);
  }

  listOnboardingKeys() {
    return this.call<OnboardingKey[]>('read', 'ListOnboardingKeys');
  }

  deleteOnboardingKey(publicKey: string) {
    return this.call('write', 'DeleteOnboardingKey', { public_key: publicKey });
  }

  // TODO(не подтверждено): полный набор полей CreateServiceUser (используются username, description).
  createServiceUser(p: { username: string; description?: string }) {
    return this.call<KomodoUser>('write', 'CreateServiceUser', p);
  }

  // TODO(не подтверждено): поля ответа и параметр expires у CreateApiKeyForServiceUser.
  createApiKeyForServiceUser(p: { user_id: string; name: string; expires?: number }) {
    return this.call<{ key: string; secret: string }>('write', 'CreateApiKeyForServiceUser', p);
  }

  // сверено с исходниками Komodo (client/core/rs/src/api/write/api_key.rs)
  deleteApiKeyForServiceUser(key: string) {
    return this.call('write', 'DeleteApiKeyForServiceUser', { key });
  }

  createVariable(p: { name: string; value: string; is_secret?: boolean }) {
    return this.call('write', 'CreateVariable', p);
  }

  /** Администратор видит значение секретной Variable, служебный пользователь видит решётки (isMasked). */
  getVariable(name: string) {
    return this.call<{ name: string; value: string; is_secret?: boolean }>('read', 'GetVariable', { name });
  }

  // ListVariables: [{name, value, is_secret}], значения секретных администратор видит открытым текстом: читает их только сверка файлов ролей.
  listVariables() {
    return this.call<{ name: string; value?: string; is_secret?: boolean }[]>('read', 'ListVariables');
  }

  /** TOML только для истории экспорта; порядок ресурсов повторяет targets. Variables не выгружаются. */
  exportResourcesToToml(targets: { type: 'Server' | 'Stack'; id: string }[]) {
    return this.call<{ toml: string }>('read', 'ExportResourcesToToml', { targets, user_groups: [], include_variables: false });
  }

  // Стеки.
  // ListStacks без параметров: [{id, name, info:{server_id, state, project_missing, ...}}].
  // TODO: значение info.state === 'running' у работающего проекта не подтверждено.
  listStacks() {
    return this.call<{ id: string; name: string; info?: { state?: string; project_missing?: boolean; server_id?: string; server_name?: string } }[]>('read', 'ListStacks');
  }

  /** Постранично по 100 без limit; `query: {resolved: false}` фильтрует (форма ответа `{alerts, next_page}`). */
  listAlerts(query: object = {}, page = 0) {
    return this.call<{ alerts: unknown[]; next_page?: number | null }>('read', 'ListAlerts', { query, page });
  }

  getStack(stack: string) {
    return this.call<KomodoStack>('read', 'GetStack', { stack });
  }

  createStack(name: string, config: StackConfig) {
    return this.call('write', 'CreateStack', { name, config });
  }

  /** Через nginx может ответить 504, хотя применился: 502/503/504 = исход неизвестен. */
  updateStack(id: string, config: Partial<StackConfig>) {
    return this.call('write', 'UpdateStack', { id, config });
  }

  /** Работающий стек Komodo перед удалением останавливает (compose down); принятый сначала отвязывают от сервера (adoption/stacks.ts). */
  deleteStack(id: string) {
    return this.call('write', 'DeleteStack', { id });
  }

  writeStackFileContents(p: { stack: string; file_path: string; contents: string }) {
    return this.call<KomodoUpdate>('write', 'WriteStackFileContents', p);
  }

  deployStack(stack: string) {
    return this.call<KomodoUpdate>('execute', 'DeployStack', { stack });
  }

  // DeployStackIfChanged не используется: _id нет в ответе и при запущенном деплое, его итог узнать нельзя (исходники 2.3.4)
  restartStack(stack: string, services: string[]) {
    return this.call<KomodoUpdate>('execute', 'RestartStack', { stack, services });
  }

  destroyStack(stack: string) {
    return this.call<KomodoUpdate>('execute', 'DestroyStack', { stack });
  }

  getUpdate(id: string) {
    return this.call<KomodoUpdate>('read', 'GetUpdate', { id });
  }

  /**
   * execute/* отвечает сразу Update со status InProgress: ждём Complete опросом GetUpdate.
   * success:false -> UpdateFailedError (отказ определённый); таймаут и сетевой сбой -> обычная Error (исход неизвестен).
   */
  async waitUpdate(update: KomodoUpdate | undefined, { intervalMs = 1000, timeoutMs = 10 * 60_000 } = {}): Promise<KomodoUpdate | undefined> {
    let u = update;
    const id = u?._id?.$oid ?? u?.id;
    if (u?.status === 'InProgress' && !id) throw new Error('Komodo: операция запущена, но её id в ответе нет, исход неизвестен');
    if (!u || !id) return u;
    const deadline = Date.now() + timeoutMs;
    while (u.status !== 'Complete') {
      if (Date.now() > deadline) throw new Error(`Komodo: Update ${id} не завершился за ${timeoutMs} мс`);
      await new Promise((r) => setTimeout(r, intervalMs));
      try {
        u = await this.getUpdate(id);
      } catch (e) {
        // операция принята, а ответ не прочитан (5xx, сеть, истёкший JWT): отказом это не считается
        throw new Error(`Komodo: Update ${id} принят, но его состояние не прочитано, исход неизвестен: ${msg(e)}`, { cause: e });
      }
    }
    if (u.success === false) throw new UpdateFailedError(u);
    return u;
  }

  // Права через группу: имена группы и пользователя принимаются вместо id.
  listUserGroups() {
    return this.call<{ _id: { $oid: string }; name: string; users?: string[]; all?: Record<string, unknown> }[]>('read', 'ListUserGroups');
  }

  createUserGroup(name: string) {
    return this.call('write', 'CreateUserGroup', { name });
  }

  addUserToUserGroup(p: { user_group: string; user: string }) {
    return this.call('write', 'AddUserToUserGroup', p);
  }

  /** Права группы на все ресурсы типа, в том числе будущие. `group`: _id группы (по _id действует). */
  updatePermissionOnResourceType(p: { group: string; resource_type: 'Server' | 'Stack'; level: 'Read' | 'Write'; specific?: string[] }) {
    return this.call('write', 'UpdatePermissionOnResourceType', {
      user_target: { type: 'UserGroup', id: p.group },
      resource_type: p.resource_type,
      // Write передаётся строкой; Read с набором specific, как в мастере
      permission: p.level === 'Write' ? 'Write' : { level: p.level, specific: p.specific ?? [] },
    });
  }

  // Запросы мастера.
  listUsers() {
    return this.call<KomodoUser[]>('read', 'ListUsers');
  }

  updateVariableValue(p: { name: string; value: string }) {
    return this.call('write', 'UpdateVariableValue', p);
  }

  // DeleteVariable {name} (исходники Komodo, api/write/variable.rs)
  deleteVariable(name: string) {
    return this.call('write', 'DeleteVariable', { name });
  }

  // Alerters. Формы запросов из исходников Komodo.
  // ListAlerters без параметров отвечает [{id, name, ...}].
  listAlerters() {
    return this.call<{ id: string; name: string }[]>('read', 'ListAlerters');
  }

  // GetAlerter {alerter: имя или id} отвечает {name, config: {enabled, endpoint: {type, params: {url}}, alert_types}}.
  getAlerter(alerter: string) {
    return this.call<{ name: string; config?: AlerterConfig }>('read', 'GetAlerter', { alerter });
  }

  // CreateAlerter {name, config}; PartialAlerterConfig с теми же полями, что AlerterConfig. Создавать может только администратор.
  createAlerter(name: string, config: AlerterConfig) {
    return this.call('write', 'CreateAlerter', { name, config });
  }

  // не проверено: UpdateAlerter {id, config} принимает имя вместо id (как DeleteAlerter).
  updateAlerter(id: string, config: AlerterConfig) {
    return this.call('write', 'UpdateAlerter', { id, config });
  }

  /** Команда на сервере. Нужны Server Read + специальное право Terminal. Запросы к одному терминалу сервера идут по очереди: recreate Always обрывает прежнюю команду (periphery 2.3.4, create_terminal). */
  executeTerminal(server: string, command: string, terminal = 'orbit', timeoutMs = TERMINAL_TIMEOUT_MS) {
    const key = `${server}/${terminal}`;
    const run = (terminalQueue.get(key) ?? Promise.resolve()).then(() => this.terminalRequest(server, command, terminal, timeoutMs));
    const tail = run.then(() => {}, () => {}).then(() => { if (terminalQueue.get(key) === tail) terminalQueue.delete(key); });
    terminalQueue.set(key, tail);
    return run;
  }

  private async terminalRequest(server: string, command: string, terminal: string, timeoutMs: number) {
    const send = () => this.post('/terminal/execute', {
      target: { type: 'Server', params: { server } },
      terminal,
      command: shortLines(command),
      init: { command: 'bash', recreate: 'Always' },
    }, timeoutMs);
    const res = await send().catch(async (e: unknown) => {
      // соединение агента оборвалось до отправки команды (Core сначала создаёт терминал): повтор безопасен
      if (!notReachable(e) && !(e instanceof KomodoError && e.message.includes('Failed to create Server Terminal on Periphery'))) throw e;
      await new Promise((r) => setTimeout(r, 2000));
      return send();
    });
    // TODO(не подтверждено): потоковое чтение по мере прихода; здесь читаем тело целиком
    // shortcut: встроенный fetch (undici) рвёт ответ после 300 с без вывода (bodyTimeout, UND_ERR_BODY_TIMEOUT), timeoutMs больше этого не спасает; долгие молчаливые команды выводят пустую строку раз в минуту (orbit-backup.sh). Если такая команда появится ещё, нужен свой dispatcher с bodyTimeout: 0 или node:https
    return parseTerminalStream(await res.text());
  }
}

/** Проверка сессии: 200 = пользователь; 502–504 (Core перезапускается за nginx) = ошибка, сессия остаётся; прочие ответы (в т.ч. 500 на неверный JWT) = сессия закончена. */
export async function getUser(baseUrl: string, jwt: string): Promise<KomodoUser | null> {
  assertHttps(baseUrl);
  const res = await komodoFetch(`${baseUrl}/user`, { headers: authHeaders({ type: 'jwt', jwt }) });
  if ([502, 503, 504].includes(res.status)) throw new KomodoError('/user', res.status, await res.text());
  if (res.status !== 200) return null;
  return (await res.json()) as KomodoUser;
}

export interface AlerterConfig {
  enabled?: boolean;
  endpoint?: { type: 'Custom'; params: { url: string } };
  alert_types?: string[];
}

/** Часть клиента, нужная плану и применению; подменяется в тестах. Методы alerter необязательны: нужны только мониторингу. */
export type StackApi = Partial<Pick<KomodoClient, 'listAlerters' | 'getAlerter' | 'createAlerter' | 'updateAlerter' | 'listUserGroups' | 'updatePermissionOnResourceType'>> & Pick<
  KomodoClient,
  | 'listStacks' | 'getStack' | 'createStack' | 'updateStack' | 'deleteStack' | 'writeStackFileContents'
  | 'deployStack' | 'restartStack' | 'destroyStack' | 'waitUpdate'
  | 'listVariables' | 'getVariable' | 'createVariable' | 'updateVariableValue' | 'deleteVariable' | 'executeTerminal' | 'listServers' | 'updateServer'
>;
