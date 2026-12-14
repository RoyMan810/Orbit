import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../db/index.ts';
import { listJournal } from '../journal.ts';
import { loadModules } from '../modules/registry.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { controllerTopology } from '../topology/controller.ts';
import { DAY_MS, reloadIngressOnce, startIngressReload } from './ingress-reload.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const log = { warn: vi.fn(), error: vi.fn() };
let dir: string;
let db: Db;
const exec = vi.fn();
const base = () => ({ db, config: { secretsDir: dir, komodoUrl: 'https://komodo.test' }, registry, log, makeClient: () => ({ executeTerminal: exec }) as never });
const procedures = () => listJournal(db).procedures.filter((p) => p.kind === 'ingress.reload');
const setApplied = (ingress: boolean) => {
  const t = controllerTopology({ serverName: 'ctl', orbitDomain: 'o.example.com', komodoDomain: 'k.example.com', adminAllow: ['1.1.1.1'], certMode: 'custom' });
  if (!ingress) delete t.servers[0].ingress;
  db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(t));
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'orbit-sched-'));
  writeFileSync(join(dir, 'komodo-service.json'), JSON.stringify({ key: 'K', secret: 'S' }));
  db = openDb(':memory:');
  exec.mockReset();
  log.warn.mockReset();
  log.error.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('суточная перезагрузка ingress', () => {
  it('команда: cd в каталог модуля и certs.sh reload-if-renewed на сервере с ingress nginx; перезагрузка пишется в журнал', async () => {
    setApplied(true);
    exec.mockResolvedValue({ lines: ['reloaded'], exitCode: 0 });
    await reloadIngressOnce(base());
    expect(exec).toHaveBeenCalledWith('ctl', "cd '/opt/orbit/ingress' && { sh ./certs.sh issue-missing || echo issue-failed; } && sh ./certs.sh reload-if-renewed");
    expect(procedures().map((p) => [p.status, p.author])).toEqual([['succeeded', 'scheduler']]);
  });

  it('серверы берутся по полю манифеста: роль без scheduled_reload игнорируется, с полем выполняется его команда в каталоге роли', async () => {
    const fx = fixtureRegistry();
    db.prepare("INSERT INTO drafts (id, body, author, updated_at) VALUES ('applied', ?, 'a', 'x')").run(JSON.stringify(singleServer()));
    exec.mockResolvedValue({ lines: ['reloaded'], exitCode: 0 });
    await reloadIngressOnce({ ...base(), registry: fx });
    expect(exec).not.toHaveBeenCalled();
    fx.get('ingress-test')!.roles.ingress.stack!.scheduled_reload = { host_command: 'echo reloaded' };
    await reloadIngressOnce({ ...base(), registry: fx });
    expect(exec.mock.calls).toEqual([['main', "cd '/opt/ingress-test' && echo reloaded"]]);
  });

  it('сертификат не менялся: журнал не засоряется', async () => {
    setApplied(true);
    exec.mockResolvedValue({ lines: ['unchanged'], exitCode: 0 });
    await reloadIngressOnce(base());
    expect(procedures()).toEqual([]);
  });

  it('сбой выпуска при успешной перезагрузке: процедура failed, а не «ок»', async () => {
    setApplied(true);
    exec.mockResolvedValue({ lines: ['acme.sh --issue o.example.com: код 1', 'issue-failed', 'unchanged'], exitCode: 0 });
    await reloadIngressOnce(base());
    expect(procedures().map((p) => p.status)).toEqual(['failed']);
    expect(log.error).toHaveBeenCalled();
  });

  it('ошибка скрипта и сбой запроса: журнал и лог, исключения нет', async () => {
    setApplied(true);
    exec.mockResolvedValueOnce({ lines: ['nginx: [emerg] bad'], exitCode: 1 });
    await reloadIngressOnce(base());
    exec.mockRejectedValueOnce(new TypeError('fetch failed'));
    await reloadIngressOnce(base());
    const p = procedures();
    expect(p.map((x) => x.status).sort()).toEqual(['failed', 'unknown']);
    expect(p.find((x) => x.status === 'failed')!.error).toContain('[emerg] bad');
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  it('нет applied, нет ingress nginx или нет ключа: ничего не выполняется', async () => {
    await reloadIngressOnce(base());
    setApplied(false);
    await reloadIngressOnce(base());
    expect(exec).not.toHaveBeenCalled();
    db.prepare("DELETE FROM drafts WHERE id = 'applied'").run();
    setApplied(true);
    rmSync(join(dir, 'komodo-service.json'));
    await reloadIngressOnce(base());
    expect(exec).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('таймер: первый запуск через 5 минут, затем раз в 24 часа; stop останавливает', async () => {
    vi.useFakeTimers();
    setApplied(true);
    exec.mockResolvedValue({ lines: ['unchanged'], exitCode: 0 });
    const s = startIngressReload(base());
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(exec).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(DAY_MS);
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
    s.stop();
    await vi.advanceTimersByTimeAsync(2 * DAY_MS);
    expect(exec).toHaveBeenCalledTimes(2);
  });
});
