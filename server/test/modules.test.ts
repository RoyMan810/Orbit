// Общий тест контракта модулей (ADR 0009, A17): каждый каталог modules/* и examples/modules/*.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { openDb } from '../src/db/index.ts';
import { KomodoError } from '../src/komodo/client.ts';
import { buildPlan } from '../src/plan/plan.ts';
import { renderChecks } from '../src/monitoring/checks.ts';
import { loadModules } from '../src/modules/registry.ts';
import { renderTopology } from '../src/render/render.ts';
import { emptyTopology, storedTopology, type Topology } from '../src/topology/types.ts';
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

/** Образы вне images.lock: acme.sh меняется только релизом Orbit (ingress-nginx); образы Orbit (проба, бэкап) берутся из orbit_images через helper orbit_image. */
const UNLOCKED = /^(ghcr\.io\/acmesh-official\/acme\.sh:|\{\{orbit_image )/;
/** Все образы в тексте: значения `image:` как есть (в том числе с {{…}}) и ссылки с digest в командах. */
const imageRefs = (text: string) =>
  [...text.matchAll(/^\s*image:[ \t]*['"]?(.*?)['"]?[ \t]*\r?$|([\w./-]+:[\w.-]+@sha256:[0-9a-f]+)/gm)].map((m) => m[1] ?? m[2]).filter((r) => !UNLOCKED.test(r));
type Lock = { image: string; tag: string; digest: string; role: string };
const readLock = (dir: string, rel: string | undefined) => (rel ? (parse(readFileSync(join(dir, rel), 'utf8')) as { images: Lock[] }).images : []);
const ref = (i: Lock) => `${i.image}:${i.tag}@${i.digest}`;
/** Полные имена томов из верхнего блока volumes шаблона compose, как их создаёт Docker Compose. */
function composeVolumes(template: string, project: string): string[] {
  const block = /^volumes:\n((?:(?:[ \t#{].*)?\n)*)/m.exec(template.replaceAll('\r\n', '\n'))?.[1] ?? '';
  const defs = (parse(block.replace(/^\s*\{\{.*\}\}\s*$/gm, '')) ?? {}) as Record<string, { name?: string; external?: boolean } | null>;
  return Object.entries(defs).map(([key, v]) => v?.name ?? (v?.external ? key : `${project}_${key}`));
}

describe.each(dirs)('модуль $name', ({ name, dir }) => {
  const manifest = () => registry.get(name)!;

  it('загружается', () => expect(manifest()).toBeDefined());

  it('строки образов в шаблонах соответствуют images.lock', () => {
    const templates = join(dir, 'templates');
    const text = [join(dir, 'module.yaml'), ...(existsSync(templates) ? readdirSync(templates, { recursive: true, encoding: 'utf8' }).map((f) => join(templates, f)) : [])]
      .filter((f) => /\.(hbs|yaml|sh)$/.test(f))
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    const lock = readLock(dir, manifest().images);
    for (const i of lock) {
      expect(i.digest, i.image).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(Object.keys(manifest().roles)).toContain(i.role);
    }
    expect(new Set(imageRefs(text))).toEqual(new Set(lock.map(ref)));
  });

  it('role в images.lock та, в чьих шаблонах образ', () => {
    const lock = readLock(dir, manifest().images);
    for (const [rn, role] of Object.entries(manifest().roles)) {
      const s = role.stack;
      const text = [// Dockerfile (проба): базовые образы сборки в images.lock не входят
        ...(s?.files.map((f) => f.template).filter((f) => !f.endsWith('Dockerfile')) ?? []), ...(s?.env_template ? [s.env_template] : [])].map((f) => readFileSync(join(dir, f), 'utf8'));
      const used = imageRefs([...text, s?.pre_deploy ?? '', s?.post_deploy ?? ''].join('\n'));
      expect(new Set(used), rn).toEqual(new Set(lock.filter((i) => i.role === rn).map(ref)));
    }
  });

  it('тома data и backup объявлены в compose роли', () => {
    for (const [rn, role] of Object.entries(manifest().roles)) {
      const named = [...(role.data?.volumes ?? []), ...(role.backup?.volumes ?? [])];
      if (!named.length) continue;
      const file = role.stack!.files.find((f) => f.compose) ?? role.stack!.files[0];
      const declared = composeVolumes(readFileSync(join(dir, file.template), 'utf8'), role.stack!.project_name);
      for (const v of named) expect(declared, `${rn}: том ${v}`).toContain(v);
    }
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

  it('сохранение с паролем: в SQLite маркер; план не просит лишних секретов', async () => {
    const createVariable = vi.fn().mockResolvedValue({});
    const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
    const client = { createVariable, getVariable: vi.fn().mockRejectedValue(new KomodoError('/read', 500, 'no variable found with given name')) };
    const db = openDb(':memory:');
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test' }), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir: all, adminAllow: ['198.51.100.7'] };
    const app = await buildApp(config, db, komodo as never, () => client as never);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
    const payload = topology();
    payload.modules['demo-page'].config!.page_password = 'demo-PASSWORD-1';
    const r = await app.inject({ method: 'PUT', url: '/api/draft', payload, headers: { cookie: `orbit_session=${login.cookies[0].value}` } });
    expect(r.statusCode).toBe(200);
    expect(createVariable).toHaveBeenCalledWith({ name: 'DEMO_PAGE_PAGE_PASSWORD', value: 'demo-PASSWORD-1', is_secret: true });
    const saved = storedTopology(db, 'topology')!;
    expect(saved.modules['demo-page'].config!.page_password).toEqual({ $secret: 'set', rev: expect.any(Number) });
    expect(JSON.stringify(db.prepare('SELECT body FROM drafts').all())).not.toContain('demo-PASSWORD-1');
    const plan = buildPlan({ topology: saved, applied: null, registry, komodo: { stacks: {}, variables: ['DEMO_PAGE_PAGE_PASSWORD'] } });
    expect(plan.steps.filter((s) => s.kind === 'variable.create' && s.id.includes('DEMO_PAGE'))).toEqual([]);
    expect(plan.steps.filter((s) => s.kind === 'hook' && s.data?.module === 'demo-page')).toEqual([]);
    expect(plan.steps.some((s) => s.kind === 'stack.create' && s.id.includes('main-page'))).toBe(true);
    expect(JSON.stringify(plan)).not.toContain('demo-PASSWORD-1');
    await app.close();
  });

  it('пароль с двоеточием не принимается: nginx обрезал бы его в htpasswd', () => {
    const t = topology();
    t.modules['demo-page'].config!.page_password = 'abcdefgh:1';
    expect(validateTopology(t, registry).map((i) => i.path)).toContain('modules.demo-page.config.page_password');
  });

  it('без пароля топология не проходит проверку', () => {
    const t = topology();
    delete t.modules['demo-page'].config!.page_password;
    expect(validateTopology(t, registry).map((i) => i.path)).toContain('modules.demo-page.config.page_password');
  });
});
