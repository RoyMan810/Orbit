// Суточная перезагрузка nginx (ADR 0003): acme.sh продлевает сертификат по cron, а nginx о новом файле не знает.
// Orbit раз в сутки от имени служебного пользователя (Server Read + Terminal) выполняет на каждом сервере с ingress nginx
// `cd <run_directory> && { sh ./certs.sh issue-missing || echo issue-failed; } && sh ./certs.sh reload-if-renewed`;
// issue-missing повторяет первый выпуск для доменов без настоящего сертификата (сбой не роняет перезагрузку, но пишется в журнал как failed); скрипт перезагружает nginx, только если сертификат новее метки.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Db } from '../db/index.ts';
import { finishProcedure, startProcedure } from '../journal.ts';
import { KomodoClient } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';

export const DAY_MS = 24 * 60 * 60_000;
const FIRST_RUN_MS = 5 * 60_000;
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

interface TerminalClient {
  executeTerminal: KomodoClient['executeTerminal'];
}
interface Logger {
  warn(o: object, m: string): void;
  error(o: object, m: string): void;
}

export interface IngressReloadOptions {
  db: Db;
  config: Pick<Config, 'secretsDir' | 'komodoUrl'>;
  registry: ModuleRegistry;
  log: Logger;
  /** По умолчанию клиент Komodo с ключом из secrets/komodo-service.json. */
  makeClient?: (key: { key: string; secret: string }) => TerminalClient;
  firstRunMs?: number;
  intervalMs?: number;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Один проход: по серверам applied-топологии с ingress nginx; ошибки в лог и журнал, наружу не выбрасываются. */
export async function reloadIngressOnce(o: IngressReloadOptions): Promise<void> {
  try {
    const row = o.db.prepare("SELECT body FROM drafts WHERE id = 'applied'").get() as { body: string } | undefined;
    if (!row) return;
    const applied = JSON.parse(row.body) as Topology;
    const targets = applied.servers.filter((s) => s.ingress === 'nginx' && s.roles.includes('ingress'));
    if (!targets.length) return;
    const key = await readFile(join(o.config.secretsDir, 'komodo-service.json'), 'utf8').then(
      (t) => JSON.parse(t) as { key: string; secret: string },
      () => null,
    );
    if (!key?.key || !key.secret) {
      o.log.warn({}, 'суточная перезагрузка nginx: нет ключа служебного пользователя (komodo-service.json)');
      return;
    }
    const client = (o.makeClient ?? ((k) => new KomodoClient({ baseUrl: o.config.komodoUrl, auth: { type: 'apiKey', apiKey: k.key, apiSecret: k.secret } })))(key);
    const dir = o.registry.get('ingress-nginx')?.roles.ingress?.stack?.run_directory;
    if (!dir) return;
    for (const s of targets) {
      const record = (status: 'succeeded' | 'failed' | 'unknown', error?: string) => {
        const id = startProcedure(o.db, 'ingress.reload', 'scheduler', { server: s.id });
        finishProcedure(o.db, id, status, error);
      };
      try {
        const r = await client.executeTerminal(s.id, `cd ${q(dir)} && { sh ./certs.sh issue-missing || echo issue-failed; } && sh ./certs.sh reload-if-renewed`);
        if (r.exitCode === null) {
          // код выхода не получен: перезагрузка могла выполниться
          record('unknown', `Сервер ${s.id}: код выхода не получен`);
        } else if (r.exitCode !== 0) {
          const error = `Сервер ${s.id}: перезагрузка nginx не удалась (код ${r.exitCode}): ${r.lines.slice(-3).join(' ')}`;
          o.log.error({ server: s.id, exitCode: r.exitCode }, 'суточная перезагрузка nginx не удалась');
          record('failed', error);
        } else if (r.lines.some((l) => l.trim() === 'issue-failed')) {
          // сбой выпуска не роняет перезагрузку, но домен остаётся на заглушке: это не «ок»
          o.log.error({ server: s.id }, 'суточный выпуск сертификатов не удался');
          record('failed', `Сервер ${s.id}: выпуск сертификатов не удался, повтор при следующем проходе: ${r.lines.slice(-3).join(' ')}`);
        } else if (r.lines.some((l) => l.trim() === 'reloaded')) {
          record('succeeded');
        } // unchanged: журнал не засоряем
      } catch (e) {
        o.log.error({ server: s.id, err: msg(e) }, 'суточная перезагрузка nginx: запрос не выполнен');
        record('unknown', `Сервер ${s.id}: ${msg(e)}`);
      }
    }
  } catch (e) {
    o.log.error({ err: msg(e) }, 'суточная перезагрузка nginx: сбой прохода');
  }
}

/** Первый запуск через несколько минут после старта, затем раз в сутки. */
export function startIngressReload(o: IngressReloadOptions): { stop(): void } {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await reloadIngressOnce(o);
    } finally {
      running = false;
    }
  };
  let interval: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    void tick();
    interval = setInterval(() => void tick(), o.intervalMs ?? DAY_MS);
    interval.unref();
  }, o.firstRunMs ?? FIRST_RUN_MS);
  first.unref();
  return {
    stop() {
      clearTimeout(first);
      clearInterval(interval);
    },
  };
}
