// «Мёртвый человек» (ТЗ 12.2): раз в 60 с GET на notifications.deadman_url из применённой топологии.
import type { Db } from '../db/index.ts';
import type { Topology } from '../topology/types.ts';

export function startDeadman(o: { db: Db; log: { warn(o: object, m: string): void }; fetch?: typeof fetch; intervalMs?: number }): { stop(): void; tick(): Promise<void> } {
  const f = o.fetch ?? ((u, i) => fetch(u, i));
  let failing = false;
  async function tick() {
    let url: string | null | undefined;
    try {
      const r = o.db.prepare("SELECT body FROM drafts WHERE id = 'applied'").get() as { body: string } | undefined;
      url = r ? (JSON.parse(r.body) as Topology).notifications?.deadman_url : null;
    } catch { return; }
    if (!url) return;
    // в лог только хост: путь и query могут содержать токен сервиса
    const host = (() => { try { return new URL(url).host; } catch { return '?'; } })();
    try {
      const res = await f(url, { method: 'GET', signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      failing = false;
    } catch {
      if (!failing) o.log.warn({ host }, 'deadman: пинг не прошёл');
      failing = true;
    }
  }
  const timer = setInterval(() => void tick(), o.intervalMs ?? 60_000);
  timer.unref();
  return { stop: () => clearInterval(timer), tick };
}
