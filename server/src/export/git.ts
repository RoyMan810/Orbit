// Работа с git и ssh для экспорта (ADR 0009, стенд E2). Команды без shell, аргументы массивом.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const NET_TIMEOUT_MS = 60_000;

export interface Address { user: string; host: string; port: number; path: string }

const HOST = String.raw`(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)`;
const USER = String.raw`([A-Za-z0-9_][A-Za-z0-9._-]*)`;
const URL_RE = new RegExp(String.raw`^ssh://(?:${USER}@)?${HOST}(?::(\d{1,5}))?(/[A-Za-z0-9._~/-]+)$`);
const SCP_RE = new RegExp(String.raw`^${USER}@${HOST}:([A-Za-z0-9._~/][A-Za-z0-9._~/-]*)$`);

/** Только ssh://[user@]host[:port]/path и user@host:path; узкий набор знаков: без паролей, пробелов и ведущего «-». */
export function parseAddress(address: string): Address | null {
  if (address.length > 500) return null;
  const u = URL_RE.exec(address);
  const s = u ? null : SCP_RE.exec(address);
  const [user, host, port, path] = u ? [u[1] ?? '', u[2], Number(u[3] ?? 22), u[4]] : s ? [s[1], s[2], 22, s[3]] : ['', '', 0, ''];
  return host && port > 0 && port <= 65535 ? { user, host: host.replace(/^\[|\]$/g, ''), port, path } : null;
}

export const isBranch = (b: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(b) && !/\.\.|\/\/|\/\.|\.lock(\/|$)|[./]$/.test(b);

/** Тексты ошибок наружу: без ключей, учётных данных в адресах и управляющих знаков. */
export const scrub = (s: string): string =>
  s.replace(/-----BEGIN[\s\S]*?(-----END[^\n]*-----|$)/g, '***')
    .replace(/\b([a-z][a-z+.-]*:\/\/)[^\s/'"]+@/gi, '$1***@')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .trim().slice(-1000);

/** Частые отказы ssh и git словами: исходный текст английский и советует команды терминала (стенд, работа 12). */
const REASONS: [RegExp, string][] = [
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/, 'Ключ сервера Git изменился. Если сервер меняли вы, получите ключ заново, сверьте отпечаток и подтвердите; если нет, соединение могли подменить.'],
  [/denied for writing|marked as read only/i, 'У ключа Orbit нет права записи в репозиторий.'],
  [/Permission denied \(/, 'Сервер Git не принял ключ Orbit: добавьте открытый ключ в репозиторий с правом записи.'],
  [/Could not resolve hostname/, 'Имя сервера Git не найдено: проверьте адрес и DNS.'],
  [/Connection refused/, 'Сервер Git не принимает соединения: проверьте адрес и порт и работает ли он.'],
  [/Connection timed out|Operation timed out|No route to host|Network is unreachable/, 'Сервер Git недоступен по сети.'],
  [/Repository not found|Cannot find repository|does not appear to be a git repository/i, 'Репозиторий не найден, или ключу Orbit к нему нет доступа.'],
];
const explain = (s: string): string => REASONS.find(([re]) => re.test(s))?.[1] ?? s;

export class GitError extends Error {
  /** true: push оборвался, дошёл ли он, неизвестно. */
  readonly unknown: boolean;
  constructor(message: string, unknown = false) {
    super(scrub(explain(message)));
    this.name = 'GitError';
    this.unknown = unknown;
  }
}

interface Result { code: number | null; stdout: string; stderr: string; timedOut: boolean }

export function run(cmd: string, args: string[], o: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const posix = process.platform !== 'win32';
    const child = spawn(cmd, args, { env: o.env, detached: posix, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      // вся группа: SIGTERM одному git оставляет ssh работать (стенд E2)
      if (posix && child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* уже завершилась */ }
      child.kill('SIGKILL');
    }, o.timeoutMs ?? NET_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (d: string) => { if (stdout.length < 1_000_000) stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-10_000); });
    child.on('error', (e: NodeJS.ErrnoException) => { clearTimeout(timer); reject(new GitError(e.code === 'ENOENT' ? `${cmd} не установлен` : e.message)); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(o.input ?? '');
  });
}

export interface Remote {
  url: string;
  /** file только в тестах: в работе разрешён один ssh. */
  protocol: 'ssh' | 'file';
}

const sh = (s: string) => `'${s.replaceAll('\\', '/').replaceAll("'", `'\\''`)}'`;

export interface SshFiles { key: string; knownHosts: string }

/** Пути, которыми управляет Orbit: содержимое или удаление. Остальные файлы репозитория не трогаются. */
export type Files = Record<string, string | { delete: true }>;

export async function openRepo(dir: string, remote: Remote, ssh: SshFiles) {
  const gitDir = join(dir, 'repo.git');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    // автор нейтральный: имя и почта администратора наружу не уходят
    GIT_AUTHOR_NAME: 'Orbit', GIT_AUTHOR_EMAIL: 'orbit@localhost', GIT_COMMITTER_NAME: 'Orbit', GIT_COMMITTER_EMAIL: 'orbit@localhost',
    // GIT_SSH_COMMAND разбирает shell: в нём только пути самого Orbit, в кавычках
    GIT_SSH_COMMAND: `ssh -F /dev/null -i ${sh(ssh.key)} -o IdentitiesOnly=yes -o ${sh(`UserKnownHostsFile=${ssh.knownHosts}`)} -o GlobalKnownHostsFile=/dev/null -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=10`,
  };
  const raw = (args: string[], o: { env?: NodeJS.ProcessEnv; input?: string } = {}) =>
    run('git', ['-c', 'protocol.allow=never', '-c', `protocol.${remote.protocol}.allow=always`, `--git-dir=${gitDir}`, ...args], { env: { ...env, ...o.env }, input: o.input });
  const git = async (args: string[], o: { env?: NodeJS.ProcessEnv; input?: string } = {}) => {
    const r = await raw(args, o);
    if (r.code !== 0) throw new GitError(r.timedOut ? `git ${args[0]}: истекло время ожидания` : r.stderr || `git ${args[0]}: код ${r.code}`);
    return r.stdout.trim();
  };
  await git(['init', '--bare', '--quiet']);
  const ref = (branch: string) => `refs/heads/${branch}`;

  /** Вершина ветки на сервере без скачивания; null: ветки нет. */
  const head = async (branch: string): Promise<string | null> => {
    const ls = await raw(['ls-remote', '--exit-code', '--', remote.url, ref(branch)]);
    if (ls.code === 2) return null;
    if (ls.code !== 0) throw new GitError(ls.timedOut ? 'нет ответа от сервера Git' : ls.stderr);
    return ls.stdout.split(/\s/)[0];
  };

  return {
    /** Вершина ветки, уже скачанная; null: ветки ещё нет. */
    async tip(branch: string): Promise<string | null> {
      if ((await head(branch)) === null) return null;
      await git(['fetch', '--quiet', '--no-tags', '--', remote.url, ref(branch)]);
      return git(['rev-parse', 'FETCH_HEAD']);
    },
    async isAncestor(commit: string, of: string): Promise<boolean> {
      // неизвестный объект (код 128) тоже «нет»: дошедший коммит пришёл бы вместе с историей ветки
      return (await raw(['merge-base', '--is-ancestor', commit, of])).code === 0;
    },
    /** Содержимое обычного файла коммита без checkout; null: файла нет. Ссылки и подмодули отвергаются. */
    async read(commit: string, path: string, maxBytes: number): Promise<string | null> {
      const entry = await git(['ls-tree', commit, '--', path]);
      if (!entry) return null;
      const [mode, type, blob] = entry.split(/\s+/);
      if (type !== 'blob' || !mode.startsWith('100')) throw new GitError(`${path} в репозитории не обычный файл (символическая ссылка или каталог)`);
      if (Number(await git(['cat-file', '-s', blob])) > maxBytes) throw new GitError(`${path} в репозитории больше ${maxBytes} байт`);
      const r = await raw(['cat-file', 'blob', blob]);
      if (r.code !== 0) throw new GitError(r.stderr || `${path}: не прочитан`);
      return r.stdout;
    },
    async has(commit: string, path: string): Promise<boolean> {
      return (await git(['ls-tree', '--name-only', commit, '--', path])) !== '';
    },
    /** Коммит поверх tip; null: содержимое то же. */
    async commit(tip: string | null, files: Files, message: string): Promise<string | null> {
      const tmp = await mkdtemp(join(dir, 'tmp-'));
      try {
        const index = { GIT_INDEX_FILE: join(tmp, 'index') };
        // удаление из индекса в bare-репозитории требует пустого рабочего каталога (стенд E2)
        const wt = { ...index, GIT_WORK_TREE: join(tmp, 'wt') };
        await mkdir(wt.GIT_WORK_TREE);
        await git(['read-tree', tip ?? '--empty'], { env: index });
        for (const [path, content] of Object.entries(files)) {
          if (typeof content !== 'string') {
            await git(['update-index', '--force-remove', '--stdin'], { env: wt, input: `${path}\n` });
            continue;
          }
          const blob = await git(['hash-object', '-w', '--no-filters', '--stdin'], { input: content });
          await git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env: wt });
        }
        const tree = await git(['write-tree'], { env: index });
        if (tip && tree === (await git(['rev-parse', `${tip}^{tree}`]))) return null;
        return await git(['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', message]);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    },
    /** Без --force: чужой коммит не перезаписывается. */
    async push(commit: string, branch: string): Promise<void> {
      const r = await raw(['push', '--quiet', '--', remote.url, `${commit}:${ref(branch)}`]);
      if (r.code === 0) return;
      if (r.timedOut) throw new GitError('push: истекло время ожидания', true);
      // ответ мог потеряться после приёма: решает вершина ветки
      const now = await head(branch).catch(() => { throw new GitError(r.stderr, true); });
      if (now !== commit) throw new GitError(r.stderr);
    },
  };
}

/** Ключ репозитория: OpenSSH-формат делает только ssh-keygen. Прежний заменяется целиком. */
export async function generateKey(keyFile: string): Promise<string> {
  const tmp = `${keyFile}.tmp`;
  await rm(tmp, { force: true });
  await rm(`${tmp}.pub`, { force: true });
  const r = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'orbit-export', '-f', tmp]);
  if (r.code !== 0) throw new GitError(r.stderr || 'ssh-keygen не создал ключ');
  const pub = (await readFile(`${tmp}.pub`, 'utf8')).trim();
  await chmod(tmp, 0o600);
  await rename(tmp, keyFile);
  await rm(`${tmp}.pub`, { force: true });
  return pub;
}

/** Открытая часть выводится из самого ключа, поэтому разойтись с ним не может; null: не читается. */
export async function readPublicKey(keyFile: string): Promise<string | null> {
  const r = await run('ssh-keygen', ['-y', '-f', keyFile]).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : null;
}

export interface HostKey { line: string; type: string; fingerprint: string }

const KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'];

/** Разбор вывода ssh-keyscan: один ключ (ed25519 в первую очередь) и его отпечаток, как у ssh-keygen -l. */
export function pickHostKey(output: string): HostKey | null {
  const keys = output.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => ({ line, parts: line.split(' ') })).filter((k) => KEY_TYPES.includes(k.parts[1]));
  const k = keys.sort((a, b) => KEY_TYPES.indexOf(a.parts[1]) - KEY_TYPES.indexOf(b.parts[1]))[0];
  if (!k) return null;
  return { line: k.line, type: k.parts[1], fingerprint: `SHA256:${createHash('sha256').update(Buffer.from(k.parts[2], 'base64')).digest('base64').replace(/=+$/, '')}` };
}

export async function scanHostKey(a: Address): Promise<HostKey> {
  const r = await run('ssh-keyscan', ['-T', '10', '-p', String(a.port), '-t', 'ed25519,ecdsa,rsa', '--', a.host], { timeoutMs: 20_000 });
  const key = pickHostKey(r.stdout);
  if (!key) throw new GitError(`Сервер ${a.host}:${a.port} не отдал ключ хоста. ${r.stderr}`);
  return key;
}

export type Visibility = 'public' | 'private' | 'unknown';

/** SSH на порту 443 живёт на отдельном имени, а HTTPS на основном. altssh.gitlab.com: не проверено (в исследовании M8 только ssh.github.com). */
const WEB_HOSTS: Record<string, string> = { 'ssh.github.com': 'github.com', 'altssh.gitlab.com': 'gitlab.com' };

/**
 * Анонимный запрос списка веток по HTTPS к хосту из адреса: 200 с ответом git = читают все, 401/403 = нет.
 * Всё прочее «не проверено». Перенаправления только на тот же хост по https.
 */
export async function checkVisibility(a: Address, doFetch: typeof fetch = fetch): Promise<Visibility> {
  const host = a.host.includes(':') ? `[${a.host}]` : (WEB_HOSTS[a.host.toLowerCase()] ?? a.host);
  try {
    let url = new URL(`https://${host}/${a.path.replace(/^\/+/, '').replace(/\/+$/, '')}/info/refs?service=git-upload-pack`);
    const origin = url.origin;
    for (let hop = 0; hop < 3; hop++) {
      const r = await doFetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      await r.body?.cancel();
      if (r.status === 401 || r.status === 403) return 'private';
      if (r.status === 200) return r.headers.get('content-type')?.startsWith('application/x-git-upload-pack-advertisement') ? 'public' : 'unknown';
      const next = r.status >= 300 && r.status < 400 ? r.headers.get('location') : null;
      if (!next) return 'unknown';
      url = new URL(next, url);
      if (url.origin !== origin) return 'unknown';
    }
  } catch { /* нет HTTPS у сервера, сеть, таймаут */ }
  return 'unknown';
}
