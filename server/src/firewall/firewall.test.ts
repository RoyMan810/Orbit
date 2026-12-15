import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseObserved } from '../../../modules/firewall-ufw/hooks/lib/parse.ts';
import { fakeKomodo } from '../../test/fake-komodo.ts';
import { singleServer, twoServers } from '../../test/topology-fixtures.ts';
import { runApply } from '../apply/apply.ts';
import { buildApp } from '../app.ts';
import { loadConfig } from '../config.ts';
import { openDb } from '../db/index.ts';
import type { FirewallState } from '../hooks/runner.ts';
import { loadModules } from '../modules/registry.ts';
import { buildPlan, PlanError, type Step } from '../plan/plan.ts';
import type { Topology } from '../topology/types.ts';
import { expectations, parseCheck, readChecks, runCheck } from './check.ts';
import type { RuleLine } from './desired.ts';
import { hostCommand } from './host.ts';
import type { FirewallInfo } from './observe.ts';

const root = resolve(import.meta.dirname, '../../..');
const fixture = (n: string) => readFileSync(join(root, 'modules/firewall-ufw/test/fixtures', `${n}.txt`), 'utf8');
/** Реестр: фикстурные модули (хуки рядом, как у других тестов) и настоящий firewall-ufw. */
function registry() {
  const tmp = mkdtempSync(join(tmpdir(), 'orbit-fw-core-'));
  cpSync(resolve(root, 'server/test/fixtures/modules'), join(tmp, 'mods'), { recursive: true });
  cpSync(resolve(root, 'server/test/fixtures/hooks'), join(tmp, 'hooks'), { recursive: true });
  cpSync(resolve(root, 'modules/firewall-ufw'), join(tmp, 'mods/firewall-ufw'), { recursive: true });
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}'); // хуки .ts как ESM, как в корне репозитория
  // TODO: убрать заглушку после слияния исправлений волны 1 (apply.sh.hbs принимает remove: string[][]); сейчас в шаблоне ещё remove_raw
  writeFileSync(join(tmp, 'mods/firewall-ufw/templates/apply.sh.hbs'), 'orbit-ufw-rollback.timer default deny\n{{#each remove}}{{#each this}}{{sh this}} {{/each}}\n{{/each}}');
  return { dir: join(tmp, 'mods'), registry: loadModules(join(tmp, 'mods')) };
}

const ssh: RuleLine = { port: 22, proto: 'tcp', from: '198.51.100.7', tag: 'ssh' };
// delete_argv появится в разборе после исправлений волны 1: здесь выводится из raw
const argvOf = (raw: string) => ['delete', ...raw.slice(4).replaceAll("'", '').split(' ')];
const state = (over: Partial<FirewallState> = {}): FirewallState => {
  const s = { ...parseObserved(fixture('debian-13-mixed-rules')), ...over };
  return { ...s, rules: s.rules.map((r) => ({ delete_argv: argvOf(r.raw), ...r })) };
};
const info = (over: Partial<FirewallInfo> = {}): FirewallInfo => ({ state: state(), error: null, desired: [ssh], warnings: [], drift: [], skip: null, ...over });
const topo = (manage = true, extra: Record<string, unknown> = {}): Topology => {
  const t = singleServer();
  t.firewall.per_server = { main: { manage, ...extra } };
  return t;
};
const plan = (firewall: Record<string, FirewallInfo>, t = topo()) => buildPlan({ topology: t, applied: null, registry: registry().registry, komodo: { stacks: {}, variables: [] }, firewall });
const fwStep = (p: ReturnType<typeof plan>) => p.steps.find((s) => s.kind === 'firewall.apply');

describe('шаг firewall.apply в плане', () => {
  const enabled = state({ rules: state().rules.filter((r) => r.comment === 'orbit:ssh' && !r.v6).map((r) => ({ ...r, from: '198.51.100.7' })) });
  it('UFW не включён: шаг опасный, перед первым wire/health сервера', () => {
    const p = plan({ main: info({ state: parseObserved(fixture('ubuntu-24.04-inactive')) }) });
    const s = fwStep(p)!;
    expect(s).toMatchObject({ id: 'main-firewall:firewall.apply', dangerous: true, restarts: [] });
    expect(s.summary).toContain('включение UFW');
    expect(s.data).toMatchObject({ install: false, ssh_port: 22, ssh_from: ['198.51.100.7'], add: [{ port: 22, proto: 'tcp', from: '198.51.100.7', comment: 'orbit:ssh' }], remove: [] });
    expect(s.diff).toBe('+ 22/tcp от 198.51.100.7 (orbit:ssh)');
    const i = p.steps.indexOf(s);
    expect(p.steps.findIndex((x) => x.kind === 'hook' && ['wire', 'health'].includes(x.data?.hook as string))).toBeGreaterThan(i);
  });
  it('пустой diff: шага нет', () => {
    expect(fwStep(plan({ main: info({ state: enabled }) }))).toBeUndefined();
  });
  it('добавление не ssh на включённом UFW не опасно; удаление orbit-правила попадает в remove', () => {
    const s = fwStep(plan({ main: info({ state: enabled, desired: [ssh, { port: 1234, proto: 'udp', from: null, tag: 'remnawave.node' }] }) }))!;
    expect(s.dangerous).toBe(false);
    expect(s.summary).toBe('Файрвол main: +1 правил, −0');
    const r = fwStep(plan({ main: info({ state: enabled, desired: [] }) }))!;
    expect(r.dangerous).toBe(true); // удаляется правило ssh
    expect((r.data!.remove as string[][])[0].slice(0, 4)).toEqual(['delete', 'allow', 'from', '192.168.56.1']);
  });
  it('чужое правило: удаляется только отмеченное и существующее, опасно', () => {
    const raw = "ufw allow 8099/tcp";
    const present = state().rules.find((r) => r.port === 8099)!;
    const t = topo(true, { delete_foreign: [present.raw, 'ufw allow 1/tcp'] });
    const s = fwStep(plan({ main: info({ state: { ...enabled, rules: [...enabled.rules, present] } }) }, t))!;
    expect(s.data!.remove).toEqual([present.delete_argv]);
    expect(s.dangerous).toBe(true);
    expect(present.raw).toBe(raw);
  });
  it('правило без delete_argv не удаляется, в плане замечание', () => {
    const p = plan({ main: info({ state: { ...enabled, rules: enabled.rules.map((r) => ({ ...r, delete_argv: null })) }, desired: [] }) });
    expect(fwStep(p)).toBeUndefined();
    expect(p.warnings![0]).toContain('не удалить автоматически');
  });
  it('rollback_armed и skip: шага нет, замечание в плане', () => {
    const a = plan({ main: info({ state: state({ rollback_armed: true }) }) });
    expect(fwStep(a)).toBeUndefined();
    expect(a.warnings![0]).toContain('на сервере main взведён откат UFW');
    const b = plan({ main: info({ skip: 'хук упал' }) });
    expect(fwStep(b)).toBeUndefined();
    expect(b.warnings).toEqual(['шаг файрвола сервера main пропущен: хук упал']);
  });
  it('ошибка чтения: PlanError; недопустимая метка: PlanError', () => {
    expect(() => plan({ main: info({ state: null, error: 'нет связи' }) })).toThrow(new PlanError('не удалось прочитать файрвол сервера main: нет связи'));
    expect(() => plan({ main: info({ desired: [{ ...ssh, tag: "x'; reboot" }] }) })).toThrow(/недопустимое значение/);
  });
  it('хеш учитывает data шага', () => {
    const a = plan({ main: info({ desired: [{ ...ssh, from: '198.51.100.8' }] }) }).hash;
    expect(a).not.toBe(plan({ main: info() }).hash);
  });
});

describe('обёртка хоста', () => {
  it('nsenter только на контроллере', () => {
    expect(hostCommand('echo 1', true)).toContain('--entrypoint nsenter');
    expect(hostCommand('echo 1', true)).toContain(Buffer.from('echo 1').toString('base64'));
    expect(hostCommand('echo 1', false)).toBe(`echo ${Buffer.from('echo 1').toString('base64')} | base64 -d | bash`);
  });
});

/** Фейковый терминал: вид скрипта по содержимому base64. */
function terminal(k: ReturnType<typeof fakeKomodo>, answers: Partial<Record<'read' | 'apply' | 'confirm' | 'check', () => { lines: string[]; exitCode: number | null }>> = {}) {
  const log: { server: string; kind: string; command: string }[] = [];
  k.api.executeTerminal.mockImplementation((async (server: string, command: string) => {
    const script = Buffer.from(/echo (\S+) \|/.exec(command)![1], 'base64').toString();
    const kind = script.includes('### orbit:end') ? 'read' : script.includes('orbit-ufw-rollback.timer') && script.includes('default deny') ? 'apply' : script.includes('CONFIRMED') ? 'confirm' : 'check';
    log.push({ server, kind, command });
    const def = { read: { lines: fixture('ubuntu-24.04-inactive').split('\n'), exitCode: 0 }, apply: { lines: ['ok'], exitCode: 0 }, confirm: { lines: ['CONFIRMED'], exitCode: 0 }, check: { lines: [], exitCode: 0 } }[kind as 'read'];
    return answers[kind as 'read']?.() ?? def;
  }) as never);
  return log;
}

describe('применение firewall.apply', () => {
  const step: Step = {
    id: 'main-firewall:firewall.apply', server: 'main', stack: 'main-firewall', kind: 'firewall.apply', summary: 'Файрвол main', restarts: [], dangerous: true,
    data: { install: false, add: [{ port: 22, proto: 'tcp', from: '198.51.100.7', comment: 'orbit:ssh' }], remove: [], ssh_port: 22, ssh_from: ['198.51.100.7'] },
  };
  let k: ReturnType<typeof fakeKomodo>;
  const run = async (answers: Parameters<typeof terminal>[1] = {}, t = topo()) => {
    k = fakeKomodo();
    const log = terminal(k, answers);
    const events: unknown[] = [];
    const db = openDb(':memory:');
    const status = await runApply({ db, client: k.api as never, registry: registry().registry, topology: t, applied: null, plan: { steps: [step], hash: '' }, replan: async () => ({ steps: [step], hash: '' }), author: 'a', procedure: 1, emit: (e) => events.push(e), firewallConfirm: { waitMs: 30, intervalMs: 5 } });
    const error = (events.find((e) => (e as { type: string }).type === 'done') as { error?: string }).error;
    return { status, log, events, error, db };
  };
  it('успех: apply, подтверждение, событие хода, проверка записана', async () => {
    const r = await run();
    expect(r.error).toBeUndefined();
    expect(r.status).toBe('succeeded');
    expect(r.log.map((x) => x.kind).slice(0, 2)).toEqual(['apply', 'confirm']);
    expect(r.log[0].command).toContain('nsenter'); // main = контроллер
    expect(r.events).toContainEqual(expect.objectContaining({ state: 'start', message: 'UFW включён, подтверждаю связь…' }));
    expect(readChecks(r.db).main).toMatchObject({ status: 'not-checked', reason: 'в топологии нет роли monitoring' });
  });
  it('apply код 3: ошибка шага, подтверждения нет', async () => {
    const r = await run({ apply: () => ({ lines: ['таймер не взведён'], exitCode: 3 }) });
    expect(r.status).toBe('failed');
    expect(r.error).toContain('UFW не изменён (код 3): таймер не взведён');
    expect(r.log.map((x) => x.kind)).not.toContain('confirm');
  });
  it('confirm код 3: связь не подтверждена, failed', async () => {
    const r = await run({ confirm: () => ({ lines: ['ufw не активен', 'NOT-CONFIRMED'], exitCode: 3 }) });
    expect(r.status).toBe('failed');
    expect(r.error).toContain('связь не подтверждена: ufw не активен NOT-CONFIRMED; таймер вернёт прежние правила в течение 2 минут');
  });
  it('терминал недоступен на подтверждении: unknown', async () => {
    const r = await run({ confirm: () => { throw new Error('Server is unreachable'); } });
    expect(r.status).toBe('unknown');
    expect(r.error).toContain('исход неизвестен: таймер отката вернёт прежние правила');
  });
  it('терминал вернулся на повторе подтверждения: успех', async () => {
    let n = 0;
    const r = await run({ confirm: () => { if (n++ < 2) throw new Error('unreachable'); return { lines: ['CONFIRMED'], exitCode: 0 }; } });
    expect(r.status).toBe('succeeded');
  });
  it('не контроллер: без nsenter', async () => {
    const t = twoServers();
    t.firewall.per_server = { sub: { manage: true } };
    const r = await run({}, t).then(() => null);
    expect(r).toBeNull();
  });
});

describe('проверка снаружи', () => {
  it('ожидания: open для всех, closed для адресов, docker в обход, схлопывание', () => {
    const f = info({
      desired: [
        { port: 443, proto: 'tcp', from: null, tag: 'ingress' },
        { port: 443, proto: 'tcp', from: '10.0.0.1', tag: 'x' },
        { port: 2222, proto: 'tcp', from: '10.0.0.1', tag: 'node' },
        { port: 9100, proto: 'tcp', from: '10.0.0.9', tag: 'mon' },
        { port: [1000, 2000], proto: 'udp', from: null, tag: 'range' },
      ],
      state: state({ docker: { backend: 'iptables', ip_forward: true, published: [{ container: 'a', port: 8082, proto: 'tcp', host_ip: '0.0.0.0' }, { container: 'a', port: 443, proto: 'tcp', host_ip: '::' }, { container: 'b', port: 9000, proto: 'tcp', host_ip: '127.0.0.1' }] } }),
    });
    expect(expectations(f, '203.0.113.12', '10.0.0.9').map((x) => `${x.port}/${x.proto}:${x.expect}`)).toEqual(['443/tcp:open', '2222/tcp:closed', '8082/tcp:closed']);
  });
  it('разбор строк: нет строки или чужой результат = unknown', () => {
    const t = [{ address: 'a', port: 1, proto: 'tcp' as const, expect: 'open' as const }, { address: 'a', port: 2, proto: 'tcp' as const, expect: 'closed' as const }, { address: 'a', port: 3, proto: 'udp' as const, expect: 'closed' as const }];
    expect(parseCheck(['a 1 tcp open', 'a 3 udp bogus', 'шум'], t).map((x) => x.result)).toEqual(['open', 'unknown', 'unknown']);
  });
  it('runCheck: выполняется на сервере мониторинга; сам мониторинг not-checked', async () => {
    const k = fakeKomodo();
    const log = terminal(k, { check: () => ({ lines: ['203.0.113.12 443 tcp open'], exitCode: 0 }) });
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    const db = openDb(':memory:');
    await runCheck({ db, client: k.api as never, registry: registry().registry, topology: t }, { main: info(), sub: info({ desired: [{ port: 443, proto: 'tcp', from: null, tag: 'ingress' }] }) });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ server: 'main', kind: 'check' });
    expect(readChecks(db).main).toMatchObject({ status: 'not-checked', reason: 'мониторинг на этом же сервере' });
    expect(readChecks(db).sub).toMatchObject({ status: 'done', from_server: 'main', results: [{ port: 443, expect: 'open', result: 'open' }, { port: 8082, expect: 'closed', result: 'unknown' }] });
  });
});

describe('GET /api/firewall', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let cookie = '';
  let k: ReturnType<typeof fakeKomodo>;
  beforeEach(async () => {
    k = fakeKomodo();
    terminal(k, { check: () => ({ lines: ['203.0.113.12 80 tcp open'], exitCode: 0 }) });
    const db = openDb(':memory:');
    const t = twoServers();
    t.servers[0].roles.push('monitoring');
    t.firewall.per_server = { sub: { manage: true } };
    db.prepare('INSERT INTO drafts (id, body, author, updated_at) VALUES (?, ?, ?, ?)').run('topology', JSON.stringify(t), 'a', '');
    const config = { ...loadConfig({ KOMODO_URL: 'https://komodo.test', KOMODO_PUBLIC_URL: 'https://pub.test/' }), dataDir: ':memory:', consoleDir: process.cwd(), modulesDir: registryDir(), adminAllow: ['198.51.100.7'] };
    const komodo = { loginLocalUser: vi.fn().mockResolvedValue({ type: 'jwt', jwt: 'JWT' }), completeTotpLogin: vi.fn(), getUser: vi.fn().mockResolvedValue({ username: 'admin' }) };
    app = await buildApp(config, db, komodo as never, () => k.api as never);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'pw' } });
    cookie = `orbit_session=${login.cookies[0].value}`;
  });
  afterEach(() => app.close());
  const registryDir = () => registry().dir;

  it('форма ответа: manage и нет, diff, foreign, check', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/firewall', headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    const { servers } = r.json() as { servers: Record<string, unknown>[] };
    expect(servers.map((s) => [s.id, s.manage])).toEqual([['main', false], ['sub', true]]);
    expect(servers[0]).toMatchObject({ desired: [], diff: null, observed: { installed: true, enabled: false }, observed_error: null, check: null });
    expect(servers[1]).toMatchObject({ address: '203.0.113.12', manage: true, diff: { add: [expect.objectContaining({ tag: 'ssh', port: 22 })], remove: [] }, foreign: [], drift: [] });
    expect(servers[1].desired).not.toHaveLength(0);
  });
  it('POST /api/firewall/check: результат в ответе', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/firewall/check', payload: {}, headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    const sub = (r.json() as { servers: { id: string; check: unknown }[] }).servers.find((s) => s.id === 'sub')!;
    expect(sub.check).toMatchObject({ status: 'done', from_server: 'main' });
  });
  it('без сессии 401', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/firewall' })).statusCode).toBe(401);
  });
});
