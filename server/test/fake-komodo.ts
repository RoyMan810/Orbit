// Состояние Komodo в памяти для тестов плана и применения: повторяет формы ответов Komodo.
import { vi } from 'vitest';
import { KomodoError, UpdateFailedError, type ServerThresholds } from '../src/komodo/client.ts';

interface FakeStack {
  config: Record<string, unknown>;
  files: Map<string, string>;
  /** Файлы на момент последнего деплоя; null: стек не деплоили (как info.deployed_contents). */
  deployed?: Map<string, string> | null;
  /** Проект compose запущен вне Komodo (принятая установка): ListStacks отдаёт state running. */
  running?: boolean;
}

export function fakeKomodo() {
  const stacks = new Map<string, FakeStack>();
  const variables = new Map<string, string>();
  const alerters = new Map<string, Record<string, unknown>>();
  const calls: string[] = [];
  /** id сервера -> свои пороги тревог поверх умолчаний Komodo. */
  const thresholds = new Map<string, Partial<ServerThresholds>>();
  const update = { _id: { $oid: 'u1' }, status: 'Complete', success: true };
  const rec = <A extends unknown[], R>(name: string, fn: (...a: A) => R) =>
    vi.fn(async (...a: A) => {
      calls.push(name + (typeof a[0] === 'string' ? `:${a[0]}` : ''));
      return fn(...a);
    });
  const stack = (n: string) => stacks.get(n)!;
  // Komodo принимает имя сервера, а в списке отдаёт id (dev/docs/m2/stand-results.md)
  const serverId = (v: unknown) => (v ? `id-${String(v)}` : '');
  const deploy = (n: string) => {
    stack(n).deployed = new Map(stack(n).files);
    stack(n).running = true;
    return update;
  };

  const api = {
    listStacks: rec('listStacks', () => [...stacks.entries()].map(([name, s]) => ({ id: `id-${name}`, name, info: { state: s.running ? 'running' : 'down', project_missing: !s.running, server_id: serverId(s.config.server_id) } }))),
    getStack: rec('getStack', (n: string) => ({
      name: n,
      config: structuredClone(stack(n).config),
      info: {
        remote_contents: [...stack(n).files].map(([path, contents]) => ({ path, contents })),
        deployed_contents: stack(n).deployed ? [...stack(n).deployed!].map(([path, contents]) => ({ path, contents })) : null,
      },
    })),
    createStack: rec('createStack', (name: string, config: object) => {
      // Komodo хранит environment с переводом строки в конце
      stacks.set(name, { config: { ...config, environment: `${(config as { environment: string }).environment}\n` }, files: new Map() });
    }),
    updateStack: rec('updateStack', (id: string, config: object) => {
      Object.assign(stack(id).config, config);
    }),
    deleteStack: rec('deleteStack', (id: string) => void stacks.delete(id)),
    writeStackFileContents: rec('writeStackFileContents', (p: { stack: string; file_path: string; contents: string }) => {
      stack(p.stack).files.set(p.file_path, p.contents);
      return update;
    }),
    deployStack: rec('deployStack', (n: string) => deploy(n)),
    restartStack: rec<[string, string[]], typeof update>('restartStack', () => update),
    destroyStack: rec('destroyStack', () => update),
    waitUpdate: vi.fn(async (u?: { success?: boolean }) => {
      if (u?.success === false) throw new UpdateFailedError(u);
      return u;
    }),
    listVariables: rec('listVariables', () => [...variables].map(([name, value]) => ({ name, value, is_secret: true }))),
    getVariable: rec('getVariable', (name: string) => {
      if (!variables.has(name)) throw new KomodoError('/read', 500, 'no variable found with given name');
      return { name, value: variables.get(name)! };
    }),
    createVariable: rec('createVariable', (p: { name: string; value: string }) => void variables.set(p.name, p.value)),
    updateVariableValue: rec('updateVariableValue', (p: { name: string; value: string }) => void variables.set(p.name, p.value)),
    deleteVariable: rec('deleteVariable', (name: string) => {
      if (!variables.delete(name)) throw new KomodoError('/write', 500, 'no variable found with given name');
    }),
    listAlerters: rec('listAlerters', () => [...alerters.keys()].map((name) => ({ id: `id-${name}`, name }))),
    getAlerter: rec('getAlerter', (n: string) => ({ name: n, config: structuredClone(alerters.get(n)) })),
    createAlerter: rec('createAlerter', (n: string, config: Record<string, unknown>) => void alerters.set(n, structuredClone(config))),
    updateAlerter: rec('updateAlerter', (n: string, config: Record<string, unknown>) => void alerters.set(n, structuredClone(config))),
    // план отклоняет серверы, которых нет в Komodo: по умолчанию в нём есть имена из тестовых топологий
    listServers: rec<[], { id: string; name: string; info: { state?: string; alerting_thresholds?: ServerThresholds } }[]>('listServers', () =>
      ['main', 'sub', 'a', 'd', ...Array.from({ length: 8 }, (_, i) => `node${i + 1}`)].map((name) => ({ id: `id-${name}`, name, info: { state: 'Ok', alerting_thresholds: { cpu_warning: 90, cpu_critical: 99, mem_warning: 75, mem_critical: 95, disk_warning: 75, disk_critical: 95, ...thresholds.get(`id-${name}`) } } }))),
    updateServer: rec('updateServer', (id: string, config: Partial<ServerThresholds>) => void thresholds.set(id, { ...thresholds.get(id), ...config })),
    // запись сервера пропадает из списка, его стеки отвязываются (dev/docs/m7/stand-results.md)
    deleteServer: rec('deleteServer', (id: string): void => {
      const list = api.listServers.getMockImplementation()!;
      api.listServers.mockImplementation(async () => (await list()).filter((s) => s.id !== id));
      for (const s of stacks.values()) if (s.config.server_id === id.replace(/^id-/, '')) s.config.server_id = '';
    }),
    executeTerminal: rec<[server?: string, command?: string], { lines: string[]; exitCode: number | null }>('executeTerminal', () => ({ lines: ['ok'], exitCode: 0 })),
  };
  return { api, stacks, variables, alerters, thresholds, calls };
}
