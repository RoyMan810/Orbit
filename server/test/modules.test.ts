// Общий тест контракта модулей (ADR 0009, A17): каждый каталог modules/* и examples/modules/*.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { renderChecks } from '../src/monitoring/checks.ts';
import { loadModules } from '../src/modules/registry.ts';
import { renderTopology } from '../src/render/render.ts';
import { emptyTopology, type Topology } from '../src/topology/types.ts';
import { validateTopology } from '../src/topology/validate.ts';
import { expectGolden } from './golden.ts';

const root = resolve(import.meta.dirname, '../..');
const dirs = ['modules', 'examples/modules'].flatMap((d) =>
  readdirSync(join(root, d), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => ({ name: e.name, dir: join(root, d, e.name) })),
);
// один реестр из всех каталогов: проверяются и совместные ограничения (уникальность ролей)
const all = mkdtempSync(join(tmpdir(), 'orbit-all-mods-'));
for (const m of dirs) cpSync(m.dir, join(all, m.name), { recursive: true });
afterAll(() => rmSync(all, { recursive: true, force: true }));
const registry = loadModules(all);

/** Образы вне images.lock: acme.sh меняется только релизом Orbit (ingress-nginx), orbit-* собираются на месте. */
const UNLOCKED = /^(ghcr\.io\/acmesh-official\/acme\.sh:|orbit-)/;

describe.each(dirs)('модуль $name', ({ name, dir }) => {
  const manifest = () => registry.get(name)!;

  it('загружается', () => expect(manifest()).toBeDefined());

  it('строки образов в шаблонах соответствуют images.lock', () => {
    const templates = join(dir, 'templates');
    const text = [join(dir, 'module.yaml'), ...(existsSync(templates) ? readdirSync(templates, { recursive: true, encoding: 'utf8' }).map((f) => join(templates, f)) : [])]
      .filter((f) => /\.(hbs|yaml|sh)$/.test(f))
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    const rel = manifest().images;
    const lock = rel ? (parse(readFileSync(join(dir, rel), 'utf8')) as { images: { image: string; tag: string; digest: string; role: string }[] }).images : [];
    for (const i of lock) {
      expect(i.digest, i.image).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(Object.keys(manifest().roles)).toContain(i.role);
    }
    const wanted = lock.map((i) => `${i.image}:${i.tag}@${i.digest}`);
    const used = [...text.matchAll(/^\s*image: ([^\s{]+)|([\w./-]+:[\w.-]+@sha256:[0-9a-f]+)/gm)].map((m) => m[1] ?? m[2]).filter((r) => !UNLOCKED.test(r));
    expect(new Set(used)).toEqual(new Set(wanted));
  });

  it('compat.yaml читается', () => {
    const rel = manifest().compatibility;
    if (rel) expect(Array.isArray((parse(readFileSync(join(dir, rel), 'utf8')) as { verified?: unknown }).verified)).toBe(true);
  });
});

describe('demo-page рядом с модулями проекта', () => {
  const topology = (): Topology => ({
    ...emptyTopology(['198.51.100.7']),
    servers: [{ id: 'main', address: '203.0.113.11', roles: ['controller', 'ingress', 'page'], ingress: 'nginx' }],
    modules: { 'demo-page': { config: { title: 'Демо Orbit', page_password: { $secret: 'set', rev: 1 } } }, 'ingress-nginx': { config: { cert_mode: 'custom' } } },
    domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com', demo: 'demo.example.com' },
  });

  it('топология валидна; секрет только ссылкой на Variable; golden', () => {
    expect(validateTopology(topology(), registry)).toEqual([]);
    const st = renderTopology(topology(), registry).servers.main.stacks.find((s) => s.module === 'demo-page')!;
    expect(st.secrets).toEqual(['DEMO_PAGE_PAGE_PASSWORD']);
    expect(st.environment).toContain('PAGE_PASSWORD=[[DEMO_PAGE_PAGE_PASSWORD]]');
    const files = Object.fromEntries(st.files.map((f) => [`main/${st.name}/${f.path}`, f.contents]));
    files[`main/${st.name}/_environment`] = `${st.environment}\n`;
    expectGolden(join(root, 'examples/modules/demo-page/test/golden'), files);
  });

  it('проверка Gatus на /health', () => {
    const r = renderChecks(topology(), registry);
    expect(r.errors).toEqual([]);
    expect(r.checks.find((c) => c.id === 'https.main.demo-page')?.endpoint.url).toBe('https://demo.example.com/health');
  });

  it('без пароля топология не проходит проверку', () => {
    const t = topology();
    delete t.modules['demo-page'].config!.page_password;
    expect(validateTopology(t, registry).map((i) => i.path)).toContain('modules.demo-page.config.page_password');
  });
});
