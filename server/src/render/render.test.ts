import { cpSync, mkdtempSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectGolden } from '../../test/golden.ts';
import { fixtureRegistry, singleServer, topologyFixtures, twoServers } from '../../test/topology-fixtures.ts';
import { loadModules } from '../modules/registry.ts';
import { validateTopology } from '../topology/validate.ts';
import { buildContext, variableName } from './context.ts';
import { RenderError, renderRole, renderTopology } from './render.ts';

const registry = fixtureRegistry();
const file = (t: ReturnType<typeof singleServer>, server: string, role: string, path: string) =>
  renderRole(t, registry, server, role)!.files.find((f) => f.path === path)!.contents;

describe('ссылки на секреты', () => {
  it('[[ИМЯ]] вне stack.secrets стека: ошибка рендера', () => {
    const root = mkdtempSync(join(tmpdir(), 'orbit-undeclared-'));
    cpSync(join(registry.dirOf('test-panel'), '..'), root, { recursive: true });
    const reg = loadModules(root);
    expect(renderRole(singleServer(), reg, 'main', 'test-panel')).not.toBeNull();
    appendFileSync(join(root, 'test-panel/templates/compose.yaml.hbs'), '# [[ORBIT_TELEGRAM_BOT_TOKEN]]\n');
    expect(() => renderRole(singleServer(), reg, 'main', 'test-panel')).toThrow(/ORBIT_TELEGRAM_BOT_TOKEN.*не объявлен/);
  });
});

describe('ingress.sites[].routes', () => {
  it('upstream роли-цели, strip_prefix, длинные пути раньше; без routes пустой массив', () => {
    const t = singleServer();
    t.servers[0].roles.push('test-cabinet', 'test-cabinet-api');
    t.domains.cabinet = 'cabinet.example.com';
    const sites = buildContext(t, registry, 'main', 'ingress').ingress!.sites;
    expect(sites.find((s) => s.role === 'test-cabinet')!.routes).toEqual([
      { path: '/api/v2/', upstream: 'http://127.0.0.1:3021', strip_prefix: false },
      { path: '/api/', upstream: 'http://127.0.0.1:3021', strip_prefix: true },
    ]);
    expect(sites.find((s) => s.role === 'test-panel')!.routes).toEqual([]);
  });
});

describe('golden', () => {
  for (const [name, make] of Object.entries(topologyFixtures)) {
    it(`фикстура ${name}: валидна и совпадает с эталонами`, () => {
      const t = make();
      expect(validateTopology(t, registry)).toEqual([]);
      const state = renderTopology(t, registry);
      for (const m of registry.list()) {
        const files: Record<string, string> = {};
        for (const [sid, { stacks }] of Object.entries(state.servers)) {
          for (const st of stacks.filter((s) => s.module === m.id)) {
            for (const f of st.files) files[`${sid}/${st.name}/${f.path}`] = f.contents;
            files[`${sid}/${st.name}/_environment`] = `${st.environment}\n`;
          }
        }
        expectGolden(join(registry.dirOf(m.id), 'test/golden', name), files);
      }
    });
  }

  it('шаблоны одни, топологии из одного и двух серверов различаются только адресами', () => {
    const t1 = file(singleServer(), 'main', 'test-sub', 'docker-compose.yml');
    const t2 = file(twoServers(), 'sub', 'test-sub', 'docker-compose.yml');
    expect(t1).not.toBe(t2);
    expect(t1.replaceAll('http://127.0.0.1:3000', 'https://panel.example.com')).toBe(t2);
  });
});

describe('render', () => {
  it('variableName даёт UPPER_SNAKE с префиксом модуля', () => {
    expect(variableName('remnawave', 'APP_SECRET')).toBe('REMNAWAVE_APP_SECRET');
    expect(variableName('test-panel', 'X')).toBe('TEST_PANEL_X');
  });

  it('детерминирован', () => {
    expect(renderTopology(twoServers(), registry)).toEqual(renderTopology(twoServers(), registry));
  });

  it('секреты: [[VARIABLE]] в контексте и environment', () => {
    const t = singleServer();
    expect(buildContext(t, registry, 'main', 'test-panel').secrets).toEqual({ APP_SECRET: '[[TEST_PANEL_APP_SECRET]]' });
    const st = renderRole(t, registry, 'main', 'test-panel')!;
    expect(st.environment).toBe('APP_SECRET=[[TEST_PANEL_APP_SECRET]]');
    expect(st.secrets).toEqual(['TEST_PANEL_APP_SECRET']);
    expect(st.name).toBe('main-test-panel');
  });

  it('endpoints: loopback на том же сервере, https-домен на другом', () => {
    const same = buildContext(singleServer(), registry, 'main', 'test-sub').endpoints;
    expect(same['test.api']).toBe('http://127.0.0.1:3000');
    expect(same.roles['test-panel']).toBe('http://127.0.0.1:3000');
    const other = buildContext(twoServers(), registry, 'sub', 'test-sub').endpoints;
    expect(other['test.api']).toBe('https://panel.example.com');
  });

  it('allow только у сайтов контроллера, сайты отсортированы по домену', () => {
    const sites = buildContext(twoServers(), registry, 'main', 'ingress').ingress!.sites;
    expect(sites.map((s) => s.domain)).toEqual(['komodo.example.com', 'orbit.example.com', 'panel.example.com']);
    // адреса серверов только у Orbit: через ноды выходят клиенты VPN
    expect(sites.map((s) => s.allow)).toEqual([['198.51.100.7'], ['198.51.100.7', '203.0.113.11', '203.0.113.12'], null]);
    expect(buildContext(twoServers(), registry, 'sub', 'ingress').ingress!.sites).toHaveLength(1);
  });

  it('strict ловит опечатку в переменной', () => {
    // нет домена panel: strict роняет рендер, а не даёт пустую строку
    const t = singleServer();
    delete t.domains.panel;
    expect(() => renderRole(t, registry, 'main', 'test-panel')).toThrow(RenderError);
    expect(() => renderRole(t, registry, 'main', 'test-panel')).toThrow(/test-panel.*compose\.yaml\.hbs/);
  });
});
