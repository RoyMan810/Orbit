import { describe, expect, it } from 'vitest';
import { adoptRoles, draftDiffers, type ModuleInfo, type ModuleRole, type Topology, type TServer } from './lib.ts';
import { addService, autoChanges, autoRoles, ownsModuleConfig, primaryFields, prunePicked, readoptDiffers, removalLosses, removedServer, removeServer, removeService, restoreAdopted, setAddress, setIngress, unavailable, unusedDomains } from './services.ts';

const r = (name: string, title: string, p: Partial<ModuleRole> = {}): ModuleRole => ({ name, title, optional: false, ...p });
const m = (id: string, title: string, roles: ModuleRole[]): ModuleInfo => ({ id, title, version: '1', roles, config_schema: null });
const site = (domain_key: string) => ({ expose: { port: 1, kind: 'http', domain_key } });
const modules = [
  m('backup', 'Бэкапы', [r('backup', 'Служба бэкапов', { placement: 'has-backup' })]),
  m('ingress-caddy', 'Caddy', [r('ingress', 'Веб-сервер Caddy')]),
  m('ingress-nginx', 'nginx', [r('ingress', 'Веб-сервер nginx')]),
  m('monitoring-gatus', 'Мониторинг Gatus', [r('monitoring', 'Мониторинг Gatus'), r('monitoring-ui', 'Веб-страница Gatus', { requires_role: 'monitoring', ...site('monitoring') })]),
  m('remnawave', 'Remnawave', [
    r('panel', 'Панель Remnawave', { provides: ['remnawave.api'], has_backup: true, ...site('panel') }),
    r('node', 'Нода Remnawave', { requires: ['remnawave.api'] }),
    r('subscription-page', 'Страница подписки', { requires: ['remnawave.api'], ...site('subscription') }),
  ]),
];
const topo = (servers: TServer[], p: Partial<Topology> = {}): Topology => ({ version: 1, servers, modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] }, ...p });
const ctl = (): TServer => ({ id: 'ctl', roles: ['controller', 'ingress', 'monitoring'], ingress: 'nginx' });
const base = () => topo([ctl(), { id: 'n1', roles: [] }], { modules: { 'ingress-nginx': { config: { email: 'a@b.c' } }, 'monitoring-gatus': { config: {} } } });
const srv = (t: Topology, id: string) => t.servers.find((s) => s.id === id)!;
const add = (t: Topology, role: string, id = 'n1') => addService(t, modules, id, role);
const remove = (t: Topology, role: string, id = 'n1') => removeService(t, modules, id, role);

it('unusedDomains: домены, которых не требует ни один сервис; домены контроллера не лишние', () => {
  const t = { ...base(), domains: { controller: 'o.example.com', komodo: 'k.example.com', panel: 'p.example.com', old: 'x.example.com' } };
  expect(unusedDomains(t, modules)).toEqual(['panel', 'old']);
  expect(unusedDomains(add(t, 'panel'), modules)).toEqual(['old']);
  expect(unusedDomains({ ...t, servers: [] }, modules)).toEqual(['controller', 'komodo', 'panel', 'old']);
});

describe('addService', () => {
  it('роль с сайтом без ingress: роль ingress, тип nginx, модуль ingress-nginx', () => {
    const t = add(topo([{ id: 'n1', roles: [] }]), 'subscription-page');
    expect(srv(t, 'n1')).toEqual({ id: 'n1', roles: ['ingress', 'subscription-page'], ingress: 'nginx' });
    expect(Object.keys(t.modules).sort()).toEqual(['ingress-nginx', 'remnawave']);
  });
  it.each([['caddy', { config: { acme_email: 'a@b.c' } }], ['caddy', { auto_update: true }], ['nginx', { auto_update: true }]])('убрали последний сайт и добавили снова: веб-сервер прежний (%s, %o)', (type, params) => {
    const t = topo([{ id: 'n1', roles: ['panel', 'node', 'ingress'], ingress: type }], { modules: { [`ingress-${type}`]: params, remnawave: {}, backup: {} } });
    const off = remove(t, 'panel');
    expect(srv(off, 'n1').ingress).toBeUndefined();
    const back = addService(off, modules, 'n1', 'panel', t);
    expect(back.modules).toEqual(t.modules);
    expect(draftDiffers(back, t)).toBe(false);
  });
  it('в применённом чужой веб-сервер, а принятых установок уже нет: ставится nginx', () => {
    const t = topo([{ id: 'n1', roles: ['panel'], ingress: 'external' }]);
    expect(srv(addService(topo([{ id: 'n1', roles: [] }]), modules, 'n1', 'panel', t), 'n1').ingress).toBe('nginx');
  });
  it('внешний ingress и caddy не меняются', () => {
    const ext = add(topo([{ id: 'n1', roles: [], ingress: 'external' }]), 'panel');
    expect(srv(ext, 'n1')).toEqual({ id: 'n1', roles: ['panel'], ingress: 'external' });
    expect(ext.modules['ingress-nginx']).toBeUndefined();
    const caddy = add(topo([{ id: 'n1', roles: [], ingress: 'caddy' }]), 'panel');
    expect(srv(caddy, 'n1')).toEqual({ id: 'n1', roles: ['ingress', 'panel'], ingress: 'caddy' });
    expect(Object.keys(caddy.modules)).toContain('ingress-caddy');
  });
  it('роль без expose ingress не добавляет', () => expect(srv(add(base(), 'node'), 'n1')).toEqual({ id: 'n1', roles: ['node'] }));
  it('роль с данными включает модуль бэкапов', () => {
    expect(add(base(), 'panel').modules.backup).toEqual({});
    expect(add(base(), 'node').modules.backup).toBeUndefined();
  });
  it('мониторинг добавляется на контроллер, второй не появляется', () => {
    const t = add(topo([{ id: 'ctl', roles: ['controller'] }, { id: 'n1', roles: [] }]), 'node');
    expect(srv(t, 'ctl').roles).toEqual(['controller', 'monitoring']);
    expect(t.modules['monitoring-gatus']).toEqual({});
    const has = add(topo([{ id: 'ctl', roles: ['controller'] }, { id: 'n2', roles: ['monitoring'] }]), 'node');
    expect(srv(has, 'ctl').roles).toEqual(['controller']);
  });
  it('сервера ещё нет в черновике: появляется', () => expect(srv(add(base(), 'node', 'n2'), 'n2').roles).toEqual(['node']));
  it('повтор ничего не меняет, вход не мутируется', () => {
    const t = base();
    const once = add(t, 'panel');
    expect(add(once, 'panel')).toEqual(once);
    expect(t).toEqual(base());
  });
  it('порядок выбора ролей не меняет итог', () => {
    const one = add(add(base(), 'panel'), 'subscription-page');
    expect(add(add(base(), 'subscription-page'), 'panel')).toEqual(one);
  });
});

describe('removeService', () => {
  it('убирает добавленное, кроме бэкапов', () => {
    const t = base();
    expect(remove(add(t, 'panel'), 'panel')).toEqual({ ...t, modules: { ...t.modules, backup: {} } });
    expect(remove(add(t, 'subscription-page'), 'subscription-page')).toEqual(t);
    expect(t).toEqual(base());
  });
  it('роли нет на сервере: черновик не трогается', () => {
    const t = base();
    expect(remove(t, 'panel')).toBe(t);
  });
  it('последняя роль модуля: модуль, параметры роли и домен уходят', () => {
    let t = add(add(base(), 'panel'), 'subscription-page');
    t = { ...t, domains: { panel: 'p.x', subscription: 's.x' }, modules: { ...t.modules, remnawave: { config: { a: 1 } } } };
    srv(t, 'n1').role_config = { panel: { k: 1 } };
    const one = remove(t, 'panel');
    expect(one.modules.remnawave).toEqual({ config: { a: 1 } });
    expect(one.domains).toEqual({ subscription: 's.x' });
    expect(srv(one, 'n1').role_config).toEqual({});
    const none = remove(one, 'subscription-page');
    expect(none.modules.remnawave).toBeUndefined();
    expect(none.domains).toEqual({});
  });
  it('модули ingress и мониторинга сохраняют параметры', () => {
    const t = topo([{ id: 'n1', roles: ['ingress', 'monitoring', 'monitoring-ui'], ingress: 'nginx' }], { modules: { 'ingress-nginx': { config: { email: 'a@b.c' } }, 'monitoring-gatus': { config: { x: 1 } } } });
    const none = remove(remove(t, 'monitoring-ui'), 'monitoring');
    expect(none.modules).toEqual(t.modules);
    expect(srv(none, 'n1')).toEqual({ id: 'n1', roles: [] });
  });
  it('ingress уходит только с последним сайтом', () => {
    const two = add(add(base(), 'panel'), 'subscription-page');
    expect(srv(remove(two, 'panel'), 'n1').roles).toContain('ingress');
    expect(srv(remove(remove(two, 'panel'), 'subscription-page'), 'n1')).toEqual({ id: 'n1', roles: [] });
  });
  it('на контроллере ingress остаётся: сайты Orbit тоже сайты', () => {
    const t = base();
    expect(srv(remove(add(t, 'panel', 'ctl'), 'panel', 'ctl'), 'ctl')).toEqual(ctl());
  });
  it('убрали и добавили до применения: совпадает, кроме удалённых с сервисом параметров', () => {
    const t = add(add(base(), 'node'), 'panel');
    expect(add(remove(t, 'panel'), 'panel')).toEqual(t);
    const filled: Topology = { ...t, domains: { panel: 'p.x' }, modules: { ...t.modules, remnawave: { config: { a: 1 } } } };
    // node держит модуль: общие параметры целы, домен потерян
    expect(add(remove(filled, 'panel'), 'panel')).toEqual({ ...filled, domains: {} });
    // последний сервис модуля: потеряны и общие параметры
    expect(add(remove(remove(filled, 'node'), 'panel'), 'panel').modules.remnawave).toEqual({});
  });
});

describe('removeService: зависимые от убранного', () => {
  const withUi = (p: Partial<Topology> = {}) => topo([ctl(), { id: 'n1', roles: ['ingress', 'monitoring', 'monitoring-ui'], ingress: 'nginx' }], { modules: { 'ingress-nginx': { config: {} }, 'monitoring-gatus': { config: {} } }, domains: { monitoring: 'm.x' }, ...p });
  it('вместе с monitoring уходят monitoring-ui, его домен и ingress без сайтов', () => {
    const t = withUi();
    const next = remove(t, 'monitoring');
    expect(srv(next, 'n1')).toEqual({ id: 'n1', roles: [] });
    expect(next.domains).toEqual({});
    expect(srv(next, 'ctl')).toEqual(ctl());
    expect(t).toEqual(withUi());
  });
  it('ingress остаётся, пока есть другой сайт', () => {
    const next = remove(add(withUi(), 'panel'), 'monitoring');
    expect(srv(next, 'n1').roles).toEqual(['ingress', 'panel']);
  });
  it('сервер уходит из точек наблюдения', () => {
    expect(remove(withUi({ monitoring: { points: ['ctl', 'n1'], interval_seconds: 30 } }), 'monitoring').monitoring).toEqual({ points: ['ctl'], interval_seconds: 30 });
    expect(remove(withUi({ monitoring: { points: ['n1'] } }), 'monitoring')).not.toHaveProperty('monitoring');
    expect(remove(withUi(), 'monitoring')).not.toHaveProperty('monitoring');
    expect(remove(withUi({ monitoring: { points: ['n1'] } }), 'monitoring-ui').monitoring).toEqual({ points: ['n1'] });
  });
  it('убрал и вернул monitoring: лишних полей нет', () => {
    const t = base();
    expect(add(remove(t, 'monitoring', 'ctl'), 'monitoring', 'ctl')).toEqual(t);
  });
});

describe('removeService: принятая установка с внешним веб-сервером', () => {
  const adopted = (role: string, project: string) => ({ project, run_directory: `/opt/${project}`, files: [], level: 'observe' as const, roles: { [role]: {} } });
  const ext = (...roles: string[]) => topo([ctl(), { id: 'n1', roles, ingress: 'external', adopted: [adopted('panel', 'rw')] }], { modules: { ...base().modules, remnawave: {} } });
  it('другие сайты остались: сервер получает nginx и его модуль', () => {
    const next = remove({ ...ext('panel', 'subscription-page'), modules: { remnawave: {} } }, 'panel');
    expect(srv(next, 'n1')).toEqual({ id: 'n1', roles: ['ingress', 'subscription-page'], ingress: 'nginx', adopted: [] });
    expect(next.modules['ingress-nginx']).toEqual({});
  });
  it('сайтов не осталось: веб-сервер не нужен', () => {
    expect(srv(remove(ext('panel'), 'panel'), 'n1')).toEqual({ id: 'n1', roles: [], adopted: [] });
    expect(srv(remove(ext('panel', 'node'), 'panel'), 'n1').roles).toEqual(['node']);
  });
  it('другая принятая установка осталась: внешний веб-сервер на месте', () => {
    const t = ext('panel', 'subscription-page');
    srv(t, 'n1').adopted!.push(adopted('subscription-page', 'sub'));
    expect(srv(remove(t, 'panel'), 'n1').ingress).toBe('external');
  });
  it('сервер убирают целиком: лишний модуль веб-сервера не появляется', () => {
    expect(removeServer({ ...ext('panel', 'subscription-page'), servers: ext('panel', 'subscription-page').servers.slice(1), modules: { remnawave: {} } }, modules, 'n1').modules).toEqual({});
  });
});

describe('setIngress', () => {
  it('смена типа: прежний модуль без параметров выключен, с параметрами остаётся', () => {
    const t = add(topo([{ id: 'n1', roles: [] }]), 'panel');
    const caddy = setIngress(t, modules, 'n1', 'caddy');
    expect(srv(caddy, 'n1')).toEqual({ id: 'n1', roles: ['ingress', 'panel'], ingress: 'caddy' });
    expect(Object.keys(caddy.modules).sort()).toEqual(['backup', 'ingress-caddy', 'remnawave']);
    expect(setIngress(caddy, modules, 'n1', 'nginx')).toEqual(t);
    expect(setIngress(base(), modules, 'ctl', 'caddy').modules['ingress-nginx']).toEqual({ config: { email: 'a@b.c' } });
  });
  it('внешний и «не нужен» убирают веб-сервер Orbit', () => {
    const t = add(base(), 'panel');
    expect(srv(setIngress(t, modules, 'n1', 'external'), 'n1')).toEqual({ id: 'n1', roles: ['panel'], ingress: 'external' });
    expect(srv(setIngress(t, modules, 'n1', undefined), 'n1')).toEqual({ id: 'n1', roles: ['panel'] });
  });
});

describe('removalLosses', () => {
  const lost = (t: Topology, role: string, id = 'n1') => removalLosses(t, remove(t, role, id), modules, id, [role]);
  it('сервис, домен, параметры и nginx последнего сайта', () => {
    const t: Topology = { ...add(topo([{ id: 'n1', roles: [] }]), 'panel'), domains: { panel: 'p.x' } };
    srv(t, 'n1').role_config = { panel: { k: 1 } };
    t.modules.remnawave = { config: { a: 1 } };
    expect(lost(t, 'panel')).toEqual(['«Панель Remnawave» и параметры этого сервиса', '«Веб-сервер nginx»: других сайтов на сервере нет', 'Домен p.x', 'Общие параметры «Remnawave»']);
  });
  it('зависимые сервисы и точка наблюдения; домена и параметров нет: о них ни слова', () => {
    const t = topo([ctl(), { id: 'n1', roles: ['ingress', 'monitoring', 'monitoring-ui'], ingress: 'nginx' }], { modules: base().modules, monitoring: { points: ['n1'] } });
    expect(lost(t, 'monitoring')).toEqual(['«Мониторинг Gatus»', '«Веб-страница Gatus»: без «Мониторинг Gatus» не работает', '«Веб-сервер nginx»: других сайтов на сервере нет', 'Проверки с этого сервера']);
  });
});

describe('снять принятую установку и вернуть', () => {
  const entry = (project: string, ...roles: string[]) => ({ project, run_directory: `/opt/${project}`, files: ['c.yml'], level: 'observe' as const, roles: Object.fromEntries(roles.map((x) => [x, { containers: [x] }])) });
  // чужой веб-сервер, принятая панель и страница подписки от Orbit
  const mixed = (): Topology => topo([ctl(), { id: 'n1', roles: ['panel', 'node', 'subscription-page'], ingress: 'external', adopted: [entry('rw', 'panel')], role_config: { panel: { k: 1 } } }],
    { modules: { ...base().modules, 'ingress-nginx': {}, remnawave: { config: { a: 1 } }, backup: {} }, domains: { panel: 'p.x', subscription: 's.x' } });
  const back = (draft: Topology, applied: Topology) => restoreAdopted(draft, applied, modules, 'n1', srv(applied, 'n1').adopted![0]);
  it('смешанный сервер возвращается к применённому: чужой веб-сервер, порядок, параметры, домен', () => {
    const t = mixed();
    const off = remove(t, 'panel');
    expect(srv(off, 'n1')).toMatchObject({ ingress: 'nginx', roles: ['ingress', 'node', 'subscription-page'] });
    expect(back(off, t)).toEqual(t);
    // две установки: порядок записей тоже прежний, чужой веб-сервер держит вторая
    const two = mixed();
    srv(two, 'n1').adopted!.push(entry('nd', 'node'));
    expect(back(remove(two, 'panel'), two)).toEqual(two);
  });
  it.each([['nginx', {}], ['nginx', { config: { acme_email: 'a@b.c' } }], ['nginx', { auto_update: true }], ['caddy', {}], ['caddy', { config: { acme_email: 'a@b.c' } }], ['caddy', { auto_update: true }]])('веб-сервер от Orbit (%s, %o) возвращается с ролью и модулем', (type, params) => {
    const id = `ingress-${type}`;
    const t = topo([ctl(), { id: 'n1', roles: ['ingress', 'panel'], ingress: type, adopted: [entry('rw', 'panel')] }], { modules: { 'monitoring-gatus': {}, 'ingress-nginx': {}, [id]: params, remnawave: {}, backup: {} }, domains: { panel: 'p.x' } });
    const off = remove(t, 'panel');
    expect(srv(off, 'n1')).toEqual({ id: 'n1', roles: [], adopted: [] });
    expect(back(off, t)).toEqual(t);
    // модуль нужен другому серверу, его параметры ещё не применены
    const edited = { config: { acme_email: 'new@b.c' } };
    const shared = { ...off, servers: off.servers.map((s) => (s.id === 'ctl' ? { ...s, ingress: type } : s)), modules: { ...off.modules, [id]: edited } };
    expect(back(shared, t).modules[id]).toEqual(edited);
    expect(srv(back(shared, t), 'n1')).toEqual(srv(t, 'n1'));
  });
  it('модуль веб-сервера, поставленный снятием, уходит; нужный другому серверу остаётся', () => {
    const t = mixed();
    t.servers = [srv(t, 'n1')];
    delete t.modules['ingress-nginx'];
    const off = remove(t, 'panel');
    expect(off.modules['ingress-nginx']).toEqual({});
    expect(back(off, t)).toEqual(t);
    const more = add(off, 'monitoring-ui', 'n2');
    expect(back(more, t).modules['ingress-nginx']).toEqual({});
    expect(srv(back(more, t), 'n2')).toEqual(srv(more, 'n2'));
  });
  it('применён Caddy, в черновике сменён на чужой: снятие ставит nginx, отмена возвращает Caddy', () => {
    const t = mixed();
    Object.assign(srv(t, 'n1'), { ingress: 'caddy', roles: ['ingress', 'panel', 'node', 'subscription-page'] });
    t.modules['ingress-caddy'] = { auto_update: true };
    const off = remove(setIngress(t, modules, 'n1', 'external'), 'panel');
    expect(srv(off, 'n1').ingress).toBe('nginx');
    expect(back(off, t)).toEqual(t);
  });
  it('правки до снятия целы: другой веб-сервер и новый сервис', () => {
    const t = mixed();
    const caddy = setIngress(remove(t, 'panel'), modules, 'n1', 'caddy');
    expect(srv(back(caddy, t), 'n1').ingress).toBe('caddy');
    const less = remove(remove(t, 'subscription-page'), 'panel');
    expect(srv(back(less, t), 'n1')).toMatchObject({ roles: ['panel', 'node'], ingress: 'external' });
  });
  it('потери называются по всем сервисам установки', () => {
    const t = mixed();
    const off = remove(remove(t, 'panel'), 'node');
    expect(removalLosses(t, off, modules, 'n1', ['panel', 'node'])).toEqual(['«Панель Remnawave» и параметры этого сервиса', '«Нода Remnawave»', 'Домен p.x']);
    expect(autoChanges(t, off, modules, [])).toEqual(['Добавит «Веб-сервер nginx» на сервере n1']);
  });
  it('снятие отметки «Принять» спрашивает, только когда новая отметка не вернёт то же самое', () => {
    const what = { entry: entry('rw', 'panel') };
    const found = { panel: ['p.x'] };
    const take = (t: Topology) => adoptRoles(t, modules, 'n1', what, found);
    const loses = (t: Topology) => readoptDiffers(t, take(remove(t, 'panel')), 'n1');
    const t = take(topo([{ id: 'n1', roles: [] }]));
    expect(loses(t)).toBe(false);
    // вторая отметка меняет только порядок
    expect(loses(adoptRoles(t, modules, 'n1', { entry: entry('nd', 'node') }, {}))).toBe(false);
    expect(loses({ ...t, domains: { panel: 'other.x' } })).toBe(true);
    expect(loses({ ...t, servers: [{ ...srv(t, 'n1'), role_config: { panel: { k: 1 } } }] })).toBe(true);
    expect(loses(add(t, 'subscription-page'))).toBe(true);
  });
});

describe('autoRoles', () => {
  it('бэкап там, где есть данные или Orbit; модуль выключен: ничего', () => {
    const t = add(base(), 'panel');
    expect(autoRoles(t, modules, 'n1')).toEqual(['backup']);
    expect(autoRoles(t, modules, 'ctl')).toEqual(['backup']);
    expect(autoRoles(base(), modules, 'ctl')).toEqual([]);
    expect(autoRoles(add(t, 'node', 'n2'), modules, 'n2')).toEqual([]);
  });
});

describe('prunePicked', () => {
  it('сняли нужный сервис: зависимые выборы тоже снимаются', () => {
    expect(prunePicked(base(), modules, 'n1', ['subscription-page', 'panel'])).toEqual(['subscription-page', 'panel']);
    expect(prunePicked(base(), modules, 'n1', ['subscription-page', 'node'])).toEqual([]);
  });
});

describe('removedServer: кого убирает черновик', () => {
  const applied = topo([ctl(), { id: 'n1', roles: ['node'] }, { id: 'n2', roles: [] }], { modules: { remnawave: {}, 'ingress-nginx': {} } });
  const of = (draft: Topology, asked: (string | undefined)[], now: Topology | null = applied) => removedServer(draft, now, modules, asked);
  it('имя даёт только тот, кто убирает: откат или импорт к состоянию без сервера его не отключает', () => {
    const draft = removeServer(applied, modules, 'n1');
    expect(of(draft, [undefined, 'n1'])).toBe('n1');
    expect(of(draft, [undefined])).toBeUndefined();
    expect(of(draft, ['n2'])).toBeUndefined();
  });
  it('порядок сервисов у соседа не мешает узнать удаление, как и на сервере', () => {
    const draft = removeServer(applied, modules, 'n1');
    draft.servers = draft.servers.map((s) => ({ ...s, roles: s.roles.toReversed() }));
    expect(of(draft, ['n1'])).toBe('n1');
  });
  it('сервер снова в черновике, есть другие правки, убраны двое: никого', () => {
    const draft = removeServer(applied, modules, 'n1');
    expect(of(applied, ['n1'])).toBeUndefined();
    expect(of({ ...draft, domains: { x: 'a.example.com' } }, ['n1'])).toBeUndefined();
    expect(of(removeServer(draft, modules, 'n2'), ['n1'])).toBeUndefined();
    expect(of(draft, ['n1'], null)).toBeUndefined();
  });
  it('сервера нет и в применённом, остались его сервисы: имя даёт тот, кто убирает', () => {
    const draft = removeServer(applied, modules, 'n1');
    expect(of(draft, ['n1'], draft)).toBe('n1');
  });
});

describe('removeServer', () => {
  const link = (id: string, from: string, to: string) => ({ id, kind: 'cascade', from, to, outbound: 'vless', bridge_port: 1, expected_exit_ip: '203.0.113.1' }) as Topology['links'][number];
  const drop = (t: Topology, id = 'n1') => removeServer(t, modules, id);
  it('уходят сервер, его файрвол, точка, каскады, домены и модули без ролей; соседи целы', () => {
    const before = topo([ctl(), { id: 'n1', roles: [] }, { id: 'n2', roles: ['node'] }], {
      modules: { 'ingress-nginx': { config: {} }, 'monitoring-gatus': { config: {} }, remnawave: { config: { a: 1 } } }, domains: { controller: 'o.x' },
      firewall: { admin_allow_from: [], per_server: { n2: { manage: false } } }, monitoring: { points: ['ctl'], interval_seconds: 30 }, links: [link('l2', 'n2', 'ctl')],
    });
    const t: Topology = { ...add(before, 'subscription-page'), domains: { controller: 'o.x', subscription: 's.x' }, links: [link('l1', 'n1', 'n2'), link('l2', 'n2', 'ctl'), link('l3', 'n2', 'n1')],
      firewall: { admin_allow_from: [], per_server: { n1: { manage: true }, n2: { manage: false } } }, monitoring: { points: ['ctl', 'n1'], interval_seconds: 30 } };
    const copy = structuredClone(t);
    expect(drop(t)).toEqual({ ...before, servers: before.servers.filter((s) => s.id !== 'n1') });
    expect(t).toEqual(copy);
  });
  it('последний сервис модуля: модуль уходит вместе с параметрами, Caddy без параметров тоже', () => {
    const t = add(topo([ctl(), { id: 'n1', roles: [], ingress: 'caddy' }], { modules: base().modules }), 'subscription-page');
    expect(Object.keys(t.modules)).toContain('ingress-caddy');
    expect(drop({ ...t, domains: { subscription: 's.x' } })).toEqual(topo([ctl()], { modules: base().modules }));
  });
  it('один ingress без сайтов: чужой выключенный тип не трогается', () => {
    const t = topo([ctl(), { id: 'n1', roles: ['ingress'], ingress: 'nginx' }], { modules: { ...base().modules, 'ingress-caddy': {} } });
    expect(drop(t)).toEqual({ ...t, servers: [ctl()] });
  });
  it('сервера нет в черновике: ничего не меняется; лишних разделов не появляется', () => {
    const t = base();
    expect(drop(t, 'zz')).toBe(t);
    expect(drop(t)).toEqual({ ...t, servers: [ctl()] });
  });
});

describe('autoChanges', () => {
  it('всё, кроме выбранного; имя сервера только у чужого', () => {
    const t = topo([{ id: 'ctl', roles: ['controller'] }, { id: 'n1', roles: [] }]);
    expect(autoChanges(t, add(t, 'panel'), modules, ['panel'])).toEqual(['Добавит «Мониторинг Gatus» на сервере ctl', 'Добавит «Веб-сервер nginx»', 'Включит «Бэкапы»']);
  });
  it('подставленный адрес назван', () => {
    const t = base();
    expect(autoChanges(t, setAddress(add(t, 'node'), 'n1', '203.0.113.5'), modules, ['node'])).toEqual(['Подставит адрес сервера 203.0.113.5']);
    expect(srv(setAddress(setAddress(t, 'n1', 'x'), 'n1', ' '), 'n1')).toEqual({ id: 'n1', roles: [] });
  });
  it('нечего добавлять: пусто', () => expect(autoChanges(base(), add(base(), 'node'), modules, ['node'])).toEqual([]));
});

describe('unavailable', () => {
  const why = (t: Topology, role: string, id = 'n1') => unavailable(t, modules, id, role);
  it('нет нужной роли на этом сервере', () => {
    expect(why(base(), 'monitoring-ui')).toBe('Сначала добавьте на этот сервер «Мониторинг Gatus».');
    expect(why(base(), 'monitoring-ui', 'ctl')).toBeNull();
  });
  it('нужную возможность никто не даёт', () => {
    expect(why(base(), 'node')).toBe('Сначала добавьте «Панель Remnawave».');
    expect(why(add(base(), 'panel', 'ctl'), 'node')).toBeNull();
  });
  it('поставщика нет среди установленных модулей', () => {
    expect(unavailable(base(), modules.map((x) => ({ ...x, roles: x.roles.filter((y) => y.name !== 'panel') })), 'n1', 'node')).toBe('В установленных модулях нет того, без чего этот сервис не работает.');
  });
  it('сайт с этим доменом уже на другом сервере', () => {
    const t = add(base(), 'panel', 'ctl');
    expect(why(t, 'panel')).toBe('«Панель Remnawave» уже стоит на сервере ctl, второй такой сервис добавить нельзя.');
    expect(why(t, 'panel', 'ctl')).toBeNull();
  });
});

describe('поля сервиса', () => {
  it('primaryFields: обязательные без default', () => {
    expect(primaryFields({ required: ['a', 'b'], properties: { a: {}, b: { default: 1 }, c: {} } })).toEqual(['a']);
    expect(primaryFields(null)).toEqual([]);
  });
  it('ownsModuleConfig: первая размещённая роль по порядку манифеста', () => {
    const remnawave = modules[4];
    const t = add(add(base(), 'subscription-page'), 'node');
    expect(ownsModuleConfig(t, remnawave, 'n1', 'node')).toBe(true);
    expect(ownsModuleConfig(t, remnawave, 'n1', 'subscription-page')).toBe(false);
    expect(ownsModuleConfig(add(t, 'panel'), remnawave, 'n1', 'node')).toBe(false);
    // нода на двух серверах: общие параметры только у первой
    const two = add({ ...t, servers: [...t.servers, { id: 'n2', roles: [] }] }, 'node', 'n2');
    expect(['n1', 'n2'].map((id) => ownsModuleConfig(two, remnawave, id, 'node'))).toEqual([true, false]);
  });
});
