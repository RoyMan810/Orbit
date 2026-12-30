import { describe, expect, it, vi } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { fixtureRegistry, singleServer } from '../../test/topology-fixtures.ts';
import { openDb } from '../db/index.ts';
import { KomodoError, UpdateFailedError } from '../komodo/client.ts';
import type { Plan, Step } from '../plan/plan.ts';
import { readUnfinished, reloadCommand, runApply, type ApplyEvent } from './apply.ts';

const write = (path: string, contents: string, previous: string | null): Step => ({
  id: `x:file.write:${path}`, server: 'main', stack: 'x', kind: 'file.write', summary: path, restarts: [], dangerous: false, data: { path, contents, previous },
});
const reload: Step = { id: 'x:reload', server: 'main', stack: 'x', kind: 'reload', summary: 'reload', restarts: [], dangerous: false, data: { run_directory: '/opt/x', project_name: 'x', host_command: 'sh ./certs.sh reload' } };

function setup(steps: Step[], files: Record<string, string>, healthHook?: string) {
  const k = fakeKomodo();
  k.stacks.set('x', { config: { run_directory: '/opt/x' }, files: new Map(Object.entries(files)) });
  const db = openDb(':memory:');
  const registry = fixtureRegistry();
  // хук health роли test-panel подменяется файлом из server/test/fixtures/hooks
  if (healthHook) registry.get('test-panel')!.hooks!.health = `../../hooks/${healthHook}`;
  const run = (replan: () => Promise<Plan> = async () => ({ steps, hash: '' }), emit: (e: ApplyEvent) => void = () => {}) =>
    runApply({ db, client: k.api as never, registry, topology: singleServer(), applied: null, plan: { steps, hash: '' }, replan, author: 'a', procedure: 1, emit, poll: { intervalMs: 1 } });
  return { k, run, db, registry };
}

describe('health_state', () => {
  const health: Step = { id: 'main-test-panel:hook:health', server: 'main', stack: 'main-test-panel', kind: 'hook', summary: 'health', restarts: [], dangerous: false, data: { hook: 'health', module: 'test-panel', role: 'test-panel' } };
  it('процедура оборвалась до health: unknown (не ok)', async () => {
    const { k, run, db } = setup([write('a', 'b', null), health], {});
    k.api.writeStackFileContents.mockRejectedValue(new KomodoError('/write', 400, 'отказ'));
    expect(await run()).toBe('failed');
    expect(db.prepare('SELECT status FROM health_state WHERE stack = ?').get('main-test-panel')).toMatchObject({ status: 'unknown' });
  });

  it('до цикла все health-шаги получают unknown; прошлый ok роли вне плана не перетирается', async () => {
    const { k, run, db } = setup([write('a', 'b', null), health], {});
    for (const st of ['main-test-panel', 'z']) db.prepare("INSERT INTO health_state (stack, status, updated_at) VALUES (?, 'ok', '')").run(st);
    k.api.writeStackFileContents.mockRejectedValue(new KomodoError('/write', 400, 'отказ'));
    await run();
    const st = (n: string) => (db.prepare('SELECT status FROM health_state WHERE stack = ?').get(n) as { status: string }).status;
    expect([st('main-test-panel'), st('z')]).toEqual(['unknown', 'ok']);
  });

  it('degraded: запись degraded, процедура succeeded', async () => {
    const { run, db } = setup([health], {}, 'degraded.ts');
    expect(await run()).toBe('succeeded');
    expect(db.prepare('SELECT status, message FROM health_state WHERE stack = ?').get('main-test-panel')).toMatchObject({ status: 'degraded', message: 'проверить не удалось' });
  });

  describe('повтор health при стабильном отказе', () => {
    const retry: Step = { ...health, id: 'main-test-panel:hook:health', data: { ...health.data, retry: true } };
    it('не прерывает процедуру: следующие шаги выполнены, итог failed, applied записано', async () => {
      const { k, run, db } = setup([retry, write('a', 'new', 'old')], { a: 'old' }, 'exit3.ts');
      expect(await run()).toBe('failed');
      expect(k.stacks.get('x')!.files.get('a')).toBe('new');
      expect(db.prepare('SELECT status FROM health_state WHERE stack = ?').get('main-test-panel')).toMatchObject({ status: 'fail' });
      expect(db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get()).toBeTruthy();
    });
    it('повтор wire отказал: успешный health не выдаёт роль за ok', async () => {
      const wire: Step = { ...retry, id: 'main-test-panel:hook:wire', summary: 'wire', data: { ...retry.data, hook: 'wire' } };
      const { run, db, registry } = setup([wire, retry], {});
      registry.get('test-panel')!.hooks!.wire = '../../hooks/exit3.ts';
      expect(await run()).toBe('failed');
      expect(db.prepare('SELECT status FROM health_state WHERE stack = ?').get('main-test-panel')).toMatchObject({ status: 'fail' });
    });
    it('Komodo не отдал секрет (502): хук не запускается, шаг failed', async () => {
      const { k, run } = setup([health], {});
      k.api.getVariable.mockRejectedValue(new KomodoError('/read', 502, 'bad gateway'));
      const errors: string[] = [];
      expect(await run(undefined, (e) => 'message' in e && errors.push(e.message ?? ''))).toBe('failed');
      expect(errors.join()).toContain('хук health не запускался');
    });
    it('обычный health в составе изменения роли прерывает процедуру', async () => {
      const { k, run, db } = setup([health, write('a', 'new', 'old')], { a: 'old' }, 'exit3.ts');
      expect(await run()).toBe('failed');
      expect(k.stacks.get('x')!.files.get('a')).toBe('old');
      expect(db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get()).toBeUndefined();
    });
  });
});

describe('reloadCommand', () => {
  it('host_command выполняется на хосте в run_directory без docker compose exec', () => {
    expect(reloadCommand({ run_directory: "/opt/o'x", project_name: 'p', host_command: 'sh ./certs.sh reload' })).toBe("cd '/opt/o'\\''x' && sh ./certs.sh reload");
  });
});

describe('откат файлов', () => {
  it('определённый отказ file.write возвращает уже записанные файлы стека', async () => {
    const { k, run } = setup([write('a', 'new-a', 'old-a'), write('b', 'new-b', 'old-b')], { a: 'old-a', b: 'old-b' });
    const orig = k.api.writeStackFileContents.getMockImplementation()!;
    k.api.writeStackFileContents.mockImplementation(async (p) => {
      if (p.file_path === 'b') throw new KomodoError('/write', 500, 'bad');
      return orig(p);
    });
    expect(await run()).toBe('failed');
    expect(k.stacks.get('x')!.files.get('a')).toBe('old-a');
  });

  it('запись, подтверждённая сверкой после 504, тоже откатывается', async () => {
    const steps = [write('a', 'new-a', 'old-a'), write('b', 'new-b', 'old-b'), reload];
    const { k, run } = setup(steps, { a: 'old-a', b: 'old-b' });
    const orig = k.api.writeStackFileContents.getMockImplementation()!;
    k.api.writeStackFileContents.mockImplementation(async (p) => {
      const r = await orig(p);
      if (p.file_path === 'a') throw new KomodoError('/write', 504, 'timeout'); // записано, ответа нет
      return r;
    });
    k.api.executeTerminal.mockResolvedValueOnce({ lines: ['nginx: bad'], exitCode: 1 });
    // сверка: шага записи a в свежем плане уже нет
    const status = await run(async () => ({ steps: steps.slice(1), hash: '' }));
    expect(status).toBe('failed');
    expect(k.stacks.get('x')!.files.get('a')).toBe('old-a');
    expect(k.stacks.get('x')!.files.get('b')).toBe('old-b');
  });

  it('файл изменён мимо Orbit: откат его не перезаписывает и говорит об этом', async () => {
    const { k } = setup([write('a', 'new-a', 'old-a'), reload], { a: 'old-a' });
    k.api.executeTerminal.mockImplementationOnce(async () => {
      k.stacks.get('x')!.files.set('a', 'manual');
      return { lines: ['fail'], exitCode: 1 };
    });
    const events: string[] = [];
    const db = openDb(':memory:');
    const status = await runApply({
      db, client: k.api as never, registry: fixtureRegistry(), topology: singleServer(), applied: null, plan: { steps: [write('a', 'new-a', 'old-a'), reload], hash: '' },
      replan: vi.fn(), author: 'a', procedure: 1, emit: (e) => e.type === 'done' && events.push(e.error ?? ''),
    });
    expect(status).toBe('failed');
    expect(k.stacks.get('x')!.files.get('a')).toBe('manual');
    expect(events[0]).toContain('НЕ возвращено');
  });
});

describe('unfinished_stacks', () => {
  it('перезагрузка отказала: стек остаётся незавершённым, успешный повтор снимает пометку', async () => {
    const { k, run, db } = setup([write('a', 'new-a', null), reload], {});
    k.api.executeTerminal.mockResolvedValueOnce({ lines: ['nginx: bad'], exitCode: 1 });
    expect(await run()).toBe('failed');
    expect(readUnfinished(db)).toEqual(['x']);
    expect(await run()).toBe('succeeded');
    expect(readUnfinished(db)).toEqual([]);
  });
  it('пометка стоит до выполнения шага: падение Orbit посреди перезагрузки её не теряет', async () => {
    const { k, run, db } = setup([reload], {});
    let during: string[] = [];
    k.api.executeTerminal.mockImplementationOnce(async () => { during = readUnfinished(db); return { lines: [], exitCode: 0 }; });
    expect(await run()).toBe('succeeded');
    expect(during).toEqual(['x']);
  });
});

describe('topology.save', () => {
  it('единственный шаг: applied записан, ревизия создана, серверы не тронуты', async () => {
    const step: Step = { id: 'orbit:topology.save', server: 'main', stack: 'orbit', kind: 'topology.save', summary: 'Сохранить настройки Orbit: modules.x', restarts: [], dangerous: false };
    const { k, run, db } = setup([step], {});
    expect(await run()).toBe('succeeded');
    expect(db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get()).toBeTruthy();
    expect(db.prepare('SELECT count(*) AS n FROM revisions').get()).toMatchObject({ n: 1 });
    expect(k.stacks.get('x')!.files.size).toBe(0);
  });
});

describe('недоступный сервер и applied', () => {
  it('сверка: шаг недоступного сервера остаётся «исход неизвестен», applied не пишется', async () => {
    const { k, run, db } = setup([write('a', 'b', null)], {});
    k.api.writeStackFileContents.mockRejectedValue(new KomodoError('/write', 504, 'нет ответа'));
    expect(await run(async () => ({ steps: [], hash: '', skipped_servers: ['main'] }))).toBe('unknown');
    expect(db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get()).toBeUndefined();
  });
  it('recordApplied: false не пишет applied и не шлёт config.applied', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const plan = { steps: [write('a', 'b', null)], hash: '' };
    k.stacks.set('x', { config: { run_directory: '/opt/x' }, files: new Map() });
    const r = await runApply({ db, client: k.api as never, registry: fixtureRegistry(), topology: singleServer(), applied: null, plan, replan: async () => plan, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, recordApplied: false });
    expect(r).toBe('succeeded');
    expect(db.prepare("SELECT 1 FROM drafts WHERE id = 'applied'").get()).toBeUndefined();
  });
});

describe('агент переподключается к Core', () => {
  const step: Step = { id: 'x:stack.remove', server: 'main', stack: 'x', kind: 'stack.remove', summary: 'remove', restarts: [], dangerous: true };
  const refused = () => new UpdateFailedError({ success: false, logs: [{ stage: 'Task Error', stderr: "ERROR: Cannot send command: Server 'main' is not reachable" }] } as never);
  it('отклонённая команда повторяется', async () => {
    const { k, run } = setup([step], {});
    k.api.destroyStack.mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused());
    expect(await run()).toBe('succeeded');
    expect(k.api.destroyStack).toHaveBeenCalledTimes(3);
  });
  it('деплой отклонён после перезапуска: служба не перезапускается снова', async () => {
    const { k, run } = setup([{ ...step, id: 'x:stack.deploy', kind: 'stack.deploy', data: { restart: ['a'] } }], {});
    k.api.deployStack.mockRejectedValueOnce(refused());
    expect(await run()).toBe('succeeded');
    expect(k.api.restartStack).toHaveBeenCalledTimes(1);
  });
  it('сервер не вернулся: определённый отказ', async () => {
    const { k, run } = setup([step], {});
    k.api.destroyStack.mockRejectedValue(refused());
    expect(await run()).toBe('failed');
    expect(k.api.destroyStack).toHaveBeenCalledTimes(7);
  });
});

describe('сервер удалён из Komodo', () => {
  it('стек отвязан: удаляется без остановки, Core отклонил бы destroy', async () => {
    const step: Step = { id: 'x:stack.remove', server: 'main', stack: 'x', kind: 'stack.remove', summary: 'remove', restarts: [], dangerous: true };
    const { k, run } = setup([step], {});
    k.stacks.get('x')!.config.server_id = '';
    k.api.destroyStack.mockRejectedValue(new KomodoError('/execute', 400, 'Must attach either swarm or server'));
    expect(await run()).toBe('succeeded');
    expect(k.stacks.has('x')).toBe(false);
  });
});

describe('агент не ответил Core вовремя', () => {
  const step: Step = { id: 'x:stack.deploy', server: 'main', stack: 'x', kind: 'stack.deploy', summary: 'deploy', restarts: [], dangerous: false };
  const late = () => new UpdateFailedError({ success: false, logs: [{ stage: 'Task Error', stderr: 'ERROR: Timed out waiting for message.' }] } as never);
  it('деплой повторяется и завершается успехом', async () => {
    const { k, run } = setup([step], {});
    k.api.deployStack.mockRejectedValueOnce(late());
    const events: ApplyEvent[] = [];
    expect(await run(undefined, (e) => events.push(e))).toBe('succeeded');
    expect(k.api.deployStack).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(events)).toContain('повторяю');
  });
  it('агент молчит и после повторов: исход неизвестен', async () => {
    const { k, run } = setup([step], {});
    k.api.deployStack.mockRejectedValue(late());
    expect(await run()).toBe('unknown');
    expect(k.api.deployStack).toHaveBeenCalledTimes(4);
  });
  it('повторы получили определённый отказ: исход неизвестен, файлы не откатываются', async () => {
    const { k, run } = setup([write('a', 'new', 'old'), step], { a: 'old' });
    k.api.deployStack.mockRejectedValue(new KomodoError('/deploy', 500, 'занято')).mockRejectedValueOnce(late());
    expect(await run()).toBe('unknown');
    expect(k.stacks.get('x')!.files.get('a')).toBe('new');
  });
  it('обычный отказ не повторяется', async () => {
    const { k, run } = setup([step], {});
    k.api.deployStack.mockRejectedValue(new UpdateFailedError({ success: false } as never));
    expect(await run()).toBe('failed');
    expect(k.api.deployStack).toHaveBeenCalledTimes(1);
  });
});
