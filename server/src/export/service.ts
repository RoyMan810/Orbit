// Отправка экспорта в Git (CR-43, ADR 0009): настройки, состояние, фоновый цикл. Очереди нет: сравнивается номер
// последней ревизии с отправленным, поэтому накопившиеся ревизии уходят одним коммитом.
import { existsSync, rmSync } from 'node:fs';
import { publicKeys } from '../backup/key.ts';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { KomodoError, type KomodoClient } from '../komodo/client.ts';
import { enqueue } from '../notifier/queue.ts';
import { commonTopicId, ownTopicId, TOPIC_KEYS } from '../notifier/topics.ts';
import { placedRoles } from '../render/context.ts';
import { serviceClient } from '../backup/run.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import { adoptedStackName, appliedTopology, isAdopted, type Topology } from '../topology/types.ts';
import { effectiveVersions } from '../updates/pins.ts';
import { msg } from '../util.ts';
import { settingsYaml, topologyYaml, type ExportSettings } from './build.ts';
import { checkVisibility, GitError, openRepo, readPublicKey, parseAddress, scanHostKey, scrub, type Files, type HostKey, type Remote, type Visibility } from './git.ts';

export const KEY_FILE = 'git-export.key';
const NOTIFY_AFTER_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const TICK_MS = 10_000;

export interface ExportConfig {
  address: string;
  branch: string;
  private_confirmed: boolean;
  /** Подтверждённый ключ сервера Git и ещё не подтверждённый из последнего запроса. */
  host_key: HostKey | null;
  host_pending: HostKey | null;
}
interface Sent { key: string; sha: string; revision: number; at: string; refused?: boolean }
export interface ExportState {
  sent?: Sent | null;
  /** Отправка, исход которой ещё не подтверждён: сверяется с вершиной ветки. */
  pending?: Sent | null;
  /** Пара «адрес и ветка», поверх чужой конфигурации в которой разрешено писать. */
  allow?: string | null;
  occupied?: string | null;
  /** Идёт импорт: отправка стоит. */
  hold?: boolean;
  /** key: пара «адрес и ветка», на которой случился сбой; о другой паре его текст ничего не говорит. */
  failure?: { key: string; since: string; attempts: number; next_at: string; error: string; unknown: boolean; notified: boolean } | null;
  foreign?: { sha: string; at: string } | null;
  public?: Visibility | null;
  komodo_error?: string | null;
}

export type ExportKomodo = Pick<KomodoClient, 'listServers' | 'listStacks' | 'exportResourcesToToml'>;

export interface ExportDeps {
  db: Db;
  config: Config;
  registry: ModuleRegistry;
  log: { warn(o: object, m: string): void };
  now?: () => Date;
  fetch?: typeof fetch;
  komodo?: () => Promise<ExportKomodo>;
  scan?: typeof scanHostKey;
  /** Только для тестов: локальный bare-репозиторий вместо ssh. */
  remote?: (address: string) => Remote;
}

const json = <T>(db: Db, key: string): T | null => JSON.parse(getSetting(db, key) || 'null') as T | null;

export const emptyConfig = (): ExportConfig => ({ address: '', branch: 'main', private_confirmed: false, host_key: null, host_pending: null });

export function createExport(d: ExportDeps) {
  const { db, config } = d;
  const now = d.now ?? (() => new Date());
  const keyFile = join(config.secretsDir, KEY_FILE);
  const workDir = join(config.dataDir, 'git-export');
  // всё в нём кэш: оборванный init или битые объекты не должны ломать экспорт навсегда
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch (e) {
    d.log.warn({ err: scrub(msg(e)) }, 'экспорт: кэш репозитория не удалён');
  }

  const readConfig = (): ExportConfig => json<ExportConfig>(db, 'export.config') ?? emptyConfig();
  const writeConfig = (c: ExportConfig) => setSetting(db, 'export.config', JSON.stringify(c));
  const state = (): ExportState => json<ExportState>(db, 'export.state') ?? {};
  const patch = (p: Partial<ExportState>) => setSetting(db, 'export.state', JSON.stringify({ ...state(), ...p }));
  const pairOf = (c: ExportConfig) => `${c.address} ${c.branch}`;
  const lastRevision = () => (db.prepare('SELECT max(id) AS n FROM revisions').get() as { n: number | null }).n ?? 0;

  /** Всё, что меняет репозиторий, настройки или состояние, идёт по одному. */
  let queue: Promise<unknown> = Promise.resolve();
  const lock = <T>(fn: () => Promise<T> | T): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => undefined);
    return next;
  };

  function settings(): ExportSettings {
    const windows = db.prepare('SELECT title, starts_at, duration_minutes, repeat, scope FROM maintenance_windows WHERE admin = 1 ORDER BY id').all() as unknown as (Omit<ExportSettings['windows'][number], 'scope'> & { scope: string })[];
    const allow = getSetting(db, 'admin.allow');
    return {
      versions: effectiveVersions(db, d.registry),
      telegram: { chat_id: getSetting(db, 'telegram.chat_id') || null, topic_id: commonTopicId(db), topics: Object.fromEntries(TOPIC_KEYS.map((k) => [k, ownTopicId(db, k)])) },
      notifications: { backup_success: getSetting(db, 'backup.notify_success') === '1' },
      windows: windows.map((w) => ({ ...w, scope: JSON.parse(w.scope) as string[] })),
      admin_allow: allow ? (JSON.parse(allow) as string[]) : config.adminAllow,
      age_public: publicKeys(db)?.main ?? null,
    };
  }

  /** TOML серверов и стеков Orbit, только для истории. Сбой не отменяет остальное: прежние файлы остаются. */
  async function komodoFiles(t: Topology): Promise<Files> {
    try {
      // serviceClient отдаёт настоящий KomodoClient; его тип в бэкапах сужен до терминала
      const client = await (d.komodo ?? (async () => (await serviceClient({ config })) as unknown as ExportKomodo))();
      const servers = new Set(t.servers.map((s) => s.id));
      const stacks = new Set([
        ...placedRoles(t, d.registry).filter((p) => p.moduleId && p.role.stack && !isAdopted(p.server, p.name)).map((p) => `${p.server.id}-${p.name}`),
        ...t.servers.flatMap((s) => (s.adopted ?? []).map((a) => adoptedStackName(s.id, a.project))),
      ]);
      const toml = async (type: 'Server' | 'Stack', items: { id: string; name: string }[], wanted: Set<string>) => {
        const targets = items.filter((x) => wanted.has(x.name)).sort((a, b) => (a.name < b.name ? -1 : 1)).map((x) => ({ type, id: x.id }));
        // пустой список targets не отправляем: файла тогда нет
        return targets.length ? (await client.exportResourcesToToml(targets)).toml : ({ delete: true } as const);
      };
      const files = {
        'komodo/servers.toml': await toml('Server', await client.listServers(), servers),
        'komodo/stacks.toml': await toml('Stack', await client.listStacks(), stacks),
      };
      patch({ komodo_error: null });
      return files;
    } catch (e) {
      // тело ответа Komodo не пересказываем
      patch({ komodo_error: e instanceof KomodoError ? `Komodo ответил HTTP ${e.status}` : scrub(msg(e)) });
      return {};
    }
  }

  async function files(t: Topology): Promise<Files> {
    return { 'topology.yaml': topologyYaml(t, d.registry), 'settings.yaml': settingsYaml(settings()), ...(await komodoFiles(t)) };
  }

  /** Чего не хватает для отправки; null: всё готово. */
  function blocker(c: ExportConfig): 'off' | 'no_key' | 'no_host_key' | 'not_confirmed' | null {
    if (!c.address) return 'off';
    if (!existsSync(keyFile)) return 'no_key';
    if (!c.host_key) return 'no_host_key';
    return c.private_confirmed ? null : 'not_confirmed';
  }

  async function repo(c: ExportConfig) {
    const knownHosts = join(workDir, 'known_hosts');
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    await writeFile(knownHosts, `${c.host_key!.line}\n`, { mode: 0o600 });
    await chmod(keyFile, 0o600); // ssh отвергает ключ с широкими правами
    return openRepo(workDir, d.remote?.(c.address) ?? { url: c.address, protocol: 'ssh' }, { key: keyFile, knownHosts });
  }

  const visibility = async (c: ExportConfig) => {
    const v = await checkVisibility(parseAddress(c.address)!, d.fetch);
    patch({ public: v });
    return v;
  };

  /** Повторить сразу после действия администратора. Сам сбой (начало, отправленное сообщение) не забывается. */
  function retryNow(): void {
    const f = state().failure;
    if (f) patch({ failure: { ...f, next_at: now().toISOString() } });
  }

  function notifyIfLong(): void {
    const f = state().failure;
    if (!f || f.notified || now().getTime() - Date.parse(f.since) < NOTIFY_AFTER_MS) return;
    enqueue(db, 'export.failed', { error: f.error, unknown: f.unknown, since: f.since });
    patch({ failure: { ...f, notified: true } });
  }

  /** Пока отправка без определённого отказа не сверена с веткой, исход остаётся неизвестным, что бы ни сломалось дальше. */
  function failed(e: unknown): void {
    const f = state().failure;
    const attempts = (f?.attempts ?? 0) + 1;
    const error = scrub(msg(e));
    const { pending } = state();
    patch({ failure: { key: pairOf(readConfig()), since: f?.since ?? now().toISOString(), attempts, next_at: new Date(now().getTime() + Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** (attempts - 1))).toISOString(), error, unknown: (e instanceof GitError && e.unknown) || (!!pending && !pending.refused), notified: f?.notified ?? false } });
    d.log.warn({ err: error }, 'экспорт в Git не отправлен');
    notifyIfLong();
  }

  function succeeded(sent: Sent): void {
    if (state().failure?.notified) enqueue(db, 'export.ok', { revision: sent.revision });
    patch({ failure: null, sent, pending: null, occupied: null });
  }

  /** Сверка неподтверждённой отправки: дошла, если её коммит в истории ветки. Возвращает последнюю отправленную. */
  async function verifyPending(git: Awaited<ReturnType<typeof repo>>, key: string, tip: string | null): Promise<Sent | null | undefined> {
    const { pending, sent, failure } = state();
    if (pending?.key !== key) return sent;
    const delivered = !!tip && (await git.isAncestor(pending.sha, tip));
    patch({ sent: delivered ? pending : sent, pending: null, failure: failure && { ...failure, unknown: false } });
    return delivered ? pending : sent;
  }

  /** Одна попытка отправки; вызывать под lock. */
  async function send(): Promise<void> {
    const c = readConfig();
    if (blocker(c) || state().hold) return;
    // без применённой топологии отправлять нечего: пустая затёрла бы нужную
    if (!appliedTopology(db)) return;
    const key = pairOf(c);
    try {
      if ((await visibility(c)) === 'public') throw new GitError('репозиторий читается всем без входа: отправка запрещена, сделайте его приватным');
      const git = await repo(c);
      const tip = await git.tip(c.branch);
      const at = now().toISOString();
      const sent = await verifyPending(git, key, tip);
      const { allow } = state();
      if (tip && sent?.key !== key && allow !== key && (await git.has(tip, 'topology.yaml'))) {
        patch({ occupied: key });
        return;
      }
      patch({ occupied: null, foreign: sent?.key === key && sent.sha !== tip ? { sha: tip ?? '', at } : null });
      // топология, настройки и номер читаются без await между ними: иначе применение посреди отправки разведёт их
      const applied = appliedTopology(db)!;
      const revision = lastRevision();
      const commit = await git.commit(tip, await files(applied), `orbit: revision ${revision}`);
      // содержимое то же: коммита нет, ревизия считается отправленной
      if (!commit) return succeeded({ key, sha: tip!, revision, at });
      const next = { key, sha: commit, revision, at };
      patch({ pending: next });
      await git.push(commit, c.branch).catch((e: unknown) => {
        // коммита в ветке нет: отказ; но сервер мог ещё не дописать, поэтому pending сверит следующий проход
        if (e instanceof GitError && !e.unknown) patch({ pending: { ...next, refused: true } });
        throw e;
      });
      succeeded(next);
    } catch (e) {
      failed(e);
    }
  }

  /** Проход фонового цикла. */
  function tick(): Promise<void> {
    return lock(async () => {
      const c = readConfig();
      if (blocker(c)) return;
      const s = state();
      if (s.hold || s.occupied === pairOf(c)) return;
      if (s.failure) {
        // перед самой попыткой не сообщаем: она может пройти (после импорта или «Заменить»)
        if (s.failure.next_at > now().toISOString()) return notifyIfLong();
      } else if (s.sent?.key === pairOf(c) && s.sent.revision >= lastRevision()) return;
      await send();
    });
  }

  /** Файлы настроенной ветки для импорта (CR-44); вызывать под lock. */
  async function readBranch(names: string[], maxBytes: number): Promise<(string | null)[]> {
    const c = readConfig();
    const missing = blocker(c);
    // приватность нужна только для отправки, читать можно и без подтверждения
    if (missing && missing !== 'not_confirmed') throw new GitError('репозиторий экспорта не настроен: адрес, ключ и ключ сервера задаются в «Настройках»');
    const git = await repo(c);
    const tip = await git.tip(c.branch);
    if (!tip) throw new GitError(`в репозитории нет ветки ${c.branch}`);
    const out: (string | null)[] = [];
    for (const name of names) out.push(await git.read(tip, name, maxBytes));
    return out;
  }

  /** «Проверить»: доступ на чтение, видимость и занятость. Право записи видно только при отправке. */
  function check(): Promise<{ ok: boolean; error: string | null }> {
    return lock(async () => {
      const c = readConfig();
      const missing = blocker(c);
      if (missing && missing !== 'not_confirmed') return { ok: false, error: missing };
      if ((await visibility(c)) === 'public') return { ok: false, error: 'public' };
      try {
        const git = await repo(c);
        const tip = await git.tip(c.branch);
        const sent = await verifyPending(git, pairOf(c), tip);
        const s = state();
        const foreignConfig = !!tip && sent?.key !== pairOf(c) && s.allow !== pairOf(c) && (await git.has(tip, 'topology.yaml'));
        patch({ occupied: foreignConfig ? pairOf(c) : null });
        return { ok: true, error: null };
      } catch (e) {
        return { ok: false, error: scrub(msg(e)) };
      }
    });
  }

  /** Состояние для «Настроек» и «Обзора»; закрытого ключа здесь нет. */
  async function view() {
    const c = readConfig();
    const s = state();
    const occupied = !!c.address && s.occupied === pairOf(c);
    const sent = s.sent?.key === pairOf(c) ? s.sent : null;
    const revision = lastRevision();
    const missing = blocker(c);
    // пока ждём решения или импорта и после смены адреса прежняя ошибка отправки не показывается
    const failure = s.hold || occupied || s.failure?.key !== pairOf(c) ? null : s.failure;
    const status = missing ?? (s.hold ? 'hold' : occupied ? 'occupied' : s.public === 'public' ? 'public'
      : failure ? (failure.unknown ? 'unknown' : 'error') : !appliedTopology(db) ? 'waiting_apply' : sent && sent.revision >= revision ? 'ok' : 'pending');
    const warn = (cond: unknown, code: string, message: string) => (cond ? [{ code, message }] : []);
    return {
      status,
      address: c.address,
      branch: c.branch,
      private_confirmed: c.private_confirmed,
      public_key: existsSync(keyFile) ? await readPublicKey(keyFile) : null,
      host_key: c.host_key && { type: c.host_key.type, fingerprint: c.host_key.fingerprint },
      host_key_pending: c.host_pending && { type: c.host_pending.type, fingerprint: c.host_pending.fingerprint },
      visibility: s.public ?? null,
      revision,
      sent: sent && { revision: sent.revision, commit: sent.sha, at: sent.at },
      error: failure?.error ?? null,
      failing_since: failure?.since ?? null,
      next_retry_at: failure?.next_at ?? null,
      hold: !!s.hold,
      warnings: c.address ? [
        ...warn(failure, 'failed', `Экспорт в Git не отправляется: ${failure?.error}`),
        ...warn(s.public === 'public', 'public', 'Репозиторий читается всем: отправка запрещена'),
        ...warn(s.public === 'unknown', 'public_unknown', 'Не проверено, закрыт ли репозиторий от посторонних'),
        ...warn(occupied, 'occupied', 'В репозитории уже есть конфигурация: выберите «Импортировать» или «Заменить»'),
        ...warn(s.hold, 'hold', 'Отправка приостановлена до «Импорт завершён»'),
        ...warn(s.foreign?.sha, 'foreign_commits', 'В ветке есть чужие коммиты: Orbit добавляет свои поверх'),
        ...warn(s.foreign && !s.foreign.sha, 'branch_deleted', 'Ветку удалили на сервере: Orbit создаёт её заново'),
        ...warn(s.komodo_error, 'komodo_toml', `TOML Komodo не обновлён: ${s.komodo_error}`),
      ] : [],
    };
  }

  const timer = setInterval(() => void tick().catch((e: unknown) => d.log.warn({ err: scrub(msg(e)) }, 'экспорт: проход не выполнен')), TICK_MS);
  timer.unref();

  return {
    keyFile, readConfig, writeConfig, state, patch, retryNow, pairOf, lock, send, tick, check, view, settings, files, lastRevision, readBranch,
    scan: d.scan ?? scanHostKey,
    stop: () => clearInterval(timer),
  };
}
export type ExportService = ReturnType<typeof createExport>;
