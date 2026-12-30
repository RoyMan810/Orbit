import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { runApply } from '../apply/apply.ts';
import { KomodoError } from '../komodo/client.ts';
import { openDb } from '../db/index.ts';
import type { FirewallInfo } from '../firewall/observe.ts';
import { loadModules } from '../modules/registry.ts';
import { buildPlan, fetchKomodoState, orbitStackNames, type Plan } from '../plan/plan.ts';
import { emptyTopology, type Topology } from '../topology/types.ts';
import { renderChecks } from './checks.ts';
import { collectMonitoring } from './collect.ts';
import { buildCatalog, gatusKey } from './gatus.ts';
import { collectRoleSecrets, readRoleSecrets, staleRoleSecrets, syncRoleSecrets } from './role-secrets.ts';
import { syncChecks } from './step.ts';

const root = mkdtempSync(join(tmpdir(), 'orbit-gatus-'));
cpSync(resolve(import.meta.dirname, '../../../modules/monitoring-gatus'), join(root, 'monitoring-gatus'), { recursive: true });
const registry = loadModules(root);

// хук checks вместо хука панели: только роль monitoring сервера ctl отдаёт цель (как панель отдаёт её один раз)
const SUB = 'https://sub.example.com/secretShortUuid/json';
const hook = join(root, 'checks-hook.ts');
writeFileSync(join(root, 'package.json'), '{"type":"module"}');
writeFileSync(hook, `import { readFileSync } from 'node:fs';
const i = JSON.parse(readFileSync(0, 'utf8'));
const probe_targets = i.role === 'monitoring' && i.server === 'ctl' ? [{ link: 'link-1', subscription_url: '${SUB}', entry_address: '203.0.113.21', expected_exit_ip: '203.0.113.22' }] : undefined;
console.log(JSON.stringify({ status: 'ok', checks: { probe_targets, signals: [] } }));
`);
const skipHook = join(root, 'skip-hook.ts');
writeFileSync(skipHook, `console.log(JSON.stringify({ status: 'ok', checks: { probe_targets: [], probe_skipped: [{ link: 'link-1', reason: 'нет пользователя monitor' }], signals: [] } }));\n`);
const withHook = (file = hook) => {
  const r = loadModules(root);
  r.get('monitoring-gatus')!.hooks = { checks: relative(join(root, 'monitoring-gatus'), file) };
  return r;
};

/** Фикстура: ctl (контроллер и точка), main, node1 -> node2, mon (точка), связь link-1. */
function t3(): Topology {
  return {
    ...emptyTopology(['198.51.100.7']),
    servers: [
      { id: 'ctl', address: '203.0.113.10', roles: ['controller', 'monitoring'] },
      { id: 'main', address: '203.0.113.11', roles: [] },
      { id: 'node1', address: '203.0.113.21', roles: [] },
      { id: 'node2', address: '203.0.113.22', roles: [] },
      { id: 'mon', address: '203.0.113.40', roles: ['monitoring'] },
    ],
    modules: { 'monitoring-gatus': { config: {} } },
    domains: { controller: 'orbit.example.com' },
    links: [{ id: 'link-1', kind: 'cascade', from: 'node1', to: 'node2', outbound: 'vless', bridge_port: 10444, expected_exit_ip: '203.0.113.22' }],
    monitoring: { points: ['ctl', 'mon'] },
  };
}

const catalog = (t = t3(), extra: Partial<Parameters<typeof buildCatalog>[0]> = {}) => buildCatalog({ topology: t, registry, checks: renderChecks(t, registry).checks, ...extra });
const endpoints = (c: ReturnType<typeof buildCatalog>, point: string, file: string) =>
  (parse(c.files[point].find((f) => f.path === `config/${file}.yaml`)!.contents) as { endpoints: Record<string, unknown>[] }).endpoints;

describe('gatusKey', () => {
  it('нижний регистр и замена / _ . , пробел # + & на дефис', () => {
    expect(gatusKey('monitoring-gatus', 'cascade.link-1.c2')).toBe('monitoring-gatus_cascade-link-1-c2');
    expect(gatusKey(' A/B_c ', 'x.y,z #+&')).toBe('a-b-c_x-y-z----');
  });
});

describe('каталог Gatus точек', () => {
  it('по файлу на модуль, у каждой точки свой набор; пороги 3/2 и интервал 60s по умолчанию', () => {
    const c = catalog();
    expect(c.errors).toEqual([]);
    expect(Object.keys(c.files)).toEqual(['ctl', 'mon']);
    expect(c.files.ctl.map((f) => f.path)).toEqual(['config/monitoring-gatus.yaml', 'config/outside.yaml']);
    const eps = endpoints(c, 'mon', 'monitoring-gatus');
    expect(eps.map((e) => e.name)).toEqual(['cascade.link-1.c2', 'cascade.link-1.c1']);
    expect(eps[0]).toMatchObject({
      group: 'monitoring-gatus',
      interval: '60s',
      alerts: [{ type: 'custom', 'failure-threshold': 3, 'success-threshold': 2, 'send-on-resolved': true, description: 'cascade.link-1.c2' }],
    });
    expect(c.checks.map((r) => [r.id, r.gatus_key, r.location, r.object])).toEqual([
      ['cascade.link-1.c2', 'monitoring-gatus_cascade-link-1-c2', 'ctl, mon', 'link:link-1'],
      ['cascade.link-1.c1', 'monitoring-gatus_cascade-link-1-c1', 'ctl, mon', 'link:link-1'],
    ]);
    expect(c.checks.map((r) => r.points)).toEqual([['ctl', 'mon'], ['ctl', 'mon']]);
  });

  it('точка без адреса: C1 и C2 на ней не рендерятся, в checks.points только точки проверки', () => {
    const t = t3();
    delete t.servers[0].address;
    const c = catalog(t);
    expect(c.checks.map((r) => [r.id, r.points])).toEqual([['cascade.link-1.c2', ['mon']], ['cascade.link-1.c1', ['mon']]]);
    expect(endpoints(c, 'ctl', 'monitoring-gatus')).toEqual([]);
    expect(endpoints(c, 'mon', 'monitoring-gatus').map((e) => e.name)).toEqual(['cascade.link-1.c2', 'cascade.link-1.c1']);
  });

  it('зависимости связи из хука дописываются проверкам link:<id>', () => {
    const c = catalog(t3(), { linkDepends: { 'link-1': ['service:main:remnawave.panel', 'server:node1'] } });
    expect(c.checks[0].depends).toEqual(['server:node1', 'server:node2', 'service:main:remnawave.panel']);
  });

  it('пороги: глобальные и у связи (связь главнее), интервал из топологии', () => {
    const t = t3();
    t.monitoring = { points: ['ctl'], interval_seconds: 30, thresholds: { failure: 5, success: 4 } };
    expect(catalog(t).checks[0]).toMatchObject({ interval_s: 30, failure_threshold: 5, success_threshold: 4 });
    t.links[0].thresholds = { failure: 2 };
    const c = catalog(t);
    expect(c.checks[0]).toMatchObject({ failure_threshold: 2, success_threshold: 4 });
    expect(endpoints(c, 'ctl', 'monitoring-gatus')[0].alerts).toMatchObject([{ 'failure-threshold': 2, 'success-threshold': 4 }]);
  });

  it('порог отложен, пока по проверке открыт инцидент; после закрытия применяется', () => {
    const t = t3();
    t.links[0].thresholds = { failure: 6, success: 2 };
    const applied = { 'cascade.link-1.c2': { failure: 3, success: 2 } };
    const held = catalog(t, { applied, open: new Set(['cascade.link-1.c2']) });
    expect(held.deferred).toEqual(['cascade.link-1.c2']);
    expect(held.checks.find((r) => r.id === 'cascade.link-1.c2')!.failure_threshold).toBe(3);
    expect(held.checks.find((r) => r.id === 'cascade.link-1.c1')!.failure_threshold).toBe(6);
    expect(catalog(t, { applied, open: new Set() }).deferred).toEqual([]);
    expect(catalog(t, { applied, open: new Set() }).checks[0].failure_threshold).toBe(6);
  });

  it('без проверок у модуля файл остаётся с `endpoints: []`', () => {
    const t = t3();
    t.links = [];
    const c = catalog(t);
    expect(endpoints(c, 'ctl', 'monitoring-gatus')).toEqual([]);
    expect(c.files.ctl[0].contents).toContain('endpoints: []');
    expect(c.checks).toEqual([]);
  });

  it('проверка снаружи: закрытые TCP-порты без алертов, свой сервер и разрешённый точке порт пропускаются', () => {
    const info = (desired: FirewallInfo['desired']): FirewallInfo => ({ state: { rules: [], docker: null } as never, error: null, desired, warnings: [], drift: [], skip: null });
    const rule = (port: number, proto: 'tcp' | 'udp', from: string | null) => ({ port, proto, from, tag: `t${port}` });
    const c = catalog(t3(), {
      firewall: {
        node1: info([rule(8443, 'tcp', null), rule(9000, 'tcp', '198.51.100.7'), rule(9100, 'tcp', '203.0.113.32/27'), rule(9200, 'udp', '198.51.100.7')]),
        ctl: info([rule(7000, 'tcp', '198.51.100.7')]),
      },
    });
    expect(c.errors).toEqual([]);
    const out = (p: string) => endpoints(c, p, 'outside');
    expect(out('ctl').map((e) => e.name)).toEqual(['outside.node1.9000-tcp', 'outside.node1.9100-tcp']);
    // mon (203.0.113.40) внутри 203.0.113.32/27: порт 9100 ему открыт, проверять его нельзя; порт ctl закрыт и для mon
    expect(out('mon').map((e) => e.name)).toEqual(['outside.node1.9000-tcp', 'outside.ctl.7000-tcp']);
    expect(out('ctl')[0]).toEqual({ name: 'outside.node1.9000-tcp', group: 'outside', interval: '60s', url: 'tcp://203.0.113.21:9000', client: { timeout: '3s' }, conditions: ['[CONNECTED] == false'] });
    // проверки снаружи не попадают в каталог checks: алертов нет, инцидентов они не открывают
    expect(c.checks.some((r) => r.id.startsWith('outside.'))).toBe(false);
  });

  it('файрвол прочитан не полностью: прежние проверки снаружи остаются, известное правило важнее прежней проверки', () => {
    const rule = (port: number, from: string | null) => ({ port, proto: 'tcp' as const, from, tag: `t${port}` });
    const info = (o: Partial<FirewallInfo>): FirewallInfo => ({ state: { rules: [], docker: null } as never, error: null, desired: [], warnings: [], drift: [], skip: null, ...o });
    const names = (o: Partial<FirewallInfo>, previous: string[]) => endpoints(catalog(t3(), { firewall: { node1: info(o) }, previousOutside: { ctl: previous } }), 'ctl', 'outside').map((e) => e.name);
    const was = ['outside.node1.5432-tcp', 'outside.node1.9000-tcp', 'outside.gone.22-tcp', 'outside.node1-b.7000-tcp'];
    // сервер выключен: его проверки прежние, чужие и удалённых серверов не возвращаются
    expect(names({ state: null, error: 'нет связи' }, was)).toEqual(['outside.node1.5432-tcp', 'outside.node1.9000-tcp']);
    // хук роли не ответил (выключена панель): известны не все правила, порядок прежний, новое в конце
    expect(names({ skip: 'панель недоступна', desired: [rule(9100, '198.51.100.7'), rule(9000, '198.51.100.7')] }, was)).toEqual(['outside.node1.5432-tcp', 'outside.node1.9000-tcp', 'outside.node1.9100-tcp']);
    expect(names({ skip: 'панель недоступна', desired: [rule(9000, null)] }, was)).toEqual(['outside.node1.5432-tcp']);
    // прочитан полностью: прежнее не учитывается
    expect(names({ desired: [rule(9000, '198.51.100.7')] }, was)).toEqual(['outside.node1.9000-tcp']);
  });

  it('IPv6 в tcp:// оборачивается в квадратные скобки', () => {
    const t = t3();
    t.servers[2].address = '2001:db8::21';
    const info = { state: { rules: [], docker: null } as never, error: null, desired: [{ port: 9000, proto: 'tcp' as const, from: '198.51.100.7', tag: 'x' }], warnings: [], drift: [], skip: null };
    const c = catalog(t, { firewall: { node1: info } });
    expect(endpoints(c, 'ctl', 'outside')[0].url).toBe('tcp://[2001:db8::21]:9000');
  });

  it('невалидное поле: ошибка до записи, файлы не выдаются как годные', () => {
    const t = t3();
    const bad = renderChecks(t, registry).checks.map((c) => ({ ...c, endpoint: { ...c.endpoint, alerts: [] } }));
    expect(buildCatalog({ topology: t, registry, checks: bad }).errors[0]).toContain('не должен содержать alerts');
    const noUrl = renderChecks(t, registry).checks.map((c) => ({ ...c, endpoint: { conditions: ['[STATUS] == 200'] } }));
    expect(buildCatalog({ topology: t, registry, checks: noUrl }).errors.join()).toContain('нет корректного url');
    const noCond = renderChecks(t, registry).checks.map((c) => ({ ...c, endpoint: { url: 'http://x' } }));
    expect(buildCatalog({ topology: t, registry, checks: noCond }).errors.join()).toContain('conditions');
  });

  it('два id с одним ключом Gatus отклоняются', () => {
    const t = t3();
    const [a] = renderChecks(t, registry).checks;
    const errors = buildCatalog({ topology: t, registry, checks: [a, { ...a, id: 'cascade-link-1-c2' }] }).errors;
    expect(errors.join()).toContain('ключ Gatus');
  });
});

describe('syncChecks', () => {
  it('upsert и удаление исчезнувших; строки komodo и orbit не трогаются', () => {
    const db = openDb(':memory:');
    const c = catalog();
    const now = new Date('2026-12-16T10:00:00Z');
    db.prepare("INSERT INTO checks (id, source, object, title, updated_at) VALUES ('komodo.server.x', 'komodo', 'server:x', 't', 'x'), ('c3.l', 'orbit', 'link:l', 't', 'x'), ('gone', 'gatus', 'link:z', 't', 'x')").run();
    syncChecks(db, c.checks, now);
    expect((db.prepare('SELECT id FROM checks ORDER BY id').all() as { id: string }[]).map((r) => r.id)).toEqual(['c3.l', 'cascade.link-1.c1', 'cascade.link-1.c2', 'komodo.server.x']);
    expect(db.prepare("SELECT gatus_key, depends FROM checks WHERE id = 'cascade.link-1.c2'").get()).toEqual({ gatus_key: 'monitoring-gatus_cascade-link-1-c2', depends: '["server:node1","server:node2"]' });
    syncChecks(db, c.checks, now);
    expect((db.prepare('SELECT count(*) AS n FROM checks').get() as { n: number }).n).toBe(4);
  });
});

describe('связка с планом и применением', () => {
  async function plan(k: ReturnType<typeof fakeKomodo>, db: ReturnType<typeof openDb>, t: Topology, applied: Topology | null, reg = withHook(), secretsDir?: string): Promise<Plan & { monitoring: Awaited<ReturnType<typeof collectMonitoring>> }> {
    const monitoring = await collectMonitoring({ db, client: k.api as never, registry: reg, topology: t, secretsDir });
    const komodo = await fetchKomodoState(k.api as never, orbitStackNames(t, applied, reg));
    const roleSecrets = await collectRoleSecrets({ db, client: k.api as never, registry: reg, topology: t, secretsDir });
    return { ...buildPlan({ topology: t, applied, registry: reg, komodo, monitoring, roleSecrets }), monitoring };
  }

  it('сервер выключился после применения: его проверки снаружи остаются в файле точки', async () => {
    const k = fakeKomodo();
    const t = t3();
    const info: FirewallInfo = { state: { rules: [], docker: null } as never, error: null, desired: [{ port: 9000, proto: 'tcp', from: '198.51.100.7', tag: 'x' }], warnings: [], drift: [], skip: null };
    const outside = async (node1: FirewallInfo) =>
      (await collectMonitoring({ db: openDb(':memory:'), client: k.api as never, registry: withHook(), topology: t, firewall: { node1 } }))!.files['ctl-monitoring'].find((f) => f.path === 'config/outside.yaml')!.contents;
    const before = await outside(info);
    expect(before).toContain('outside.node1.9000-tcp');
    k.stacks.set('ctl-monitoring', { config: {}, files: new Map([['config/outside.yaml', before]]) });
    expect(await outside({ ...info, state: null, error: 'нет связи' })).toBe(before);
  });

  it('первое применение, затем повторный план пуст; подписка нигде кроме Variable не встречается', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    const t = t3();
    const p = await plan(k, db, t, null, reg);
    const kinds = p.steps.map((s) => s.kind);
    expect(kinds[0]).toBe('monitoring.secrets');
    expect(kinds.at(-1)).toBe('monitoring.alerter');
    expect(p.steps.filter((s) => s.kind === 'file.write' && String(s.data?.path).startsWith('config/') && s.data?.path !== 'config/00-core.yaml').map((s) => `${s.stack}:${String(s.data?.path)}`)).toEqual([
      'ctl-monitoring:config/monitoring-gatus.yaml', 'ctl-monitoring:config/outside.yaml', 'mon-monitoring:config/monitoring-gatus.yaml', 'mon-monitoring:config/outside.yaml',
    ]);
    const secrets = p.steps[0];
    expect(secrets.summary).toContain('значения в плане не показываются');
    expect(secrets.diff).toContain('цели пробы C2 (точки) изменены');

    const dump = JSON.stringify(p.steps);
    expect(dump).not.toContain('secretShortUuid');
    expect(p.monitoring!.values.MONITORING_GATUS_PROBE_TARGETS).toBeTruthy();
    expect(dump).not.toContain(p.monitoring!.values.MONITORING_GATUS_PROBE_TARGETS);

    const status = await runApply({
      db, client: k.api as never, registry: reg, topology: t, applied: null, plan: p, replan: async () => p, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: p.monitoring,
    });
    expect(status).toBe('succeeded');

    // Variables записаны, секреты приёмников хешируются в hook_secrets
    const targets = JSON.parse(Buffer.from(k.variables.get('MONITORING_GATUS_PROBE_TARGETS')!, 'base64').toString()) as Record<string, unknown>[];
    expect(targets).toEqual([{ link: 'link-1', from: 'node1', protocol: 'vless', entry_address: '203.0.113.21', bridge_host: '203.0.113.22', bridge_port: 10444, subscription_url: SUB, expected_exit_ip: '203.0.113.22' }]);
    expect(JSON.parse(Buffer.from(k.variables.get('MONITORING_GATUS_PROBE_C1_TARGETS')!, 'base64').toString())).toEqual([{ link: 'link-1', from: 'node1', protocol: 'vless', bridge_host: '203.0.113.22', bridge_port: 10444 }]);
    expect(k.variables.get('ORBIT_HOOK_KOMODO')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(db.prepare('SELECT source FROM hook_secrets ORDER BY source').all()).toEqual([{ source: 'gatus' }, { source: 'komodo' }]);
    // подписки нет ни в журнале, ни в файлах стеков
    expect(JSON.stringify(db.prepare('SELECT * FROM revisions').all())).not.toContain('secretShortUuid');
    expect(JSON.stringify([...k.stacks.values()].map((s) => [...s.files]))).not.toContain('secretShortUuid');
    // alerter создан с секретом-ссылкой, а не значением
    expect(k.alerters.get('orbit')).toMatchObject({ enabled: true, endpoint: { type: 'Custom', params: { url: 'https://orbit.example.com/hooks/komodo/[[ORBIT_HOOK_KOMODO]]' } } });
    expect((k.alerters.get('orbit')!.alert_types as string[]).sort()).toEqual(['ContainerStateChange', 'ServerCpu', 'ServerDisk', 'ServerMem', 'ServerUnreachable', 'StackStateChange']);
    // каталог проверок записан
    expect(db.prepare("SELECT count(*) AS n FROM checks WHERE source = 'gatus'").get()).toEqual({ n: 2 });

    // идемпотентность: ничего не изменилось, план пуст (в том числе alerter и секреты)
    const again = await plan(k, db, t, t, reg);
    expect(again.steps.map((s) => s.id)).toEqual([]);
  });

  it('смена alerter даёт обновление, смена целей пробы шаг без значений; прежние цели сохраняются, если панель не ответила', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    const t = t3();
    const first = await plan(k, db, t, null, reg);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: null, plan: first, replan: async () => first, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: first.monitoring });

    k.alerters.get('orbit')!.alert_types = ['ServerCpu'];
    const p1 = await plan(k, db, t, t, reg);
    expect(p1.steps.map((s) => s.id)).toEqual(['monitoring:monitoring.alerter']);
    expect(p1.steps[0].summary).toContain('Обновить');

    // панель не отвечает (хук без probe_targets): прежние цели остаются, шага секретов нет
    const noPanel = loadModules(root);
    noPanel.get('monitoring-gatus')!.hooks = { checks: relative(join(root, 'monitoring-gatus'), join(resolve(import.meta.dirname, '../../test/fixtures/hooks'), 'checks-bad.ts')) };
    const p2 = await plan(k, db, t, t, noPanel);
    expect(p2.steps.some((s) => s.kind === 'monitoring.secrets')).toBe(false);

    // цель пробы изменилась: шаг есть, значения в нём нет
    t.links[0].bridge_port = 10445;
    const p3 = await plan(k, db, t, t, reg);
    const s = p3.steps.find((x) => x.kind === 'monitoring.secrets')!;
    expect(JSON.stringify(s)).not.toContain('secretShortUuid');
    expect(s.diff).toContain('цели пробы');
    // смена целей: принудительный деплой затронутых стеков (точки и нода-вход), Variable без этого проба не увидит
    expect(p3.steps.filter((x) => x.kind === 'stack.deploy').map((x) => x.id).sort()).toEqual(['ctl-monitoring:stack.deploy', 'mon-monitoring:stack.deploy', 'node1-cascade-probe:stack.deploy']);
    expect(p3.steps[0].kind).toBe('monitoring.secrets');
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: t, plan: p3, replan: async () => p3, author: 'a', procedure: 2, emit: () => {}, poll: { intervalMs: 1 }, monitoring: p3.monitoring });
    expect((await plan(k, db, t, t, reg)).steps).toEqual([]);
  });

  it('probe_skipped хука: проба получает причину вместо подписки, прежняя подписка не остаётся', async () => {
    const targets = (p: Awaited<ReturnType<typeof plan>>) => JSON.parse(Buffer.from(p.monitoring!.values.MONITORING_GATUS_PROBE_TARGETS, 'base64').toString()) as unknown;
    const p = await plan(fakeKomodo(), openDb(':memory:'), t3(), null, withHook(skipHook));
    expect(targets(p)).toEqual([{ link: 'link-1', from: 'node1', protocol: 'vless', skip: 'нет пользователя monitor' }]);
  });

  it('смена секрета приёмника Gatus (первый план после установщика) передеплоивает стеки точек', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    const t = t3();
    const first = await plan(k, db, t, null, reg);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: null, plan: first, replan: async () => first, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: first.monitoring });
    k.variables.delete('MONITORING_GATUS_HOOK_GATUS');
    const p = await plan(k, db, t, t, reg);
    expect(p.steps.map((x) => x.id)).toEqual(['monitoring:monitoring.secrets', 'ctl-monitoring:stack.deploy', 'mon-monitoring:stack.deploy']);
    expect(p.steps[1].summary).toContain('сменились секреты мониторинга');
  });

  it('прерывание между secrets и deploy: следующий план содержит deploy, после успеха план пуст', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    const t = t3();
    const first = await plan(k, db, t, null, reg);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: null, plan: first, replan: async () => first, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: first.monitoring });
    t.links[0].bridge_port = 10445;
    const p = await plan(k, db, t, t, reg);
    // применился только шаг secrets: Variables записаны, deploy не дошёл
    const cut = { steps: [p.steps[0]], hash: '' };
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: t, plan: cut, replan: async () => cut, author: 'a', procedure: 2, emit: () => {}, poll: { intervalMs: 1 }, monitoring: p.monitoring });
    const next = await plan(k, db, t, t, reg);
    expect(next.steps.filter((x) => x.kind === 'stack.deploy').map((x) => x.id).sort()).toEqual(['ctl-monitoring:stack.deploy', 'mon-monitoring:stack.deploy', 'node1-cascade-probe:stack.deploy']);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: t, plan: next, replan: async () => next, author: 'a', procedure: 3, emit: () => {}, poll: { intervalMs: 1 }, monitoring: next.monitoring });
    expect((await plan(k, db, t, t, reg)).steps).toEqual([]);
  });

  it('шаг секретов фоновых проверок: нет файлов — шаг есть, после записи план пуст; объявленные ключи и права', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    reg.get('monitoring-gatus')!.roles.monitoring.checks_secrets = ['HOOK_GATUS'];
    const dir = mkdtempSync(join(tmpdir(), 'orbit-secrets-'));
    const t = t3();
    const first = await plan(k, db, t, null, reg, dir);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: null, plan: first, replan: async () => first, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: first.monitoring, secretsDir: dir });
    // в файле только объявленный ключ, PROBE_TARGETS (Variable есть) не попадает
    expect(await readRoleSecrets(dir, 'mon', 'monitoring-gatus', 'monitoring')).toEqual({ HOOK_GATUS: k.variables.get('MONITORING_GATUS_HOOK_GATUS') });
    expect(await readRoleSecrets(dir, 'node1', 'monitoring-gatus', 'cascade-probe')).toEqual({});
    expect((await plan(k, db, t, t, reg, dir)).steps).toEqual([]);
    // файл потерян: шаг в плане (без значений), повтор восстанавливает
    rmSync(join(dir, 'roles', 'mon.monitoring-gatus.monitoring.json'));
    const again = await plan(k, db, t, t, reg, dir);
    expect(again.steps.map((x) => x.kind)).toEqual(['monitoring.role-secrets']);
    expect(JSON.stringify(again.steps)).not.toContain(k.variables.get('MONITORING_GATUS_HOOK_GATUS')!);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: t, plan: again, replan: async () => again, author: 'a', procedure: 2, emit: () => {}, poll: { intervalMs: 1 }, monitoring: again.monitoring, secretsDir: dir });
    expect((await plan(k, db, t, t, reg, dir)).steps).toEqual([]);
  });

  it('мониторинга в топологии нет (monitoring = null): строки checks с источником gatus удаляются, остальные остаются', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    syncChecks(db, catalog().checks);
    db.prepare("INSERT INTO checks (id, source, object, title, updated_at) VALUES ('komodo.server.x', 'komodo', 'server:x', 't', 'x')").run();
    await runApply({ db, client: k.api as never, registry: withHook(), topology: t3(), applied: null, plan: { steps: [], hash: '' }, replan: async () => ({ steps: [], hash: '' }), author: 'a', procedure: 1, emit: () => {}, monitoring: null });
    expect((db.prepare('SELECT id FROM checks').all() as { id: string }[]).map((r) => r.id)).toEqual(['komodo.server.x']);
  });

  it('точки есть, но мониторинг не собран (monitoring = undefined): строки checks не трогаются', async () => {
    const db = openDb(':memory:');
    syncChecks(db, catalog().checks);
    const k = fakeKomodo();
    const noRole = loadModules(root); // без модуля: у точек нет роли со стеком
    noRole.get('monitoring-gatus')!.roles.monitoring.stack = undefined as never;
    expect(await collectMonitoring({ db, client: k.api as never, registry: noRole, topology: t3() })).toBeUndefined();
    await runApply({ db, client: k.api as never, registry: withHook(), topology: t3(), applied: null, plan: { steps: [], hash: '' }, replan: async () => ({ steps: [], hash: '' }), author: 'a', procedure: 1, emit: () => {}, monitoring: undefined });
    expect((db.prepare("SELECT count(*) AS n FROM checks WHERE source = 'gatus'").get() as { n: number }).n).toBe(2);
  });

  it('открытый инцидент откладывает порог: файл прежний, в плане предупреждение, строка checks прежняя', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    const t = t3();
    const first = await plan(k, db, t, null, reg);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: null, plan: first, replan: async () => first, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: first.monitoring });

    db.prepare("INSERT INTO incidents (id, object, state, cause_check, title, started_at, opened_at) VALUES (1, 'link:link-1', 'open', 'cascade.link-1.c2', 't', 'x', 'x')").run();
    db.prepare("INSERT INTO incident_signals (incident_id, check_id, role, at) VALUES (1, 'cascade.link-1.c2', 'cause', 'x')").run();
    t.links[0].thresholds = { failure: 7 };
    const held = await plan(k, db, t, t, reg);
    expect(held.warnings!.join()).toContain('Порог проверки cascade.link-1.c2 отложен');
    // c1 порог сменил, c2 нет: файл меняется, но c2 остаётся с 3
    const fileStep = held.steps.find((x) => x.id === 'mon-monitoring:file.write:config/monitoring-gatus.yaml')!;
    const eps = (parse(fileStep.data!.contents as string) as { endpoints: { name: string; alerts: Record<string, number>[] }[] }).endpoints;
    expect(eps.find((e) => e.name === 'cascade.link-1.c2')!.alerts[0]['failure-threshold']).toBe(3);
    expect(eps.find((e) => e.name === 'cascade.link-1.c1')!.alerts[0]['failure-threshold']).toBe(7);

    db.prepare("UPDATE incidents SET state = 'closed' WHERE id = 1").run();
    const free = await plan(k, db, t, t, reg);
    expect(free.warnings ?? []).toEqual([]);
  });

  it('существующий секрет приёмника (от установщика) принимается, а не заменяется', async () => {
    const k = fakeKomodo();
    const db = openDb(':memory:');
    const reg = withHook();
    const t = t3();
    k.variables.set('MONITORING_GATUS_HOOK_GATUS', 'installer-secret-value-0123456789');
    const p = await plan(k, db, t, null, reg);
    expect((p.steps[0].data as { hooks: { source: string; create: boolean }[] }).hooks).toEqual([
      { source: 'gatus', variable: 'MONITORING_GATUS_HOOK_GATUS', create: false },
      { source: 'komodo', variable: 'ORBIT_HOOK_KOMODO', create: true },
    ]);
    await runApply({ db, client: k.api as never, registry: reg, topology: t, applied: null, plan: p, replan: async () => p, author: 'a', procedure: 1, emit: () => {}, poll: { intervalMs: 1 }, monitoring: p.monitoring });
    expect(k.variables.get('MONITORING_GATUS_HOOK_GATUS')).toBe('installer-secret-value-0123456789');
    expect(db.prepare("SELECT sha256 FROM hook_secrets WHERE source = 'gatus'").get()).toBeTruthy();
  });
});

describe('секреты ролей для фоновых хуков', () => {
  it('502 от GetVariable не стирает прежний файл; «no variable found» пропускается', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-secrets-'));
    const reg = withHook();
    reg.get('monitoring-gatus')!.roles.monitoring.checks_secrets = ['HOOK_GATUS'];
    const sync = (getVariable: (name: string) => Promise<unknown>) => syncRoleSecrets({ client: { getVariable } as never, registry: reg, topology: t3(), secretsDir: dir });
    const read = () => readRoleSecrets(dir, 'mon', 'monitoring-gatus', 'monitoring');
    await sync(async (name) => ({ name, value: 'keep-me' }));
    await expect(sync(async () => { throw new KomodoError('/read', 502, 'Bad Gateway'); })).rejects.toThrow('502');
    expect(await read()).toEqual({ HOOK_GATUS: 'keep-me' });
    await sync(async () => { throw new KomodoError('/read', 500, 'no variable found with given name'); });
    expect(await read()).toEqual({});
  });

  it('пишутся в roles/<сервер>.<модуль>.<роль>.json (600), устаревшие файлы удаляются', async () => {
    const k = fakeKomodo();
    k.variables.set('MONITORING_GATUS_HOOK_GATUS', 'real-secret-value');
    k.variables.set('MONITORING_GATUS_PROBE_TARGETS', 'W10=');
    const dir = mkdtempSync(join(tmpdir(), 'orbit-secrets-'));
    mkdirSync(join(dir, 'roles'));
    writeFileSync(join(dir, 'roles', 'old.remnawave.panel.json'), '{}');
    const reg = withHook();
    reg.get('monitoring-gatus')!.roles.monitoring.checks_secrets = ['HOOK_GATUS'];
    const hidden = await syncRoleSecrets({ client: k.api as never, registry: reg, topology: t3(), secretsDir: dir });
    expect(hidden).toContain('real-secret-value');
    expect(await readRoleSecrets(dir, 'mon', 'monitoring-gatus', 'monitoring')).toEqual({ HOOK_GATUS: 'real-secret-value' });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'roles')).mode & 0o777).toBe(0o700);
    writeFileSync(join(dir, 'roles', 'x.tmp'), 'остаток');
    expect(await staleRoleSecrets({ registry: reg, topology: t3(), secretsDir: dir, variables: ['MONITORING_GATUS_HOOK_GATUS'] })).toEqual(['x.tmp']);
    expect(existsSync(join(dir, 'roles', 'old.remnawave.panel.json'))).toBe(false);
    expect(existsSync(join(dir, 'roles', 'ctl.monitoring-gatus.monitoring.json'))).toBe(true);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'roles', 'mon.monitoring-gatus.monitoring.json')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, 'roles', 'mon.monitoring-gatus.monitoring.json'), 'utf8')).toContain('real-secret-value');
    // роль убрана из топологии: файл удаляется
    const t = t3();
    t.servers = t.servers.filter((x) => x.id !== 'mon');
    t.monitoring = { points: ['ctl'] };
    await syncRoleSecrets({ client: k.api as never, registry: reg, topology: t, secretsDir: dir });
    expect(existsSync(join(dir, 'roles', 'mon.monitoring-gatus.monitoring.json'))).toBe(false);
  });
});

// Контракт модулей и ядра: шаблоны checks настоящих модулей проходят проверку каталога (interval в шаблонах remnawave и bedolaga отклонялся планом)
describe('checks настоящих модулей', () => {
  it('многосерверная топология со всеми модулями: каталог без ошибок', () => {
    const real = loadModules(resolve(import.meta.dirname, '../../../modules'));
    const t: Topology = {
      ...t3(),
      servers: [
        { id: 'ctl', address: '203.0.113.10', roles: ['controller', 'ingress', 'monitoring'], ingress: 'ingress-caddy' },
        { id: 'main', address: '203.0.113.11', roles: ['ingress', 'panel', 'bot', 'cabinet', 'subscription-page'], ingress: 'ingress-nginx' },
        { id: 'node1', address: '203.0.113.21', roles: ['node'] },
        { id: 'node2', address: '203.0.113.22', roles: ['node'] },
        { id: 'mon', address: '203.0.113.40', roles: ['monitoring'] },
      ],
      modules: { 'monitoring-gatus': {}, remnawave: {}, bedolaga: { config: { run_mode: 'webhook' } }, 'ingress-nginx': {}, 'ingress-caddy': {} },
      domains: { controller: 'orbit.example.com', komodo: 'komodo.example.com', panel: 'panel.example.com', subscription: 'sub.example.com', bot: 'bot.example.com', cabinet: 'cabinet.example.com' },
    };
    const r = renderChecks(t, real);
    expect(r.errors).toEqual([]);
    expect(r.checks.some((c) => c.module === 'remnawave') && r.checks.some((c) => c.module === 'bedolaga')).toBe(true);
    expect(buildCatalog({ topology: t, registry: real, checks: r.checks }).errors).toEqual([]);
  });
});
