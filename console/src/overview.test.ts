import { describe, expect, it } from 'vitest';
import type { Incident, LinkSummary, ModuleInfo, ModuleRole, TLink, Topology } from './lib.ts';
import { mapView } from './mapView.ts';
import { failReasons, failures, incidentText, layout, loadsOf, mapLinks, mapServers, menuMark, objectName, openState, serviceLinks, signalName, unreadLoad, verdict, type Check, type KServer } from './overview.ts';

const link = (id: string, from: string, to: string) => ({ id, from, to, kind: 'cascade', outbound: 'vless', bridge_port: 1, expected_exit_ip: '' }) as TLink;
const topo = (servers: Record<string, string[]>, links: TLink[] = []) => ({ version: 1, servers: Object.entries(servers).map(([id, roles]) => ({ id, roles })), modules: {}, domains: {}, links, firewall: { admin_allow_from: [] } }) as Topology;
const check = (id: string, object: string, state: Check['state'], warning = false): Check => ({ id, object, title: id, state, observation_warning: warning, signals: [] });
const online = (...n: string[]): KServer[] => n.map((name) => ({ id: name, name, status: 'online' }));
const incident = (object: string) => ({ object, state: 'open' }) as Incident;
const summary = (l: string, state: 'ok' | 'fail' | 'skipped' | 'unknown'): LinkSummary => ({ link: l, checks: [{ kind: 'c2', check_id: `${l}.c2`, title: '', points: [{ point: 'ctl', state, message: '', at: null }] }] });

const see = (o: { applied: Topology | null; servers?: KServer[] | null; checks?: Check[] | null; links?: LinkSummary[]; incidents?: Incident[]; failed?: boolean }) => {
  const { applied, checks = [], incidents = [], failed = false } = o;
  const servers = applied ? mapServers(applied, o.servers ?? null, checks, incidents) : [];
  const links = applied ? mapLinks(applied, o.links ?? [], checks, incidents) : [];
  return { servers, links, verdict: verdict({ applied, servers, links, checks, incidents, failed }) };
};

describe('вывод Обзора', () => {
  const applied = topo({ main: ['panel'] });
  const good = { applied, servers: online('main'), checks: [check('p', 'service:main:remnawave.panel', 'ok')] };
  it('«Всё работает» только когда есть данные обо всём', () => {
    expect(see(good).verdict.kind).toBe('ok');
    expect(see({ ...good, failed: true }).verdict.kind).toBe('unknown');
    expect(see({ ...good, checks: [] }).verdict.kind).toBe('unknown');
    expect(see({ ...good, checks: [check('p', 'service:main:remnawave.panel', 'unknown')] }).verdict.kind).toBe('unknown');
    expect(see({ ...good, checks: [check('p', 'service:main:remnawave.panel', 'ok', true)] }).verdict.kind).toBe('unknown');
    expect(see({ ...good, servers: null }).verdict.kind).toBe('unknown');
    expect(see({ applied: null }).verdict.kind).toBe('none');
  });
  it('каскад без итогов проверок не считается работающим', () => {
    const t = topo({ a: [], b: [] }, [link('a-b', 'a', 'b')]);
    const r = see({ applied: t, servers: online('a', 'b'), checks: [check('x', 'monitoring:a', 'ok')] });
    expect(r.links[0].status).toBe('unknown');
    expect(r.verdict.kind).toBe('unknown');
  });
  it('инцидент называет объект, даже если остальное не загрузилось', () => {
    const v = see({ ...good, incidents: [incident('link:ru1-de1')], failed: true }).verdict;
    expect(v.kind).toBe('fail');
    expect(v.title).toContain('каскад ru1-de1');
  });
  it('падающая проверка сервиса видна до открытия инцидента и не повторяется после', () => {
    const checks = [check('p', 'service:main:remnawave.panel', 'fail')];
    expect(see({ ...good, checks }).verdict.title).toContain('panel на main');
    expect(see({ ...good, checks, incidents: [incident('service:main:remnawave.panel')] }).verdict.title.match(/panel/g)).toHaveLength(1);
  });
  it('сервисы недоступного сервера пропущены, роль без проверки не выдаётся за работающую', () => {
    const r = see({ applied: topo({ main: ['panel', 'controller'] }), servers: [{ id: '1', name: 'main', status: 'offline' }], checks: [check('p', 'service:main:remnawave.panel', 'fail')] });
    expect(r.servers[0].services.map((s) => s.status)).toEqual(['skipped', 'disabled']);
  });
  it('пропущенная проверка каскада не сбой и не ок', () => {
    const r = see({ applied: topo({ a: [], b: [] }, [link('a-b', 'a', 'b')]), servers: online('a', 'b'), checks: [check('a-b.c2', 'link:a-b', 'fail')], links: [summary('a-b', 'skipped')] });
    expect(r.links[0].status).toBe('skipped');
  });
});

describe('Обзор не противоречит сам себе', () => {
  const applied = topo({ main: ['panel'] });
  const ok = check('p', 'service:main:remnawave.panel', 'ok');
  it('выключенный в Komodo сервер не считается работающим', () => {
    expect(see({ applied, servers: [{ id: '1', name: 'main', status: 'disabled' }], checks: [ok] }).verdict.kind).toBe('unknown');
  });
  it('неизвестные проверки сервера и точки наблюдения не дают «Всё работает»', () => {
    for (const object of ['server:main', 'monitoring:main']) expect(see({ applied, servers: online('main'), checks: [ok, check('x', object, 'unknown')] }).verdict.kind).toBe('unknown');
  });
  it('падающие сервис и каскад без инцидента перечислены, с инцидентом нет', () => {
    const t = topo({ a: ['panel'], b: [] }, [link('a-b', 'a', 'b')]);
    const checks = [check('p', 'service:a:remnawave.panel', 'fail'), check('a-b.c2', 'link:a-b', 'fail')];
    const r = see({ applied: t, servers: online('a', 'b'), checks, links: [summary('a-b', 'fail')] });
    expect(failures(r.servers, r.links, []).filter((x) => x.orphan).map((x) => x.object)).toEqual(['link:a-b', 'service:a:panel']);
    expect(failures(r.servers, r.links, [incident('link:a-b'), incident('service:a:remnawave.panel')]).filter((x) => x.orphan)).toEqual([]);
  });
});

describe('высокая нагрузка это внимание, а не отказ', () => {
  const applied = topo({ main: ['panel'] });
  const good = { applied, servers: online('main'), checks: [check('p', 'service:main:remnawave.panel', 'ok')] };
  const load = (kind: string, level: Incident['level'] = 'warning', message = '') => ({ ...incident(`resource:main:${kind}`), level, message });
  it('итог «есть замечания», схема не красная', () => {
    const r = see({ ...good, incidents: [load('mem', 'critical')] });
    expect(r.verdict).toMatchObject({ kind: 'warn', title: 'Всё работает, есть замечания' });
    expect(r.servers[0].status).toBe('ok');
    expect(r.servers[0].services.map((s) => s.status)).toEqual(['ok']);
    expect(failures(r.servers, r.links, [load('mem')])).toEqual([]);
  });
  it('вместе с отказом итог «отказ», нагрузка в отказы не входит', () => {
    const v = see({ ...good, incidents: [load('mem'), incident('server:main')] }).verdict;
    expect(v.kind).toBe('fail');
    expect(v.title).toBe('Есть проблемы: сервер main');
    expect(v.detail).toBe('Открытых сбоев: 1');
    // отказ виден, а сбой ещё не открыт: нагрузка его не заменяет
    const early = see({ ...good, checks: [check('p', 'service:main:remnawave.panel', 'fail')], incidents: [load('mem')] }).verdict;
    expect(early.detail).toBe('Открытых сбоев: 0');
  });
  it('сигналы: у каждого диска своя точка монтирования', () => {
    const at = (check_id: string, object: string, title: string | null = 'Проверка') => signalName({ check_id, title }, object);
    expect(at('komodo.resource.main.disk:/data', 'resource:main:disk')).toBe('диск /data на main');
    expect(at('komodo.resource.main.disk:/', 'resource:main:disk', null)).toBe('диск / на main');
    expect(at('komodo.resource.main.mem', 'resource:main:mem')).toBe('память main');
    expect(at('komodo.resource.main.disk', 'resource:main:disk')).toBe('диск main');
    expect(at('panel.http', 'service:main:x.panel')).toBe('Проверка');
    expect(at('panel.http', 'service:main:x.panel', null)).toBe('panel.http');
  });
  it('нераспознанное сообщение о нагрузке не теряется', () => {
    expect(unreadLoad(load('disk', 'warning', 'место кончается'))).toBe('место кончается');
    expect(unreadLoad(load('disk', 'warning', 'занято 88% на /data'))).toBe('');
    expect(unreadLoad({ ...incident('server:main'), message: 'нет связи' })).toBe('');
  });
  it('нет данных: неизвестно важнее замечаний', () => {
    expect(see({ ...good, checks: [], incidents: [load('cpu')] }).verdict.kind).toBe('unknown');
  });
  it('«Срочно» выше «Предупредить», закрытых и отказов в списке нет', () => {
    const list = [load('cpu'), incident('server:main'), { ...load('mem'), state: 'closed' as const }, load('disk', 'critical')];
    expect(loadsOf(list).map((i) => i.object)).toEqual(['resource:main:disk', 'resource:main:cpu']);
  });
  it('нагрузка словами: значение, если оно известно', () => {
    expect(incidentText(load('mem', 'warning', 'занято 91%'))).toBe('Память main заполнена на 91%');
    expect(incidentText(load('cpu', 'warning', 'занято 95%'))).toBe('CPU main загружен на 95%');
    expect(incidentText(load('disk', 'warning', 'занято 88% на /data'))).toBe('Диск /data на main заполнен на 88%');
    expect(incidentText(load('disk', 'warning', 'занято 88% на /'))).toBe('Диск main заполнен на 88%');
    expect(incidentText(load('mem'))).toBe('Память main: высокая нагрузка');
    expect(incidentText({ ...incident('server:main'), title: 'Не отвечает' })).toBe('Не отвечает');
  });
  it('пометка в меню красная только при настоящем отказе', () => {
    expect(menuMark([load('mem')])).toEqual({ fails: 0, loads: 1 });
    expect(menuMark([load('mem'), incident('server:main'), { ...incident('link:x'), state: 'absorbed' }])).toEqual({ fails: 1, loads: 1 });
  });
  it('открытая нагрузка не «сбой»: значок внимания и слово', () => {
    expect(openState(load('mem'))).toEqual({ kind: 'warn', label: 'внимание' });
    expect(openState(load('mem', 'critical'))).toEqual({ kind: 'warn', label: 'срочно' });
    expect(openState(incident('server:main'))).toEqual({ kind: 'fail', label: 'открыт' });
  });
});

describe('раскладка схемы', () => {
  it('вход, выход и серверы без каскадов', () => {
    const l = layout(topo({ ctl: [], ru: [], de: [], nl: [] }, [link('1', 'ru', 'nl'), link('2', 'ru', 'de')]));
    expect(l.loose).toEqual(['ctl']);
    expect(l.columns).toEqual([['ru'], ['de', 'nl']]);
    expect(l.lanes.map((x) => x.map((y) => y.id))).toEqual([['2', '1']]);
  });
  it('цепочка даёт промежуточный столбец, цикл не зацикливает расчёт', () => {
    expect(layout(topo({ a: [], b: [], c: [] }, [link('1', 'a', 'b'), link('2', 'b', 'c')])).columns).toEqual([['a'], ['b'], ['c']]);
    const l = layout(topo({ a: [], b: [] }, [link('1', 'a', 'b'), link('2', 'b', 'a')]));
    expect(l.columns).toEqual([['a'], ['b']]);
    expect(l.lanes[0]).toHaveLength(2);
  });
  it('связь с неизвестным сервером не роняет схему', () => {
    expect(layout(topo({ a: [] }, [link('1', 'a', 'zz')]))).toEqual({ loose: ['a'], columns: [], lanes: [] });
  });
});

it('причина сбоя проверки связи: текст точек, где отказ, без повторов', () => {
  const p = (point: string, state: 'ok' | 'fail', message: string) => ({ point, state, message, at: null });
  const links: LinkSummary[] = [{ link: 'l1', checks: [{ kind: 'c2', check_id: 'cascade.l1.c2', title: 't', points: [p('a', 'ok', 'лишнее'), p('b', 'fail', 'тайм-аут'), p('c', 'fail', 'тайм-аут'), p('d', 'fail', '')] }] }];
  expect(failReasons(links, 'cascade.l1.c2')).toBe('тайм-аут');
  expect(failReasons(links, 'http.panel')).toBe('');
  expect(failReasons(undefined, 'cascade.l1.c2')).toBe('');
});
it('объект инцидента словами', () => {
  expect(objectName('service:main:remnawave.panel')).toBe('panel на main');
  expect(objectName('strange')).toBe('strange');
  expect(['cpu', 'mem', 'disk'].map((k) => objectName(`resource:node1:${k}`))).toEqual(['CPU node1', 'память node1', 'диск node1']);
  expect(objectName('service:main:remnawave.panel', (role, module) => `${module}/${role}`)).toBe('remnawave/panel на main');
});

// роли не из настоящих модулей: консоль судит только по манифесту
const role = (name: string, p: Partial<ModuleRole> = {}): ModuleRole => ({ name, title: `Сервис ${name}`, optional: false, ...p });
const MODULES: ModuleInfo[] = [{ id: 'm', title: 'M', version: '1', config_schema: null, roles: [
  role('panel', { provides: ['m.api'], expose: { domain_key: 'site' } }), role('node', { requires: ['m.api'], requires_address: true }), role('agent', { requires: ['m.api'] }),
  role('bot', { requires: ['m.api'], provides: ['m.bot'] }), role('cabinet', { requires: ['m.bot'] }),
] }];
const end = (server: string, r: string) => ({ server, role: r });

describe('связи сервисов', () => {
  it('нода на другом сервере: одна связь, панель управляет', () => {
    expect(serviceLinks(topo({ main: ['panel'], de: ['node'] }), MODULES)).toEqual([{ from: end('main', 'panel'), to: end('de', 'node'), kind: 'manages' }]);
  });
  it('бот работает через панель, кабинет через бота', () => {
    expect(serviceLinks(topo({ main: ['panel'], shop: ['bot', 'cabinet'] }), MODULES)).toEqual([
      { from: end('shop', 'bot'), to: end('main', 'panel'), kind: 'uses' }, { from: end('shop', 'cabinet'), to: end('shop', 'bot'), kind: 'uses' },
    ]);
  });
  it('без поставщика и без ролей связей нет', () => {
    expect(serviceLinks(topo({ de: ['node'], shop: ['cabinet'] }), MODULES)).toEqual([]);
    expect(serviceLinks(topo({ a: [], b: ['controller', 'ingress'] }), MODULES)).toEqual([]);
    expect(serviceLinks(topo({ main: ['panel'], de: ['node'] }), [])).toEqual([]);
  });
  it('поставщик на том же сервере важнее, как при применении', () => {
    expect(serviceLinks(topo({ one: ['panel'], two: ['panel', 'bot'] }), MODULES)).toEqual([{ from: end('two', 'bot'), to: end('two', 'panel'), kind: 'uses' }]);
  });
  it('на сервере каскада управляют нодой, а сайту рядом с ней панель нужна для работы', () => {
    const cascade = [link('x', 'ru', 'de')];
    expect(serviceLinks(topo({ main: ['panel'], ru: ['agent'], de: [] }, cascade), MODULES).map((l) => l.kind)).toEqual(['manages']);
    expect(serviceLinks(topo({ main: ['panel'], ru: ['node', 'bot'], de: [] }, cascade), MODULES).map((l) => [l.to.role, l.kind])).toEqual([['node', 'manages'], ['panel', 'uses']]);
  });
});

describe('вид схемы', () => {
  const view = (applied: Topology | null, draft: Topology, o: { rows?: KServer[] | null; checks?: Check[]; incidents?: Incident[] } = {}) => {
    const rows = o.rows === undefined ? online(...draft.servers.map((s) => s.id)) : o.rows;
    return mapView({ applied, draft, rows, modules: MODULES, servers: applied ? mapServers(applied, rows, o.checks ?? [], o.incidents ?? []) : [], links: applied ? mapLinks(applied, null, o.checks ?? [], []) : [] });
  };
  const live = topo({ ctl: ['controller'], main: ['panel', 'ingress'], ru: ['node'], de: ['node'], fi: ['node'] }, [link('ru-de', 'ru', 'de')]);
  it('столбцы: управление, входы и ноды, каскады, выходы', () => {
    expect(view(live, live).stages.map((s) => [s.kind, s.ids])).toEqual([['servers', ['ctl', 'main']], ['servers', ['ru', 'fi']], ['links', ['ru-de']], ['servers', ['de']]]);
    expect(view(live, topo({ ctl: ['controller'] })).stages.flatMap((s) => s.ids)).toContain('de');
  });
  it('один столбец: серверы рядом', () => {
    const few = topo({ ctl: ['controller'], main: ['panel'] });
    expect(view(few, few).stages.map((s) => s.ids)).toEqual([['ctl'], ['main']]);
  });
  it('веб-сервер не карточка, а мелкая строка', () => {
    const main = view(live, live).servers.find((s) => s.id === 'main')!;
    expect(main.services.map((s) => s.role)).toEqual(['panel']);
    expect(main.aux.map((s) => s.role)).toEqual(['ingress']);
  });
  it('добавленное в черновике новое, убранное уходит, а не пропадает', () => {
    const draft = topo({ ctl: ['controller'], main: ['panel', 'bot'], ru: ['node'], de: [], nl: ['node'] }, [link('ru-nl', 'ru', 'nl')]);
    const v = view(live, draft);
    const service = (id: string, r: string) => v.servers.find((s) => s.id === id)!.services.find((s) => s.role === r)!;
    expect(service('main', 'bot')).toMatchObject({ change: 'new', status: 'draft' });
    expect(service('de', 'node')).toMatchObject({ change: 'leaving', status: 'draft', href: '/servers/de' });
    expect(service('main', 'panel').change).toBeUndefined();
    expect(v.servers.find((s) => s.id === 'fi')).toMatchObject({ change: 'leaving' });
    expect(v.cascades.map((l) => [l.id, l.change])).toEqual([['ru-de', 'leaving'], ['ru-nl', 'new']]);
    const wires = Object.fromEntries(v.wires.map((w) => [`${w.from.server}/${w.from.role}-${w.to.server}/${w.to.role}`, w.change]));
    expect(wires).toEqual({ 'main/panel-ru/node': undefined, 'main/panel-de/node': 'leaving', 'main/panel-fi/node': 'leaving', 'main/bot-main/panel': 'new', 'main/panel-nl/node': 'new' });
  });
  it('сбой уходящего сервиса виден', () => {
    const v = view(live, topo({ main: [] }), { checks: [check('p', 'service:main:m.panel', 'fail')] });
    expect(v.servers.find((s) => s.id === 'main')!.services[0]).toMatchObject({ change: 'leaving', status: 'fail', label: 'сбой, убирается' });
  });
  it('недоступный уходящий сервер: сказано и то и другое', () => {
    const v = view(live, topo({ main: ['panel'] }), { rows: [{ id: '1', name: 'fi', status: 'offline' }] });
    expect(v.servers.find((s) => s.id === 'fi')).toMatchObject({ change: 'leaving', status: 'fail', label: 'недоступен, убирается' });
  });
  it('сбой уходящего сервера, о котором сказал Orbit, виден и при живом агенте', () => {
    const v = view(live, topo({ main: ['panel'] }), { rows: online('main', 'fi'), incidents: [incident('server:fi')] });
    expect(v.servers.find((s) => s.id === 'fi')).toMatchObject({ change: 'leaving', status: 'fail', label: expect.stringMatching(/, убирается$/) });
  });
  it('домен сменили в черновике: виден действующий и отметка об изменении', () => {
    const [a, b] = ['old.example.com', 'new.example.com'].map((site) => ({ ...topo({ main: ['panel', 'node'] }), domains: { site } }));
    const [panel, node] = view(a, b, { checks: [check('p', 'service:main:m.panel', 'ok')] }).servers[0].services;
    expect(panel).toMatchObject({ domain: 'old.example.com', change: 'edited', status: 'ok' });
    expect(node.change).toBeUndefined();
    expect(view(a, a).servers[0].services[0].change).toBeUndefined();
    expect(view(topo({ main: ['panel'] }), b).servers[0].services[0]).toMatchObject({ domain: undefined, change: 'edited' });
  });
  it('у каскада сменили конец: прежний уходит, новый появляется, места на схеме разные', () => {
    const to = (x: string) => ({ ...live, links: [link('one', 'ru', x)] });
    const v = view(to('de'), to('fi'));
    expect(v.cascades.map((l) => [l.id, l.to, l.change])).toEqual([['one', 'de', 'leaving'], ['one', 'fi', 'new']]);
    expect(new Set(v.cascades.map((l) => l.key)).size).toBe(2);
    expect(v.stages.find((s) => s.kind === 'links')!.ids.toSorted()).toEqual(v.cascades.map((l) => l.key).toSorted());
  });
  it('новому сервису старая проверка состояния не даёт', () => {
    const v = view(topo({ main: [] }), topo({ main: ['panel'] }), { checks: [check('p', 'service:main:m.panel', 'fail')] });
    expect(v.servers[0].services[0]).toMatchObject({ change: 'new', status: 'draft', label: 'ещё не применено' });
  });
  it('каскада без конца на схеме нет', () => {
    const t = topo({ ru: ['node'] }, [link('x', 'ru', 'нет')]);
    expect(view(t, t).cascades).toEqual([]);
  });
  it('Komodo не ответил: сервер неизвестен, а не в порядке', () => {
    expect(new Set(view(live, live, { rows: null }).servers.map((s) => s.status))).toEqual(new Set(['unknown']));
  });
  it('подключённый, но ненастроенный сервер тоже на схеме', () => {
    expect(view(live, live, { rows: online('new1') }).servers.find((s) => s.id === 'new1')).toMatchObject({ status: 'disabled', services: [] });
  });
});
