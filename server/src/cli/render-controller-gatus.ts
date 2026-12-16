// CLI установщика: рендерит стек Gatus контроллера (modules/monitoring-gatus, роль monitoring) в каталог.
// Тот же renderTopology, что у Orbit, поэтому файлы совпадают с теми, что Orbit потом сверит и возьмёт под управление.
// Секрет приёмника берётся из окружения ORBIT_HOOK_GATUS (не из аргументов: их видно в списке процессов) и пишется в .env (600).
// Значения [[VARIABLE]] Komodo в этом стеке подставляет установщик: цели пробы пусты (base64 от []).
// Пример: ORBIT_HOOK_GATUS=... node server/src/cli/render-controller-gatus.ts --out /out --orbit-domain o.example.com --komodo-domain k.example.com --admin-allow 203.0.113.5 --server-name ctl
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadModules } from '../modules/registry.ts';
import { renderTopology } from '../render/render.ts';
import { controllerTopology } from '../topology/controller.ts';
import { validateTopology } from '../topology/validate.ts';

const EMPTY_TARGETS = Buffer.from('[]').toString('base64');

export function renderControllerGatus(argv: string[], env: Record<string, string | undefined> = process.env, modulesDir = process.env.ORBIT_MODULES_DIR || resolve(import.meta.dirname, '../../../modules')): string[] {
  const { values: v } = parseArgs({
    args: argv,
    options: { out: { type: 'string' }, 'orbit-domain': { type: 'string' }, 'komodo-domain': { type: 'string' }, 'admin-allow': { type: 'string' }, 'server-name': { type: 'string' } },
  });
  for (const k of ['out', 'orbit-domain', 'komodo-domain', 'admin-allow', 'server-name'] as const) if (!v[k]) throw new Error(`не задан --${k}`);
  const hook = env.ORBIT_HOOK_GATUS;
  if (!hook || !/^[A-Za-z0-9_-]{16,}$/.test(hook)) throw new Error('ORBIT_HOOK_GATUS: нужен секрет из букв, цифр, - и _ длиной от 16');
  const topology = controllerTopology({
    serverName: v['server-name']!,
    orbitDomain: v['orbit-domain']!,
    komodoDomain: v['komodo-domain']!,
    adminAllow: v['admin-allow']!.split(',').map((a) => a.trim()).filter(Boolean),
    certMode: 'custom', // для стека Gatus не важен
  });
  const registry = loadModules(modulesDir);
  const errors = validateTopology(topology, registry).filter((i) => i.severity === 'error');
  if (errors.length) throw new Error(errors.map((i) => `${i.path}: ${i.message}`).join('\n'));
  const stack = renderTopology(topology, registry).servers[v['server-name']!].stacks.find((s) => s.role === 'monitoring');
  if (!stack) throw new Error('у контроллера нет стека monitoring');
  const written: string[] = [];
  const write = (path: string, contents: string, mode = 0o644) => {
    const target = join(v.out!, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents, { mode });
    written.push(path);
  };
  for (const f of stack.files) write(f.path, f.contents);
  // .env как его запишет Komodo: [[VARIABLE]] заменены значениями
  const values: Record<string, string> = { MONITORING_GATUS_HOOK_GATUS: hook, MONITORING_GATUS_PROBE_TARGETS: EMPTY_TARGETS };
  const dotenv = stack.environment.replace(/\[\[([A-Za-z0-9_]+)\]\]/g, (_m, name: string) => {
    if (!(name in values)) throw new Error(`нет значения для секрета ${name}`);
    return values[name];
  });
  write('.env', `${dotenv}\n`, 0o600);
  return written;
}

if (import.meta.main) {
  try {
    console.log(renderControllerGatus(process.argv.slice(2)).join('\n'));
  } catch (e) {
    console.error(`Ошибка: ${(e as Error).message}`);
    process.exit(1);
  }
}
