// Исполнитель хуков модулей: исполняемый файл, JSON на stdin и stdout, код выхода 0 / 10 / иное.
import { spawn } from 'node:child_process';
import type { Inventory } from '../adoption/inventory.ts';
import type { FoundRole } from '../adoption/match.ts';
import type { DetectSpec } from '../modules/registry.ts';
import type { RenderContext } from '../render/context.ts';
import type { LockImage } from '../updates/pins.ts';

/** Источник правила файрвола: any, admin, managed (все серверы), role:<роль>, server:<id>. */
export type FirewallFrom = 'any' | 'admin' | 'managed' | 'link-exit' | `role:${string}` | `server:${string}`;
export type PortOrRange = number | [number, number];
export interface HookFirewallRule {
  port: PortOrRange;
  proto: 'tcp' | 'udp';
  from: FirewallFrom;
}
/** Правило из `ufw show added`: raw это строка как есть (для показа). */
export interface ObservedRule {
  port: PortOrRange;
  proto: 'tcp' | 'udp' | 'any';
  from: string | null;
  comment: string | null;
  v6: boolean | null;
  raw: string;
  /** Токены `ufw delete …` без префикса `ufw` (значение comment без кавычек); null: форма не разобрана, удалить нельзя. */
  delete_argv: string[] | null;
}
/** Состояние файрвола сервера, которое хук discover поставщика firewall разбирает из вывода скрипта чтения. */
export interface FirewallState {
  installed: boolean;
  enabled: boolean;
  ipv6: boolean | null;
  defaults: { incoming: string; outgoing: string; routed: string } | null;
  /** Порты sshd (директив Port может быть несколько); пусто: не прочитаны. */
  sshd_ports: number[];
  rollback_armed: boolean;
  /** Правила из `ufw show added` в порядке вывода. */
  rules: ObservedRule[];
  docker: {
    backend: string | null; ip_forward: boolean | null; published: { container: string; port: number; proto: 'tcp' | 'udp'; host_ip: string }[];
    /** Правила `-A` живой цепочки DOCKER-USER; null: нет цепочки или программы. */
    user_chain?: { v4: string[] | null; v6: string[] | null };
    /** after.rules и after6.rules. */
    after?: { v4: DockerAfter; v6: DockerAfter };
  } | null;
}
/** block: строки блока Orbit без маркеров (null: блока нет); foreign: есть строки DOCKER-USER вне блока. */
export interface DockerAfter { block: string[] | null; foreign: boolean }

export interface HookInput {
  hook: string;
  module: string;
  role: string;
  server: string;
  /** RenderContext роли без секретов (секреты в нём только как `[[ИМЯ]]`). */
  context: RenderContext | null;
  /** Только объявленные ролью в stack.secrets: ИМЯ -> значение. */
  secrets: Record<string, string>;
  /** Только хук discover поставщика firewall: сырой вывод скрипта чтения состояния. */
  observed?: string;
  /** Только хук discover остальных модулей: прочитанное на сервере, detect модуля и его images.lock. */
  discover?: { inventory: Inventory; detect: DetectSpec; images: LockImage[] };
  /** Только хук options роли с link_options: найти каскады (options.links) вместо значений полей. */
  query?: 'links';
  /** Только хук grant: возможность, права и потребитель. */
  grant?: GrantInput;
}

/** Каскад, найденный хуком options. to: null и exact: false, если адрес выхода не совпал с сервером Orbit (домен). */
export interface FoundLink {
  from: string;
  to: string | null;
  address: string;
  outbound: 'vless' | 'hysteria2';
  bridge_port: number;
  service_user?: string;
  exact: boolean;
}

/** Токен поставщика: uuid и имя (значения здесь не бывает). */
export interface TokenRef { id: string; name: string }

export interface GrantInput {
  capability: string;
  scopes: string[];
  consumer: { module: string; role: string; server: string };
  /** Имя секрета потребителя из манифеста. */
  secret?: string;
  /** Поля ниже получают только модули с grant_rotation. uuid прежних выпусков этого контроллера: только их можно удалять. */
  revoke?: string[];
  /** uuid действующего токена: если его в панели нет, а прежние есть, отзывать нельзя. */
  keep?: string;
  /** Перевыпуск кнопкой: issue выпустить и проверить новый, прежние не трогать; discard убрать новый; revoke убрать прежние. */
  rotate?: { action: 'issue' | 'discard' | 'revoke'; id: string };
}

export interface HookOutput {
  status: 'ok' | 'degraded' | 'fail';
  message?: string;
  secrets?: Record<string, string>;
  /** Только хук grant: выданное значение секрета потребителя. */
  secret?: string;
  /** Только grant с grant_rotation: выпущенный токен; also: прежние попытки того же выпуска (их отзовут вместе с прежними). */
  token?: TokenRef;
  also?: TokenRef[];
  /** install и wire: токены, выпущенные в secrets (ключ тот же). */
  tokens?: Record<string, TokenRef>;
  /** uuid, которых больше нет (удалены сейчас или отсутствовали). */
  revoked?: string[];
  options?: Record<string, unknown>;
  /** Только хук firewall роли: правила, которые нельзя описать статически; drift: замечания о расхождениях. */
  firewall?: { rules: HookFirewallRule[]; drift?: string[] };
  /** Только хук discover поставщика firewall. */
  firewall_state?: FirewallState;
  /** Только хук discover модуля с detect: найденные роли. */
  discovered?: FoundRole[];
  /** Только хук checks: цели пробы и сигналы проверок Orbit. */
  checks?: HookChecks;
}

export interface HookChecks {
  probe_targets?: { link: string; subscription_url: string; entry_address: string; expected_exit_ip: string; depends?: string[] }[];
  /** Связи, которые проба не проверяет: в ответе пробы skipped с этой причиной. */
  probe_skipped?: { link: string; reason: string }[];
  /** unchecked: проверить нечем, состояние «неизвестно» (инцидент не открывается, ok не учитывается). */
  signals?: { id: string; object: string; depends?: string[]; title: string; location?: string; ok: boolean; unchecked?: boolean; message: string }[];
}
const isTokenRef = (x: unknown) => !!x && typeof x === 'object' && str((x as TokenRef).id) && str((x as TokenRef).name);
/** Секрет уходит в Variable Komodo и .env стека: перевод строки добавил бы чужую переменную, а [[ИМЯ]] подставило бы чужой секрет. */
const validSecret = (x: unknown) => typeof x === 'string' && /^[\x20-\x7e]*$/.test(x) && !x.includes('[[');
/** Поля выхода grant, install и wire: проверяются до того, как ядро начнёт их записывать. */
const validTokens = (o: HookOutput): boolean =>
  (o.secret === undefined || validSecret(o.secret)) &&
  (o.secrets === undefined || (!!o.secrets && typeof o.secrets === 'object' && Object.values(o.secrets).every(validSecret))) &&
  (o.token === undefined || isTokenRef(o.token)) &&
  (o.also === undefined || (Array.isArray(o.also) && o.also.every(isTokenRef))) &&
  (o.tokens === undefined || (!!o.tokens && typeof o.tokens === 'object' && Object.values(o.tokens).every(isTokenRef))) &&
  (o.revoked === undefined || (Array.isArray(o.revoked) && o.revoked.every(str)));
const SIGNAL_ID = /^[a-z0-9.-]+$/;
const str = (x: unknown) => typeof x === 'string';
const validChecks = (c: HookChecks): boolean =>
  !!c && typeof c === 'object' &&
  (c.probe_targets === undefined || (Array.isArray(c.probe_targets) && c.probe_targets.every((t) => t && [t.link, t.subscription_url, t.entry_address, t.expected_exit_ip].every(str) && (t.depends === undefined || (Array.isArray(t.depends) && t.depends.every(str)))))) &&
  (c.probe_skipped === undefined || (Array.isArray(c.probe_skipped) && c.probe_skipped.every((t) => t && str(t.link) && str(t.reason)))) &&
  (c.signals === undefined || (Array.isArray(c.signals) && c.signals.every((s) =>
    s && str(s.id) && SIGNAL_ID.test(s.id) && str(s.object) && str(s.title) && str(s.message) && typeof s.ok === 'boolean' && (s.unchecked === undefined || typeof s.unchecked === 'boolean') &&
    (s.location === undefined || str(s.location)) && (s.depends === undefined || (Array.isArray(s.depends) && s.depends.every(str))))));

/** Хук отказал определённо (ненулевой код, не JSON, status fail, вывод больше лимита); таймаут и код 10 сюда не относятся: исход известен, это ошибка. */
export class HookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HookError';
  }
}

/** Код выхода 10: хук не знает, что получилось; нужна сверка (процедура unknown). */
export class HookUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HookUnknownError';
  }
}

export interface RunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
}

const strings = (x: unknown) => Array.isArray(x) && x.every(str);
const nullable = (x: unknown) => x === null || str(x);
const validFound = (r: FoundRole): boolean =>
  !!r && nullable(r.project) && str(r.role) && str(r.image) && nullable(r.version) && nullable(r.version_from) && typeof r.floating === 'boolean' && typeof r.built === 'boolean' &&
  strings(r.containers) && r.containers.length > 0 && strings(r.differences) && strings(r.partial) && !!r.data && strings(r.data.volumes) && strings(r.data.binds) &&
  (r.data.database === null || (!!r.data.database && [r.data.database.container, r.data.database.database, r.data.database.user].every(str)));

const validPort = (p: unknown) => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65535;
/** Находки хука: только известные поля, записи неверной формы отброшены; null: это не список. */
export const readFoundLinks = (x: unknown): FoundLink[] | null =>
  !Array.isArray(x) ? null : (x as (FoundLink | null)[]).flatMap((l) =>
    l && str(l.from) && nullable(l.to) && str(l.address) && (l.outbound === 'vless' || l.outbound === 'hysteria2') && validPort(l.bridge_port) && typeof l.exact === 'boolean'
      ? [{ from: l.from, to: l.to, address: l.address, outbound: l.outbound, bridge_port: l.bridge_port, ...(str(l.service_user) ? { service_user: l.service_user } : {}), exact: l.exact }]
      : []);
const validFwRule = (r: HookFirewallRule): boolean =>
  !!r && (validPort(r.port) || (Array.isArray(r.port) && r.port.length === 2 && validPort(r.port[0]) && validPort(r.port[1]) && r.port[0] <= r.port[1])) &&
  (r.proto === 'tcp' || r.proto === 'udp') && typeof r.from === 'string' && /^(any|admin|managed|link-exit|role:.+|server:.+)$/.test(r.from);

const STATUSES = ['ok', 'degraded', 'fail'];

/** Окружение хука минимальное: без секретов Orbit (SESSION, токены Komodo и т. п.). */
function hookEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'NODE_EXTRA_CA_CERTS', 'SYSTEMROOT']) if (process.env[k]) env[k] = process.env[k];
  return env;
}

/** Параметры запуска с таймаутом из манифеста; явный timeoutMs в base (тесты) главнее. */
export const hookRunOptions = (m: { hooks_timeout_s?: number }, base: RunOptions = {}): RunOptions => ({
  ...(m.hooks_timeout_s ? { timeoutMs: m.hooks_timeout_s * 1000 } : {}),
  ...base,
});

export function runHook(file: string, input: HookInput, { timeoutMs = 60_000, maxOutputBytes = 1_000_000 }: RunOptions = {}): Promise<HookOutput> {
  const [cmd, args] = file.endsWith('.ts') ? [process.execPath, [file]] : [file, []];
  const label = `хук ${input.hook} (${input.module})`;
  // значения секретов не должны попасть в текст ошибки через stderr
  const mask = (t: string, extra: string[] = []) => [...Object.values(input.secrets), ...extra].reduce((acc, v) => (v ? acc.split(v).join('***') : acc), t);

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: hookEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    // буфер целиком: буква UTF-8 на границе блока, декодированная по частям, превратилась бы в «�»
    const out: Buffer[] = [];
    let err = '';
    let size = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(() => reject(new HookUnknownError(`${label}: таймаут ${timeoutMs} мс, исход неизвестен`)));
    }, timeoutMs);

    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > maxOutputBytes) {
        child.kill('SIGKILL');
        done(() => reject(new HookError(`${label}: вывод больше ${maxOutputBytes} байт`)));
        return;
      }
      out.push(d);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      if (err.length < 4000) err += d;
    });
    child.on('error', (e) => done(() => reject(new HookError(`${label}: не запущен: ${e.message}`))));
    child.on('close', (code) =>
      done(() => {
        const tail = mask(err).trim().slice(-500);
        // убит сигналом (code === null): что успел сделать хук, неизвестно
        if (code === null) return reject(new HookUnknownError(`${label}: процесс убит сигналом, исход неизвестен`));
        if (code === 10) return reject(new HookUnknownError(`${label}: исход неизвестен, нужна сверка${tail ? `: ${tail}` : ''}`));
        if (code !== 0) return reject(new HookError(`${label}: код выхода ${code}${tail ? `: ${tail}` : ''}`));
        let parsed: HookOutput;
        try {
          parsed = JSON.parse(Buffer.concat(out).toString('utf8')) as HookOutput;
        } catch {
          return reject(new HookError(`${label}: вывод не JSON`));
        }
        if (!parsed || typeof parsed !== 'object' || !STATUSES.includes(parsed.status)) {
          return reject(new HookError(`${label}: в выводе нет допустимого status`));
        }
        const fw = parsed.firewall;
        if (fw !== undefined && (!fw || !Array.isArray(fw.rules) || !fw.rules.every(validFwRule) || (fw.drift !== undefined && !(Array.isArray(fw.drift) && fw.drift.every((d) => typeof d === 'string'))))) {
          return reject(new HookError(`${label}: поле firewall неверной формы`));
        }
        if (!validTokens(parsed)) return reject(new HookError(`${label}: поля токенов неверной формы`));
        if (parsed.checks !== undefined && !validChecks(parsed.checks)) return reject(new HookError(`${label}: поле checks неверной формы`));
        if (parsed.firewall_state !== undefined && !(parsed.firewall_state && typeof parsed.firewall_state === 'object' && Array.isArray(parsed.firewall_state.rules) && parsed.firewall_state.rules.every((r) => r && (r.delete_argv === null || (Array.isArray(r.delete_argv) && r.delete_argv.every((x) => typeof x === 'string')))))) {
          return reject(new HookError(`${label}: поле firewall_state неверной формы`));
        }
        if (parsed.discovered !== undefined && !(Array.isArray(parsed.discovered) && parsed.discovered.every(validFound))) return reject(new HookError(`${label}: поле discovered неверной формы`));
        // выданные хуком секреты не должны попасть в message (и далее в журнал и SSE)
        if (typeof parsed.message === 'string') parsed.message = mask(parsed.message, [...Object.values(parsed.secrets ?? {}), ...(typeof parsed.secret === 'string' ? [parsed.secret] : [])]);
        resolve(parsed);
      }),
    );
    // stdin не логируется; EPIPE, если хук закрыл вход, не роняет процесс
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}
