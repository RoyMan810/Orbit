// CLI установщика: рендерит файлы стека ingress контроллера (modules/ingress-nginx) в каталог.
// Тот же renderTopology, что у Orbit, поэтому файлы совпадают с теми, что Orbit потом сверит и возьмёт под управление.
// Пример: node server/src/cli/render-controller-ingress.ts --out /out --orbit-domain o.example.com --komodo-domain k.example.com --admin-allow 203.0.113.5 --cert-mode custom --server-name ctl
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadModules } from '../modules/registry.ts';
import { renderTopology } from '../render/render.ts';
import { controllerTopology } from '../topology/controller.ts';
import { validateTopology } from '../topology/validate.ts';

export function renderControllerIngress(argv: string[], modulesDir = process.env.ORBIT_MODULES_DIR || resolve(import.meta.dirname, '../../../modules')): string[] {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      out: { type: 'string' }, 'orbit-domain': { type: 'string' }, 'komodo-domain': { type: 'string' }, 'admin-allow': { type: 'string' },
      'cert-mode': { type: 'string' }, 'acme-email': { type: 'string' }, 'acme-server': { type: 'string' }, 'server-name': { type: 'string' }, 'no-ipv6': { type: 'boolean' },
    },
  });
  for (const k of ['out', 'orbit-domain', 'komodo-domain', 'admin-allow', 'cert-mode', 'server-name'] as const) if (!v[k]) throw new Error(`не задан --${k}`);
  if (v['cert-mode'] !== 'acme_http01' && v['cert-mode'] !== 'custom') throw new Error('--cert-mode: acme_http01 или custom');
  const topology = controllerTopology({
    serverName: v['server-name']!,
    orbitDomain: v['orbit-domain']!,
    komodoDomain: v['komodo-domain']!,
    adminAllow: v['admin-allow']!.split(',').map((a) => a.trim()).filter(Boolean),
    certMode: v['cert-mode'],
    ipv6: !v['no-ipv6'],
    acmeEmail: v['acme-email'],
    acmeServer: v['acme-server'] as 'letsencrypt' | 'letsencrypt_test' | undefined,
  });
  const registry = loadModules(modulesDir);
  const errors = validateTopology(topology, registry).filter((i) => i.severity === 'error');
  if (errors.length) throw new Error(errors.map((i) => `${i.path}: ${i.message}`).join('\n'));
  const stack = renderTopology(topology, registry).servers[v['server-name']!].stacks.find((s) => s.role === 'ingress');
  if (!stack) throw new Error('у контроллера нет стека ingress');
  const written: string[] = [];
  for (const f of stack.files) {
    const target = join(v.out!, f.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.contents);
    written.push(f.path);
  }
  return written;
}

if (import.meta.main) {
  try {
    console.log(renderControllerIngress(process.argv.slice(2)).join('\n'));
  } catch (e) {
    console.error(`Ошибка: ${(e as Error).message}`);
    process.exit(1);
  }
}
