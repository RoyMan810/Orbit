import { describe, expect, it } from 'vitest';
import { fixtureRegistry, singleServer, twoServers } from '../../test/topology-fixtures.ts';
import { appliedAfter, buildPlan } from './plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';

const plan = (t = singleServer()) => {
  const registry = fixtureRegistry();
  registry.get('ingress-test')!.roles.ingress.restart_dangerous = true;
  return buildPlan({ topology: t, applied: null, registry, komodo: { stacks: {}, variables: [] } });
};

describe('захват контроллера', () => {
  it('первый deploy ingress на сервере контроллера опасный', () => {
    const d = plan().steps.find((s) => s.id === 'main-ingress:stack.deploy')!;
    expect(d.dangerous).toBe(true);
    expect(d.summary).toContain('захват');
  });
  it('после первого деплоя ingress контроллера перезагружается: compose up его не пересоздаёт; на другом сервере не нужно', () => {
    const ids = plan(twoServers()).steps.map((s) => s.id);
    expect(ids.indexOf('main-ingress:reload')).toBeGreaterThan(ids.indexOf('main-ingress:stack.deploy'));
    expect(ids).not.toContain('sub-ingress:reload');
  });
  it('ingress на другом сервере: первый запуск не опасен', () => {
    const d = plan(twoServers()).steps.find((s) => s.id === 'sub-ingress:stack.deploy')!;
    expect(d.dangerous).toBe(false);
  });
});

describe('ingress: прошлый запуск или перезагрузка не завершились', () => {
  // проект поднят установщиком: файлы уже записаны, Komodo стек не деплоил
  const again = (unfinished: string[]) => {
    const steps = plan().steps.filter((s) => s.stack === 'main-ingress');
    const files = steps.filter((s) => s.kind === 'file.write').map((s) => ({ path: s.data!.path as string, contents: s.data!.contents as string }));
    const stack = { config: steps.find((s) => s.kind === 'stack.create')!.data!.config as never, info: { remote_contents: files, deployed_contents: null }, running: true };
    return buildPlan({ topology: singleServer(), applied: null, registry: fixtureRegistry(), unfinished, komodo: { stacks: { 'main-ingress': stack }, variables: [] } }).steps.filter((s) => s.stack === 'main-ingress');
  };
  it('повтор снова развёртывает и перезагружает, хотя файлы совпадают', () => {
    const steps = again(['main-ingress']);
    expect(steps.map((s) => s.kind)).toEqual(['stack.deploy', 'reload']);
    expect(steps[0]).toMatchObject({ dangerous: false, data: { force: true }, summary: expect.stringContaining('прошлый запуск не завершился') });
  });
  it('первый запуск стека сорвался, часть служб работает: план снова развёртывает', () => {
    const own = plan().steps.filter((s) => s.stack === 'main-test-panel');
    const files = own.filter((s) => s.kind === 'file.write').map((s) => ({ path: s.data!.path as string, contents: s.data!.contents as string }));
    const stack = { config: own.find((s) => s.kind === 'stack.create')!.data!.config as never, info: { remote_contents: files, deployed_contents: null }, running: true };
    const kinds = (unfinished: string[]) => buildPlan({ topology: singleServer(), applied: null, registry: fixtureRegistry(), unfinished, komodo: { stacks: { 'main-test-panel': stack }, variables: [] } }).steps.filter((s) => s.stack === 'main-test-panel').map((s) => s.kind);
    expect(kinds([])).not.toContain('stack.deploy');
    expect(kinds(['main-test-panel'])).toContain('stack.deploy');
  });
  it('без незавершённого запуска план ingress пуст', () => {
    expect(again([])).toEqual([]);
  });
});

describe('порядок ingress и хуков', () => {
  it('wire/health ролей сервера идут после шагов ingress этого сервера', () => {
    const ids = plan().steps.map((s) => s.id);
    const ingressLast = Math.max(...ids.map((id, i) => (id.startsWith('main-ingress:') && !id.includes(':hook:') ? i : -1)));
    const late = ids.map((id, i) => (/:hook:(wire|health)$/.test(id) && !id.startsWith('main-ingress') ? i : -1)).filter((i) => i >= 0);
    expect(late.length).toBeGreaterThan(0);
    for (const i of late) expect(i).toBeGreaterThan(ingressLast);
  });
});

describe('стек частичного применения', () => {
  it('сервер, уже убранный из топологии, показан по имени стека, а не id Komodo', () => {
    const registry = fixtureRegistry();
    const stack = { config: { server_id: 'k123' } } as never;
    const p = buildPlan({ topology: singleServer(), applied: null, registry, orbitStacks: ['gone-ingress'], komodo: { stacks: { 'gone-ingress': stack }, variables: [] } });
    expect(p.steps.find((s) => s.id === 'gone-ingress:stack.remove')!.server).toBe('gone');
  });
});

describe('секреты от администратора (writeOnly)', () => {
  const topo = (rev: number | null) => {
    const t = singleServer();
    t.servers[0].roles.push('test-secret');
    t.modules['test-secret'] = { config: { certs: { 'panel.example.com': { key: { $secret: 'set', rev: 1 } } }, ...(rev === null ? {} : { bot_token: { $secret: 'set', rev } }) } };
    return t;
  };
  const make = (draft: ReturnType<typeof topo>, applied: ReturnType<typeof topo> | null, exists = true) => {
    const registry = fixtureRegistry();
    const first = buildPlan({ topology: draft, applied: null, registry, komodo: { stacks: {}, variables: [] } });
    // стек уже развёрнут: берём его желаемую конфигурацию и файлы из шагов первого плана
    const create = first.steps.find((s) => s.id === 'main-test-secret:stack.create')!;
    const file = first.steps.find((s) => s.id === 'main-test-secret:file.write:docker-compose.yml')!;
    const stack = {
      config: create.data!.config as never,
      info: { remote_contents: [{ path: 'docker-compose.yml', contents: file.data!.contents as string }], deployed_contents: [{ path: 'docker-compose.yml', contents: file.data!.contents as string }] },
      running: true,
    };
    const variables = ['TEST_SECRET_BOT_TOKEN', 'TEST_SECRET_API_KEY', 'TEST_SECRET_CERTS_PANEL_EXAMPLE_COM_KEY'];
    return buildPlan({ topology: draft, applied, registry, komodo: { stacks: exists ? { 'main-test-secret': stack } : {}, variables } });
  };
  const deploy = (p: ReturnType<typeof make>) => p.steps.find((s) => s.id === 'main-test-secret:stack.deploy');

  it('смена rev даёт принудительный деплой с пометкой «перезапуск», опасный для restart_dangerous', () => {
    const d = deploy(make(topo(2), topo(1)))!;
    expect(d.summary).toContain('перезапуск: сменился секрет BOT_TOKEN');
    expect(d.dangerous).toBe(true);
    expect(d.restarts).toEqual(['main-test-secret']);
    expect(d.data).toEqual({ force: true });
  });
  it('модуль ещё не применён успешно (стек остался от прерванного применения): не «смена секрета»', () => {
    const d = deploy(make(topo(2), null));
    expect(d?.summary ?? '').not.toContain('сменился секрет');
  });
  it('rev не менялся: деплоя нет', () => {
    expect(deploy(make(topo(1), topo(1)))).toBeUndefined();
  });
  it('секрет задан впервые на живом стеке: перезапуск', () => {
    expect(deploy(make(topo(3), topo(null)))).toBeDefined();
  });
  it('variable.create и install не планируются для writeOnly, для обычного секрета планируются', () => {
    const p = make(topo(1), null, false);
    const ids = p.steps.map((s) => s.id);
    expect(ids).not.toContain('main-test-secret:variable.create:TEST_SECRET_BOT_TOKEN');
    const registry = fixtureRegistry();
    const noVars = buildPlan({ topology: topo(1), applied: null, registry, komodo: { stacks: {}, variables: [] } });
    const created = noVars.steps.filter((s) => s.kind === 'variable.create').map((s) => s.data!.name);
    expect(created).toContain('TEST_SECRET_API_KEY');
    expect(created).not.toContain('TEST_SECRET_BOT_TOKEN');
    expect(created).not.toContain('TEST_SECRET_CERTS_PANEL_EXAMPLE_COM_KEY');
  });
});

describe('параметры роли, которые читает только хук', () => {
  const topo = (profile: string) => {
    const t = singleServer();
    t.servers[0].roles.push('dummy-web');
    t.servers[0].role_config = { 'dummy-web': { config_profile: profile } };
    t.modules['test-dummy'] = { config: { title: 't', region: 'eu' } };
    t.domains.dummy = 'dummy.example.com';
    return t;
  };
  const make = (draft: ReturnType<typeof topo>, applied: ReturnType<typeof topo>) => {
    const registry = fixtureRegistry();
    const first = buildPlan({ topology: draft, applied: null, registry, komodo: { stacks: {}, variables: [] } });
    const create = first.steps.find((s) => s.id === 'main-dummy-web:stack.create')!;
    const info = { remote_contents: [] as { path: string; contents: string }[], deployed_contents: [] as { path: string; contents: string }[] };
    for (const f of first.steps.filter((s) => s.id.startsWith('main-dummy-web:file.write:'))) {
      const c = { path: f.id.split('file.write:')[1], contents: f.data!.contents as string };
      info.remote_contents.push(c);
      info.deployed_contents.push(c);
    }
    const stack = { config: create.data!.config as never, info, running: true };
    return buildPlan({ topology: draft, applied, registry, komodo: { stacks: { 'main-dummy-web': stack }, variables: ['TEST_DUMMY_DUMMY_TOKEN'] } }).steps.map((s) => s.id);
  };
  it('смена role_config даёт wire и health без перезапуска стека', () => {
    const ids = make(topo('b'), topo('a'));
    expect(ids).toContain('main-dummy-web:hook:wire');
    expect(ids).toContain('main-dummy-web:hook:health');
    expect(ids.filter((id) => id.startsWith('main-dummy-web:') && !id.includes(':hook:'))).toEqual([]);
  });
  it('без изменений план роли пуст', () => {
    expect(make(topo('a'), topo('a')).filter((id) => id.startsWith('main-dummy-web:'))).toEqual([]);
  });
});

describe('шаг topology.save: правка без стеков и файлов', () => {
  const base = { ...emptyTopology(['198.51.100.7']), domains: { controller: 'orbit.example.com' } };
  const build = (topology: Topology, applied: Topology | null) => buildPlan({ topology, applied, registry: fixtureRegistry(), komodo: { stacks: {}, variables: [] } });
  const ids = (p: { steps: { kind: string }[] }) => p.steps.map((s) => s.kind);

  it('auto_update и backups.schedule дают один шаг с путями и diff; hash стабилен', () => {
    const draft = { ...base, modules: { remnawave: { auto_update: true } }, backups: { schedule: '0 3 * * *' } } as Topology;
    const p = build(draft, base);
    expect(ids(p)).toEqual(['topology.save']);
    expect(p.steps[0]).toMatchObject({ dangerous: false, summary: 'Сохранить настройки Orbit: backups.schedule, modules.remnawave.auto_update' });
    expect(p.steps[0].diff).toContain('+      "auto_update": true');
    expect(build(structuredClone(draft), structuredClone(base)).hash).toBe(p.hash);
  });

  it('первое применение (applied = null) тоже сохраняет; после применения план пуст', () => {
    const draft = { ...base, backups: { schedule: '0 3 * * *' } } as Topology;
    expect(ids(build(draft, null))).toEqual(['topology.save']);
    expect(build(draft, draft).steps).toEqual([]);
    expect(build(emptyTopology(), null).steps).toEqual([]);
  });
});

describe('недоступный сервер', () => {
  it('шаги сервера не в состоянии Ok пропущены с предупреждением, остальные остаются', () => {
    const registry = fixtureRegistry();
    const full = buildPlan({ topology: twoServers(), applied: null, registry, komodo: { stacks: {}, variables: [] } });
    const p = buildPlan({ topology: twoServers(), applied: null, registry, unreachable: { sub: 'NotOk' }, komodo: { stacks: {}, variables: [] } });
    expect(full.steps.some((s) => s.server === 'sub')).toBe(true);
    expect(p.steps.some((s) => s.server === 'sub')).toBe(false);
    expect(p.steps.length).toBe(full.steps.filter((s) => s.server !== 'sub').length);
    expect(p.warnings?.join(' ')).toContain('Сервер sub недоступен (NotOk)');
    expect(p.hash).not.toBe(full.hash);
  });
  it('правка настроек сохраняется, хотя у недоступного сервера висят шаги; повторно не предлагается', () => {
    const registry = fixtureRegistry();
    const applied = twoServers();
    applied.servers = [{ ...applied.servers[1], roles: ['ingress'] }]; // только sub: шаги есть лишь у него
    const draft = { ...structuredClone(applied), backups: { schedule: '0 3 * * *' } };
    const build = (a: Topology) => buildPlan({ topology: draft, applied: a, registry, unreachable: { sub: 'NotOk' }, komodo: { stacks: {}, variables: [] } });
    const p = build(applied);
    expect(p.steps.map((s) => s.summary)).toEqual(['Сохранить настройки Orbit: backups.schedule']);
    expect(build(appliedAfter(draft, applied, p.skipped_servers!, registry)).steps).toEqual([]);
  });
});

describe('правка настроек вместе с другими шагами', () => {
  it('видна в плане и меняет хеш', () => {
    const registry = fixtureRegistry();
    const build = (daily: number) => buildPlan({ topology: { ...twoServers(), backups: { retention: { daily } } }, applied: { ...twoServers(), backups: { retention: { daily: 7 } } }, registry, komodo: { stacks: {}, variables: [] } });
    const [same, changed] = [build(7), build(1)];
    expect(changed.steps).toEqual(same.steps);
    expect(changed.hash).not.toBe(same.hash);
    expect(changed.warnings?.join()).toContain('backups.retention.daily');
    expect(same.warnings?.join() ?? '').not.toContain('backups');
  });
});

describe('applied после применения с пропущенным сервером', () => {
  const stack = { config: { server_id: 'k1' } } as never;
  it('удалённая с недоступного сервера роль возвращается в план, когда сервер ответил', () => {
    const registry = fixtureRegistry();
    const before = twoServers();
    const draft = twoServers();
    draft.servers[1].roles = ['ingress'];
    draft.servers[1].role_config = { 'test-sub': { x: 1 } };
    const komodo = { stacks: { 'sub-test-sub': stack }, variables: [] };
    const first = buildPlan({ topology: draft, applied: before, registry, unreachable: { sub: 'NotOk' }, komodo });
    expect(first.skipped_servers).toEqual(['sub']);
    const next = appliedAfter(draft, before, first.skipped_servers!, registry);
    expect(next.servers.find((x) => x.id === 'sub')).toEqual(before.servers[1]);
    const again = buildPlan({ topology: draft, applied: next, registry, orbitStacks: ['sub-test-sub'], komodo });
    expect(again.steps.some((s) => s.id === 'sub-test-sub:stack.remove')).toBe(true);
    // модуль убран из черновика вместе с ролью: его параметры нужны рендеру прежней роли, иначе план не строится
    const noModule = structuredClone(draft);
    const owner = registry.roleOwner('test-sub')!.module.id;
    before.modules[owner] = { config: { keep: 1 } } as never;
    delete noModule.modules[owner];
    expect(appliedAfter(noModule, before, ['sub'], registry).modules[owner]).toEqual({ config: { keep: 1 } });
    expect(appliedAfter(draft, null, ['sub'], registry).servers.map((x) => x.id)).toEqual(['main']);
  });
});
