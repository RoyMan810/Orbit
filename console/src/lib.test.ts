import { describe, expect, it } from 'vitest';
import { changeSummary, draftDiffers, fieldHref, roleTitles, adoptRoles, manageRefusal, roleTaken, setLevel, type ModuleInfo, parseLines, setDomain, fmtDuration, incidentDuration, normalizeWindow, removeLink, patchLink, patchMonitoring, patchBackups, patchMaintenance, setDeadman, r8Issues, checkVerdict, fmtPort, nextLinkId, linksOfServer, effectivePoints, telegramFormError, setFwPerServer, setSshAllow, sshChoice, toggleForeign, applyOptions, dropSecretErrors, groupSteps, hideMarkers, restoreMarkers, secretUiSchema, issuesAt, parseDiff, setRole, fmtBytes, missingTables, shortDigest, pct, needsDecision, countUpdates, updateResultKey, dockerPortRows, toggleClose, type FirewallState, type UpdateImage, type UpdateModule, type Issue, type Topology, markMultiline, revisionDiff, withSecrets, certFileBlocked, exportProblem, importBody, optionItems, roleChoices, withHint, type ExportView, candidateLock, choiceTargets, pollDelay, extraWarnings, reloadOnError, roleValues, settingsNothing, type SettingsDiff, rotateFailure, rotateSuccess, labelled, orbitReleaseView, needsUnsignedOk, canPlanController, updateOutcome, isImageFile, sourceRef, watchStep, type OrbitState } from './lib.ts';
import { removeService, restoreAdopted } from './services.ts';
import { text } from './text.ts';

const issue = (path: string): Issue => ({ rule: 'R1', severity: 'error', path, message: 'm', hint: 'h' });

describe('issuesAt', () => {
  const list = [issue('servers[0]'), issue('servers[0].roles[1]'), issue('servers[01]'), issue('domains.panel')];
  it('точное совпадение', () => expect(issuesAt(list, 'servers[0]')).toHaveLength(1));
  it('вложенные не путает с похожими префиксами', () => expect(issuesAt(list, 'servers[0]', true).map((i) => i.path)).toEqual(['servers[0]', 'servers[0].roles[1]']));
});

describe('домены и списки топологии', () => {
  it('пустой домен удаляет ключ, остальные целы', () => {
    const t = { domains: { panel: 'a.b', cabinet: 'c.d' } } as unknown as Topology;
    expect(setDomain(t, 'panel', ' ').domains).toEqual({ cabinet: 'c.d' });
    expect(setDomain(t, 'panel', 'x.y').domains).toEqual({ panel: 'x.y', cabinet: 'c.d' });
  });
  it('parseLines отбрасывает пустые строки и пробелы', () => expect(parseLines(' 1.1.1.1 \n\n2.2.2.2\n')).toEqual(['1.1.1.1', '2.2.2.2']));
});

describe('parseDiff', () => {
  it('классифицирует строки', () => {
    expect(parseDiff('--- было\n+++ стало\n@@ -1 +1 @@\n-a\n+b\n c').map((l) => l.kind)).toEqual(['meta', 'meta', 'hunk', 'del', 'add', 'ctx']);
  });
});

describe('applyOptions', () => {
  const schema = { $schema: 'x', type: 'object', properties: { profile: { type: 'string', title: 'P' }, other: { type: 'string' } } };
  it('скаляры в enum', () => {
    const r = applyOptions(schema, { profile: ['a', 'b'] }) as { $schema?: string; properties: Record<string, Record<string, unknown>> };
    expect(r.$schema).toBeUndefined();
    expect(r.properties.profile).toEqual({ type: 'string', title: 'P', enum: ['a', 'b'] });
    expect(r.properties.other).toEqual({ type: 'string' });
  });
  it('{const,title} (ответ хука remnawave) в oneOf, неизвестные поля игнорируются', () => {
    const r = applyOptions(schema, { profile: [{ const: 'u1', title: 'Основной' }], nope: ['x'] }) as { properties: Record<string, Record<string, unknown>> };
    expect(r.properties.profile.oneOf).toEqual([{ const: 'u1', title: 'Основной' }]);
    expect(r.properties.nope).toBeUndefined();
  });
});

describe('setRole и groupSteps', () => {
  const t: Topology = { version: 1, servers: [{ id: 'a', roles: ['x'], role_config: { x: { k: 1 } } }], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
  it('добавляет без дублей и убирает с role_config', () => {
    expect(setRole(setRole(t, 'a', 'y', true), 'a', 'y', true).servers[0].roles).toEqual(['x', 'y']);
    expect(setRole(t, 'a', 'x', false).servers[0]).toEqual({ id: 'a', roles: [], role_config: {} });
  });
  it('группирует шаги', () => {
    const g = groupSteps([{ server: 'a', stack: 's1' }, { server: 'b', stack: 's2' }, { server: 'a', stack: 's1' }]);
    expect(g.map((x) => [x.server, x.stacks[0].steps.length])).toEqual([['a', 2], ['b', 1]]);
  });
});

describe('секреты writeOnly в форме', () => {
  const m = { $secret: 'set', rev: 1 };
  const schema = { type: 'object', properties: { token: { type: 'string', writeOnly: true }, name: { type: 'string' }, certs: { type: 'object', additionalProperties: { type: 'object', properties: { key: { type: 'string', writeOnly: true } } } } } };
  it('hideMarkers убирает маркеры на любой глубине', () => {
    expect(hideMarkers({ token: m, name: 'a', certs: { d: { key: m, chain: 'c' } } })).toEqual({ name: 'a', certs: { d: { chain: 'c' } } });
  });
  it('restoreMarkers возвращает маркер для пустого поля, новое значение побеждает', () => {
    expect(restoreMarkers({ name: 'a' }, { token: m })).toEqual({ name: 'a', token: m });
    expect(restoreMarkers({ token: '' }, { token: m })).toEqual({ token: m });
    expect(restoreMarkers({ token: 'new' }, { token: m })).toEqual({ token: 'new' });
    expect(restoreMarkers({ certs: { d: {} } }, { certs: { d: { key: m } } })).toEqual({ certs: { d: { key: m } } });
  });
  it('secretUiSchema: пароль и подсказка, словарь через additionalProperties', () => {
    const ui = secretUiSchema(schema, { token: m }, { set: 'SET', hidden: 'HID' }) as Record<string, Record<string, unknown>>;
    expect(ui.token).toEqual({ 'ui:widget': 'password', 'ui:help': 'SET' });
    expect(ui.name).toBeUndefined();
    expect(ui.certs.additionalProperties).toEqual({ key: { 'ui:widget': 'password', 'ui:help': 'HID' } });
    expect((secretUiSchema(schema, {}, { set: 'SET', hidden: 'HID' }).token as Record<string, unknown>)['ui:help']).toBe('HID');
  });
  it('secretUiSchema: ui:widget схемы заменяет password и действует на обычное поле', () => {
    const s = { type: 'object', properties: { pem: { type: 'string', writeOnly: true, 'ui:widget': 'textarea' }, chain: { type: 'string', 'ui:widget': 'textarea' } } };
    expect(secretUiSchema(s, {}, { set: 'S', hidden: 'H' })).toEqual({ pem: { 'ui:widget': 'textarea', 'ui:help': 'H' }, chain: { 'ui:widget': 'textarea' } });
  });
  it('dropSecretErrors скрывает required и if по полю с маркером', () => {
    const errs = [{ name: 'required', params: { missingProperty: 'token' } }, { name: 'if' }, { name: 'type' }];
    expect(dropSecretErrors(errs, { token: m })).toEqual([{ name: 'type' }]);
    expect(dropSecretErrors(errs, {})).toEqual(errs);
  });
});

describe('firewall helpers', () => {
  const c = (expect: 'open' | 'closed', result: 'open' | 'closed' | 'filtered-pass' | 'unknown') => checkVerdict({ address: 'a', port: 22, proto: 'tcp', expect, result });
  it('сравнение ожидания с итогом', () => {
    expect(c('closed', 'closed')).toBe('ok');
    expect(c('closed', 'open')).toBe('mismatch');
    expect(c('closed', 'filtered-pass')).toBe('mismatch');
    expect(c('open', 'closed')).toBe('mismatch');
    expect(c('open', 'filtered-pass')).toBe('ok');
    expect(c('closed', 'unknown')).toBe('unknown');
  });
  it('порты и отметки', () => {
    expect(fmtPort([100, 200])).toBe('100:200');
    expect(fmtPort(22)).toBe('22');
    expect(toggleForeign(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggleForeign(['a', 'b'], 'a', false)).toEqual(['b']);
  });
  it('setFwPerServer не теряет соседей', () => {
    const t = { version: 1, servers: [], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [], per_server: { x: { manage: true } } } } as Topology;
    const n = setFwPerServer(t, 'x', { delete_foreign: ['r'] });
    expect(n.firewall.per_server).toEqual({ x: { manage: true, delete_foreign: ['r'] } });
  });
  it('linksOfServer находит связи с любого конца', () => {
    const t = { version: 1, servers: [], modules: {}, domains: {}, links: [{ id: 'link-1', from: 'x', to: 'y' }], firewall: { admin_allow_from: [] } } as unknown as Topology;
    expect(linksOfServer(t, 'x')).toEqual(['link-1']);
    expect(linksOfServer(t, 'y')).toEqual(['link-1']);
    expect(linksOfServer(t, 'z')).toEqual([]);
  });
  it('nextLinkId: следующий свободный номер, а не длина списка', () => {
    expect(nextLinkId([])).toBe('link-1');
    expect(nextLinkId([{ id: 'link-2' }, { id: 'a-b' }])).toBe('link-1');
    expect(nextLinkId([{ id: 'link-1' }, { id: 'link-3' }])).toBe('link-2');
  });
  it('effectivePoints: пустой список = все кандидаты', () => {
    expect(effectivePoints({ monitoring: {} } as Topology, ['a', 'b'])).toEqual(['a', 'b']);
    expect(effectivePoints({ monitoring: { points: ['b'] } } as Topology, ['a', 'b'])).toEqual(['b']);
  });
  it('telegramFormError: токен, chat и topic по правилам сервера', () => {
    expect(telegramFormError('', '-1001234', '')).toBeNull();
    expect(telegramFormError('123456:' + 'a'.repeat(30), '@chan_1', '5')).toBeNull();
    expect(telegramFormError('bad', '1', '')).toContain('Токен');
    expect(telegramFormError('', 'abc', '')).toContain('Chat ID');
    expect(telegramFormError('', '1', '0')).toContain('Topic');
    expect(telegramFormError('', '1', '', '5', '1.5')).toContain('Topic');
  });
});

describe('fmtDuration', () => {
  it('единицы', () => {
    expect(fmtDuration(45_000)).toBe('45 с');
    expect(fmtDuration(5 * 60_000)).toBe('5 мин');
    expect(fmtDuration(125 * 60_000)).toBe('2 ч 5 мин');
    expect(fmtDuration(120 * 60_000)).toBe('2 ч');
    expect(fmtDuration(25 * 3600_000)).toBe('1 д 1 ч');
    expect(fmtDuration(48 * 3600_000)).toBe('2 д');
  });
  it('мусор даёт прочерк', () => {
    expect(fmtDuration(-1)).toBe('—');
    expect(fmtDuration(NaN)).toBe('—');
  });
});

describe('incidentDuration', () => {
  it('открытый считается до now, закрытый до closed_at', () => {
    expect(incidentDuration({ started_at: '2026-01-01T00:00:00Z', closed_at: null }, Date.parse('2026-01-01T00:10:00Z'))).toBe(600_000);
    expect(incidentDuration({ started_at: '2026-01-01T00:00:00Z', closed_at: '2026-01-01T00:05:00Z' }, Date.parse('2026-02-01T00:00:00Z'))).toBe(300_000);
  });
});

describe('normalizeWindow', () => {
  const f = { title: ' ночь ', starts_at: '2026-03-01T02:00', duration: '90', repeat: 'daily', scope: ['server:a', 'service:a:m.panel'] };
  it('собирает тело запроса', () => {
    const b = normalizeWindow(f)!;
    expect(b.title).toBe('ночь');
    expect(b.duration_minutes).toBe(90);
    expect(b.scope).toEqual(['server:a', 'service:a:m.panel']);
    expect(b.starts_at).toBe(new Date('2026-03-01T02:00').toISOString());
  });
  it('пустые объекты = всё', () => expect(normalizeWindow({ ...f, scope: [] })!.scope).toEqual([]));
  it('начало не задано: сейчас', () => expect(normalizeWindow({ ...f, starts_at: '' }, Date.parse('2026-03-01T00:00:00Z'))!.starts_at).toBe('2026-03-01T00:00:00.000Z'));
  it('отвергает границы и мусор', () => {
    expect(normalizeWindow({ ...f, duration: '0' })).toBeNull();
    expect(normalizeWindow({ ...f, duration: '10081' })).toBeNull();
    expect(normalizeWindow({ ...f, duration: '1.5' })).toBeNull();
    expect(normalizeWindow({ ...f, repeat: 'monthly' })).toBeNull();
  });
});

describe('связи и настройки в черновике', () => {
  const base = { version: 1, servers: [], modules: {}, domains: {}, links: [{ id: 'a', kind: 'cascade', from: 'x', to: 'y', outbound: 'vless', bridge_port: 1, expected_exit_ip: '1.1.1.1' }, { id: 'b', kind: 'cascade', from: 'y', to: 'x', outbound: 'vless', bridge_port: 2, expected_exit_ip: '1.1.1.2' }], firewall: { admin_allow_from: [] } } as Topology;
  it('removeLink убирает связь по индексу', () => expect(removeLink(base, 0).links.map((l) => l.id)).toEqual(['b']));
  it('patchLink убирает пустые service_user и thresholds', () => {
    const l = patchLink(base.links[0], { service_user: 'u', thresholds: { failure: 2 } });
    expect(l.service_user).toBe('u');
    const c = patchLink(l, { service_user: '', thresholds: { failure: undefined } });
    expect('service_user' in c).toBe(false);
    expect('thresholds' in c).toBe(false);
  });
  it('patchMonitoring убирает пустое и пустой раздел', () => {
    const t = patchMonitoring(base, { points: ['m'], interval_seconds: 60, thresholds: { failure: 3 } });
    expect(t.monitoring).toEqual({ points: ['m'], interval_seconds: 60, thresholds: { failure: 3 } });
    const t2 = patchMonitoring(patchMonitoring(t, { points: [], interval_seconds: undefined }), { thresholds: { failure: undefined } });
    expect('monitoring' in t2).toBe(false);
  });
  it('patchBackups: пустое убирает ключ, пустые retention и раздел исчезают', () => {
    const t = patchBackups(base, { schedule: '0 4 * * *', retention: { daily: 5 }, telegram: false });
    expect(t.backups).toEqual({ schedule: '0 4 * * *', retention: { daily: 5 }, telegram: false });
    const t2 = patchBackups(patchBackups(t, { schedule: ' ', telegram: undefined }), { retention: { daily: undefined } });
    expect('backups' in t2).toBe(false);
    expect(patchBackups(base, { local_dir: '/srv/b', retention: { daily: 0 } }).backups).toEqual({ local_dir: '/srv/b', retention: { daily: 0 } });
  });
  it('patchMaintenance задаёт и убирает окно', () => {
    expect(patchMaintenance(base, 45).maintenance).toEqual({ update_window_minutes: 45 });
    expect(patchMaintenance(base, 0).maintenance).toEqual({ update_window_minutes: 0 });
    expect('maintenance' in patchMaintenance(patchMaintenance(base, 45), undefined)).toBe(false);
  });
  it('setDeadman задаёт и очищает, пустой notifications уходит', () => {
    const t = setDeadman(base, ' https://hc.example/p ');
    expect(t.notifications).toEqual({ deadman_url: 'https://hc.example/p' });
    expect('notifications' in setDeadman(t, '')).toBe(false);
  });
  it('r8Issues отбирает только R8', () => {
    const mk = (rule: string) => ({ rule, severity: 'warning', path: 'p', message: 'm', hint: '' }) as Issue;
    expect(r8Issues([mk('R1'), mk('R8')])).toHaveLength(1);
  });
});

describe('бэкапы и обновления', () => {
  it('missingTables: таблицы из missing_tables всех проверок, мусор даёт пустой список', () => {
    expect(missingTables(JSON.stringify([{ name: 'a', ok: true, missing_tables: ['x', 'y'] }, { name: 'b', ok: true }]))).toEqual(['x', 'y']);
    expect(missingTables('не json')).toEqual([]);
    expect(missingTables(null)).toEqual([]);
  });
  it('fmtBytes', () => {
    expect(fmtBytes(null)).toBe('—');
    expect(fmtBytes(512)).toBe('512 Б');
    expect(fmtBytes(1536)).toBe('1.5 КБ');
    expect(fmtBytes(5 * 1024 ** 3)).toBe('5.0 ГБ');
  });
  it('shortDigest, pct', () => {
    expect(shortDigest(`sha256:${'a'.repeat(64)}`)).toBe('a'.repeat(12));
    expect(shortDigest(null)).toBe('—');
    expect(pct(50, 200)).toBe(25);
    expect(pct(5, 0)).toBe(0);
  });
  it('needsDecision и countUpdates', () => {
    const img = (status: UpdateImage['status']): UpdateImage => ({ adopted: [], image: 'i', role: 'r', current_tag: '1', current_digest: null, pin_id: null, available_tag: '2', available_digest: null, verified: true, checked_at: null, error: null, status });
    const m = { module: 'm', auto_update: false, allow_latest: false, updating: false, roles: [{ role: 'r', migrates_on_start: true, auto_update_risk: false, images: [img('update_available'), img('unknown'), img('current')] }], last_update: null, pending: [{ id: 1, status: 'failed', error: null, details: { needs_restore: true, backup_id: 4 } }] } satisfies UpdateModule;
    expect(needsDecision(m)).toBe(true);
    expect(needsDecision({ ...m, pending: [] })).toBe(false);
    expect(countUpdates([m])).toBe(1);
  });
});

describe('updateResultKey', () => {
  it('снятый needs_restore: откат или отметка вручную; прочие итоги как есть', () => {
    expect(updateResultKey({ result: 'needs_restore', needs_restore: false })).toBe('restored');
    expect(updateResultKey({ result: 'needs_restore', needs_restore: false, resolved_manually: true })).toBe('resolved_manually');
    expect(updateResultKey({ result: 'needs_restore', needs_restore: true })).toBe('needs_restore');
    expect(updateResultKey({ result: 'succeeded' })).toBe('succeeded');
  });
});

it('roleTitles: название из манифеста; одноимённые роли разных модулей различает только модуль', () => {
  const m = (id: string, name: string, title: string): ModuleInfo => ({ id, title: id, version: '1', config_schema: null, roles: [{ name, title, optional: false }] });
  const title = roleTitles([m('ingress-a', 'ingress', 'Сервер A'), m('ingress-b', 'ingress', 'Сервер B'), m('p', 'panel', 'Панель')]);
  expect([title('panel'), title('ingress'), title('ingress', 'ingress-b'), title('нет')]).toEqual(['Панель', 'ingress', 'Сервер B', 'нет']);
});

describe('принятие установок', () => {
  const role = (name: string, domain?: string, placement?: string) => ({ name, optional: false, placement, ...(domain ? { expose: { domain_key: domain } } : {}) });
  const modules = [
    { id: 'rw', version: '1', config_schema: null, roles: [role('panel', 'panel'), role('node')] },
    { id: 'bot', version: '1', config_schema: null, roles: [role('bot', 'bot'), role('cabinet', 'cabinet')] },
    { id: 'bk', version: '1', config_schema: null, roles: [role('backup', undefined, 'has-backup')] },
  ] as ModuleInfo[];
  const empty: Topology = { version: 1, servers: [], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
  const entry = (project: string, ...roles: string[]) => ({ entry: { project, run_directory: `/opt/${project}`, files: ['c.yml'], level: 'observe' as const, roles: Object.fromEntries(roles.map((r) => [r, { containers: [r] }])) } });

  it('принятие добавляет сервер, роль, внешний ingress, модули и единственный найденный домен', () => {
    const t = adoptRoles(empty, modules, 'main', entry('remnawave', 'panel'), { panel: ['p.example.com'] });
    expect(t).toMatchObject({ servers: [{ id: 'main', roles: ['panel'], ingress: 'external', adopted: [{ project: 'remnawave' }] }], modules: { rw: {}, bk: {} }, domains: { panel: 'p.example.com' } });
    expect(empty.servers).toEqual([]);
    const two = adoptRoles(t, modules, 'main', entry('tg', 'bot'), { bot: ['a.example.com', 'b.example.com'] });
    expect(two.domains).toEqual({ panel: 'p.example.com' }); // доменов два: выбирает администратор
    expect(two.servers[0].adopted).toHaveLength(2);
    // нода ничего не публикует: ingress не трогается; заданный ingress, домен и параметры модуля не затираются
    expect(adoptRoles(empty, modules, 'n', entry('remnanode', 'node'), {}).servers[0].ingress).toBeUndefined();
    const mine = adoptRoles({ ...empty, modules: { rw: { auto_update: true } }, domains: { panel: 'old.example.com' }, servers: [{ id: 'main', roles: [], ingress: 'nginx' }] }, modules, 'main', entry('remnawave', 'panel'), { panel: ['p.example.com'] });
    expect(mine).toMatchObject({ modules: { rw: { auto_update: true } }, domains: { panel: 'old.example.com' }, servers: [{ ingress: 'nginx' }] });
  });
  it('снятие последней роли убирает запись, внешний ingress и модуль; модуль с ролями на других серверах остаётся', () => {
    let t = adoptRoles(empty, modules, 'main', entry('remnawave', 'panel'), {});
    t = adoptRoles(t, modules, 'main', { static: { role: 'cabinet', root: '/srv/cabinet' } }, {});
    t = adoptRoles(t, modules, 'n', entry('remnanode', 'node'), {});
    const one = removeService(t, modules, 'main', 'panel');
    expect(one.servers[0]).toEqual({ id: 'main', roles: ['cabinet'], ingress: 'external', adopted: [], adopted_static: [{ role: 'cabinet', root: '/srv/cabinet' }] });
    expect(Object.keys(one.modules).sort()).toEqual(['bk', 'bot', 'rw']);
    const none = removeService(one, modules, 'main', 'cabinet');
    expect(none.servers[0].ingress).toBeUndefined();
    expect(none.modules.bot).toBeUndefined();
  });
  it('роль, занятая Orbit или другим проектом, для принятия недоступна', () => {
    const s = { id: 'n', roles: ['node', 'bot'], adopted: [entry('bot1', 'bot').entry] };
    expect(roleTaken(s, 'x', ['node'])).toBe('node');
    expect(roleTaken(s, 'bot2', ['bot'])).toBe('bot');
    expect(roleTaken(s, 'bot1', ['bot'])).toBeUndefined();
    expect(roleTaken(undefined, 'x', ['node'])).toBeUndefined();
  });
  it('снятие убирает домен роли и модуль; отмена снятия возвращает всё', () => {
    const t = adoptRoles(empty, modules, 'main', { entry: { ...entry('tg', 'bot').entry, level: 'manage' } }, { bot: ['b.example.com'] });
    t.servers[0].role_config = { bot: { a: 1 } };
    const off = removeService(t, modules, 'main', 'bot');
    expect(off).toMatchObject({ domains: {}, servers: [{ roles: [] }] });
    expect(off.modules.bot).toBeUndefined();
    expect(restoreAdopted(off, t, modules, 'main', t.servers[0].adopted![0])).toEqual(t);
    // показать параметры модуля без сервисов негде, а его обязательные поля не дали бы сохранить черновик
    expect(removeService({ ...t, modules: { bot: { config: { x: 1 } } } }, modules, 'main', 'bot').modules).toEqual({});
  });
  it('уровень меняется у одного проекта; частично распознанный и проект с несколькими ролями на «Управление» не переводятся', () => {
    const t = adoptRoles(adoptRoles(empty, modules, 'main', entry('a', 'panel'), {}), modules, 'main', entry('b', 'bot'), {});
    expect(setLevel(t, 'main', 'b', 'manage').servers[0].adopted!.map((a) => a.level)).toEqual(['observe', 'manage']);
    const ok = entry('a', 'panel').entry;
    expect(manageRefusal(ok, undefined)).toContain('Принять существующую установку');
    expect(manageRefusal(ok, { name: 'a', status: 'recognized', notes: [] })).toBeNull();
    expect(manageRefusal(ok, { name: 'a', status: 'partial', notes: ['нет БД'] })).toContain('нет БД');
    expect(manageRefusal(entry('a', 'panel', 'node').entry, undefined)).toContain('несколько ролей');
  });
});

describe('порты Docker на экране Файрвол', () => {
  const drop = '-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080 -j DROP';
  const state = (chain: string[], block: string[] | null = null) => ({
    ipv6: true,
    docker: { backend: 'iptables', ip_forward: true, published: [{ container: 'a', port: 8080, proto: 'tcp' as const, host_ip: '0.0.0.0' }], user_chain: { v4: chain, v6: null }, after: { v4: { block }, v6: { block: null } } },
  }) as unknown as FirewallState;
  it('состояние по живой цепочке; отмеченный и закрытый порт без публикации тоже в списке', () => {
    expect(dockerPortRows(state([]))).toMatchObject([{ port: 8080, state: 'open', entry: undefined }]);
    const rows = dockerPortRows(state([drop], [drop.replace('8080', '9000')]), [{ port: 53, proto: 'udp' }]);
    expect(rows.map((r) => [r.port, r.state, r.publications.length, !!r.entry])).toEqual([[8080, 'closed', 1, false], [53, 'open', 0, true], [9000, 'open', 0, false]]);
  });
  it('флажок сохраняет allow_from соседей', () => {
    const list = [{ port: 1, proto: 'tcp' as const, allow_from: ['10.0.0.1'] }];
    expect(toggleClose(list, 2, 'tcp', true)).toEqual([...list, { port: 2, proto: 'tcp' }]);
    expect(toggleClose(list, 1, 'tcp', true)).toEqual(list);
    expect(toggleClose(list, 1, 'tcp', false)).toEqual([]);
  });
});

describe('различия ревизии', () => {
  it('unified diff отдельно, шаги строкой; пустой diff не показывается', () => {
    expect(revisionDiff(JSON.stringify({ topology: '+a', steps: ['s1'] }))).toEqual({ diffs: ['+a'], rows: [{ key: 'steps', value: ['s1'] }] });
    expect(revisionDiff(JSON.stringify({ allow: { from: ['a'], to: ['a', 'b'] } })).rows).toEqual([{ key: 'allow', value: 'a → a, b' }]);
    expect(revisionDiff(JSON.stringify({ diff: '' }))).toEqual({ diffs: [], rows: [] });
    expect(revisionDiff('{}')).toEqual({ diffs: [], rows: [] });
  });
  it('настройки: «было → стало», в том числе соседние from и to', () => {
    expect(revisionDiff(JSON.stringify({ notify_success: { from: false, to: true }, topic_id: null })).rows).toEqual([{ key: 'notify_success', value: 'нет → да' }, { key: 'topic_id', value: '—' }]);
    expect(revisionDiff(JSON.stringify({ module: 'm', from: '1', to: '2' })).rows).toEqual([{ key: 'module', value: 'm' }, { key: 'version', value: '1 → 2' }]);
  });
  it('неизвестная форма остаётся как есть', () => {
    expect(revisionDiff('[1]').raw).toBe('[1]');
    expect(revisionDiff('не json').raw).toBe('не json');
  });
});

describe('секреты при откате', () => {
  const secrets = [{ module: 'a', path: ['token'], name: 'A' }, { module: 'i', path: ['certs', 'x.example', 'key'], name: 'K' }];
  it('вписывает по path в копию, исходную не меняет', () => {
    const t = { modules: { a: {}, i: { config: { certs: { 'x.example': { fullchain: 'f' } } } } } } as unknown as Topology;
    const before = structuredClone(t);
    expect(withSecrets(t, secrets, ['v1', 'v2']).modules).toEqual({ a: { config: { token: 'v1' } }, i: { config: { certs: { 'x.example': { fullchain: 'f', key: 'v2' } } } } });
    expect(t).toEqual(before);
  });
  it('не пишет в прототипы и не создаёт чужих ключей', () => {
    const t = { modules: { a: { config: {} } } } as unknown as Topology;
    const bad = [['__proto__', 'polluted'], ['constructor', 'prototype', 'polluted'], ['__proto__'], ['constructor'], ['missing', 'key']].map((path) => ({ module: 'a', path, name: 'N' }));
    expect(withSecrets(t, [...bad, { module: 'constructor', path: ['x'], name: 'N' }], ['v', 'v', 'v', 'v', 'v', 'v'])).toEqual(t);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it('многострочное поле берётся из схемы модуля', () => {
    const schema = { properties: { certs: { additionalProperties: { properties: { key: { 'ui:widget': 'textarea' } } } } } };
    expect(markMultiline(secrets, [{ id: 'i', title: 'i', version: '1', roles: [], config_schema: schema }]).map((s) => s.multiline)).toEqual([false, true]);
  });
});

describe('экспорт и импорт', () => {
  const view = (status: ExportView['status'], address = 'git@h:o/r.git') => ({ status, address }) as ExportView;
  it('«Обзор» молчит о ненастроенном и исправном экспорте', () => {
    for (const s of ['ok', 'pending', 'waiting_apply', 'off'] as const) expect(exportProblem(view(s), false)).toBeNull();
    expect(exportProblem(view('no_key', ''), false)).toBeNull();
    expect(exportProblem(view('error'), false)).toContain('Отправка не удалась');
  });
  it('приостановка из-за идущего импорта не дублируется', () => {
    expect(exportProblem(view('hold'), true)).toBeNull();
    expect(exportProblem(view('hold'), false)).not.toBeNull();
  });
  it('тело запроса импорта по источнику', () => {
    expect(importBody('git', {})).toEqual({ git: true });
    expect(importBody('files', { topology: 't' })).toEqual({ topology: 't' });
    expect(importBody('files', { topology: 't', settings: 's' })).toEqual({ topology: 't', settings: 's' });
    expect(typeof importBody('files', { settings: 's' })).toBe('string');
    expect(importBody('export', { exported: '{"format":"orbit-export","version":1,"revision":3,"files":{}}' })).toEqual({ export: { format: 'orbit-export', version: 1, files: {} } });
    expect(typeof importBody('export', { exported: 'не json' })).toBe('string');
    expect(typeof importBody('export', { exported: '[]' })).toBe('string');
  });
  it('подсказка добавляется только к известным кодам', () => {
    expect(withHint('м', 'busy')).toBe('м. Дождитесь конца и повторите.');
    expect(withHint('м', 'toString')).toBe('м');
    expect(withHint('м', undefined)).toBe('м');
  });
  it('«как в файле» с custom недоступен, пока здесь другой способ', () => {
    expect(certFileBlocked({ choose: { cert_mode: { file: 'custom', current: 'acme' } }, errors: [] })).toBe(true);
    expect(certFileBlocked({ choose: { cert_mode: { file: 'acme', current: 'custom' } }, errors: [] })).toBe(false);
    expect(certFileBlocked({ choose: {}, errors: [issue('modules.ingress-nginx.config.custom_certs')] })).toBe(true);
    expect(certFileBlocked({ choose: {}, errors: [issue('modules.ingress-nginx.config.custom_certs.a')] })).toBe(false);
  });
  it('варианты хука сохраняют тип значения', () => {
    expect(optionItems([{ const: 'u', title: 'Профиль' }, 5, null, {}])).toEqual([{ value: 'u', title: 'Профиль' }, { value: 5, title: '5' }]);
    expect(optionItems(undefined)).toEqual([]);
  });
  it('выбор предлагается только отложенным ролям с обязательными полями', () => {
    const modules = [{ id: 'm', title: 'm', version: '1', config_schema: null, roles: [{ name: 'node', title: 'node', optional: false, config_schema: { required: ['profile'] } }, { name: 'x', optional: false }] }] as ModuleInfo[];
    const d = (role?: string, server?: string) => ({ role, server, reason: '', kept: false });
    expect(roleChoices([d('node', 'de1'), d('x', 'de1'), d()], modules)).toEqual([{ server: 'de1', role: 'node', module: 'm', fields: ['profile'] }]);
  });
});

describe('замечания ревью экспорта и импорта', () => {
  const modules = [{ id: 'm', title: 'm', version: '1', config_schema: null, roles: [{ name: 'node', title: 'node', optional: false, config_schema: { required: ['profile'] } }] }] as ModuleInfo[];
  const deferred = [{ server: 'de1', role: 'node', link: undefined, reason: '', kept: false }, { link: 'a-b', reason: '', kept: false }];

  it('сделанный выбор остаётся на экране и после того, как роль и каскад перестали быть отложенными', () => {
    const saved = { roles: { 'de1/node': { profile: 'p1' } }, service_users: { 'a-b': 'u' } };
    const want = { roles: [{ server: 'de1', role: 'node', module: 'm', fields: ['profile'], saved: { profile: 'p1' } }], links: [{ link: 'a-b', saved: 'u' }] };
    expect(choiceTargets([], saved, modules)).toEqual(want);
    expect(choiceTargets(deferred, saved, modules)).toEqual(want);
    expect(choiceTargets(deferred, {}, modules).links).toEqual([{ link: 'a-b', saved: undefined }]);
  });
  it('выбор роли отправляется, только когда заполнены все поля и что-то изменилось', () => {
    expect(roleValues(['a', 'b'], undefined, { a: 1 })).toBeNull();
    expect(roleValues(['a', 'b'], undefined, { a: 1, b: 2 })).toEqual({ a: 1, b: 2 });
    expect(roleValues(['a'], { a: 1 }, {})).toBeNull();
    expect(roleValues(['a'], { a: 1 }, { a: 2 })).toEqual({ a: 2 });
  });
  it('«настройки совпадают» только когда различий нет совсем', () => {
    const d = { changes: [], versions: [], windows: [], windows_skipped: [] } as unknown as SettingsDiff;
    expect(settingsNothing(d)).toBe(text.import.nothing);
    expect(settingsNothing({ ...d, versions: [{ apply: false }] } as unknown as SettingsDiff)).toBe(text.import.nothingHere);
    expect(settingsNothing({ ...d, windows_skipped: [{ title: 'w', reason: 'r' }] })).toBe(text.import.nothingHere);
    expect(settingsNothing({ ...d, versions: [{ apply: true }] } as unknown as SettingsDiff)).toBeNull();
  });
  it('старый кандидат не уходит в черновик, во время сохранения выбор заблокирован', () => {
    const idle = { calculating: false, stale: false, saving: false };
    expect(candidateLock(idle)).toEqual({ choose: false, place: false });
    expect(candidateLock({ ...idle, calculating: true })).toEqual({ choose: true, place: true });
    expect(candidateLock({ ...idle, stale: true })).toEqual({ choose: false, place: true });
    expect(candidateLock({ ...idle, saving: true })).toEqual({ choose: true, place: true });
  });
  it('состояние экспорта перечитывается в фоне и после ошибки действия', async () => {
    const delay = (status: ExportView['status']) => pollDelay({ status } as ExportView);
    expect(delay('pending')).toBe(5000);
    // прошедшая «следующая попытка» не должна висеть на экране
    expect(delay('error')).toBeGreaterThan(5000);
    expect(delay('unknown')).toBe(delay('error'));
    expect(delay('ok')).toBeNull();
    expect(pollDelay(null)).toBeNull();
    let reloads = 0;
    const reload = async () => { reloads++; throw new Error('нет связи'); };
    await expect(reloadOnError(async () => 'ok', reload)).resolves.toBe('ok');
    expect(reloads).toBe(0);
    await expect(reloadOnError(async () => { throw new Error('отказ'); }, reload)).rejects.toThrow('отказ');
    expect(reloads).toBe(1);
  });
  it('предупреждения не повторяют состояние и текст ошибки', () => {
    const w = (code: string) => ({ code, message: code });
    const v = { status: 'occupied', error: 'e', warnings: [w('occupied'), w('failed'), w('komodo_toml')] } as ExportView;
    expect(extraWarnings(v).map((x) => x.code)).toEqual(['komodo_toml']);
  });
  it('перед подсказкой ставится точка', () => expect(withHint('Komodo не ответил', 'komodo_unavailable')).toBe('Komodo не ответил. Повторите позже.'));
});

describe('перевыпуск секрета', () => {
  const fail = (status?: number, code?: string) => rotateFailure(status, code, 'm', 'lost');
  it('отказом считается только ясный ответ, остальное: исход неизвестен', () => {
    expect(fail(409, 'busy')).toEqual({ kind: 'error', text: 'm' });
    expect(fail(404, 'not_found').kind).toBe('error');
    expect(fail(502, 'rotate_failed').kind).toBe('error');
    expect(fail(502, 'outcome_unknown')).toEqual({ kind: 'unknown', text: 'm' });
  });
  it('обрыв связи, 500 и 504: подсказка вместо технического текста', () => {
    for (const r of [fail(), fail(500, 'Internal Server Error'), fail(504)]) expect(r).toEqual({ kind: 'unknown', text: 'lost' });
  });
  it('пустое тело 200 и незнакомый status: исход неизвестен', () => {
    for (const body of [{}, null, { status: 'done' }, { status: 'other', message: 'm' }]) expect(rotateSuccess(body, 'lost')).toEqual({ kind: 'unknown', text: 'lost' });
    expect(rotateSuccess({ status: 'planned', message: 'm' }, 'lost')).toEqual({ kind: 'planned', text: 'm' });
  });
  it('заголовок не повторяет начало сообщения', () => {
    expect(labelled('Перевыпущен', 'Перевыпущен, прежний ключ отозван')).toBe('Перевыпущен, прежний ключ отозван.');
    expect(labelled('Не перевыпущен', 'm')).toBe('Не перевыпущен. m.');
  });
});

describe('подтверждение и подсказки перевыпуска', () => {
  it('называет секрет, потребителя и когда сменится ключ', () => {
    const now = text.secrets.confirm('Ключ', 'бот', 'now');
    expect(now).toContain('«Ключ»');
    expect(now).toContain('бот');
    expect(now).toContain('действует сразу');
    expect(text.secrets.confirm('Ключ', 'бот', 'plan')).toContain('отменить его здесь нельзя');
  });
  it('повтор: про ещё один ключ говорится только там, где он выпускается сразу', () => {
    expect(text.secrets.lost('now')).toContain('ещё один ключ');
    expect(text.secrets.lost('plan')).not.toContain('ещё один ключ');
  });
});

describe('обновление Orbit', () => {
  const found = { version: '1.1.0', prerelease: false, signed: true, commit: null, image: 'i', modules: [], url: 'u' };
  const view = (p: Partial<OrbitState>) => orbitReleaseView({ image: null, version: '1.0.0', status: 'current', checked_at: '2026-12-25T00:00:00Z', error: null, available: null, ...p });
  it('непроверенное не выдаётся за «обновлений нет»', () => {
    expect(view({ status: 'unknown', checked_at: null })).toMatchObject({ kind: 'never', offer: null });
    const failed = view({ status: 'unknown', error: 'лимит GitHub' });
    expect(failed).toMatchObject({ kind: 'failed', offer: null });
    expect(failed.text).toContain('лимит GitHub');
    expect(view({ status: 'unknown', error: 'e', available: found })).toMatchObject({ kind: 'failed', offer: null });
    expect(view({}).kind).toBe('current');
  });
  it('предлагается только подписанный релиз', () => {
    expect(view({ status: 'update_available', available: found }).offer).toBe('1.1.0');
    const unsigned = view({ status: 'unknown', error: 'подпись неверна', available: { ...found, signed: false } });
    expect(unsigned).toMatchObject({ kind: 'unsigned', offer: null });
    expect(unsigned.text).toContain('подпись неверна');
  });
  it('неподписанный образ: план только с отдельным согласием', () => {
    const f = { komodo: false, needUnverified: false, unverifiedOk: false, unsignedOk: false };
    expect(canPlanController({ ...f, image: undefined })).toBe(false);
    expect(canPlanController({ ...f, image: { signed: true } })).toBe(true);
    for (const image of [{ signed: false }, {}]) {
      expect(needsUnsignedOk(image)).toBe(true);
      expect(canPlanController({ ...f, image })).toBe(false);
      expect(canPlanController({ ...f, image, unsignedOk: true })).toBe(true);
    }
    expect(canPlanController({ ...f, komodo: true, needUnverified: true, image: undefined })).toBe(false);
  });
  it('отказ и неизвестный исход', () => {
    expect(updateOutcome(422, 'unsigned')).toBe('refused');
    expect(updateOutcome(409, 'busy')).toBe('refused');
    expect(updateOutcome(502, 'komodo_unavailable')).toBe('refused');
    for (const [s, c] of [[undefined, undefined], [502, undefined], [500, 'Internal Server Error'], [504, undefined]] as const) expect(updateOutcome(s, c)).toBe('unknown');
  });
  it('расширения файла образа', () => {
    for (const n of ['a.tar', 'orbit-image-1.0.0.tar.gz', 'a.TGZ']) expect(isImageFile(n)).toBe(true);
    for (const n of ['a.gz', 'a.zip', 'a.tar.xz', 'tar']) expect(isImageFile(n)).toBe(false);
  });
  it('ссылка на исходники этой версии', () => {
    expect(sourceRef('1.0.0').code).toBe('https://github.com/RoyMan810/Orbit/tree/v1.0.0');
    expect(sourceRef('1.0.0-dev').code).toBe('https://github.com/RoyMan810/Orbit');
  });
});

describe('опрос хода обновления', () => {
  const w = { procedureId: null, after: 3 };
  const st = (running: boolean, procedure_id: number | null, last: number | null) => ({ state: { running, procedure_id, last: last === null ? null : { procedure_id: last } } });
  it('401: войти заново; обрыв и 502: ждать', () => {
    expect(watchStep(w, { status: 401 })).toEqual({ next: 'relogin' });
    for (const status of [undefined, 502]) expect(watchStep(w, { status })).toEqual({ next: 'wait', watch: w, lost: true });
  });
  it('копия ещё делается: номера нет, затем он появляется', () => {
    expect(watchStep(w, st(true, null, 3))).toEqual({ next: 'wait', watch: w, lost: false });
    expect(watchStep(w, st(true, 7, 3))).toEqual({ next: 'wait', watch: { procedureId: 7, after: 3 }, lost: false });
  });
  it('итог: новый last без номера или не меньше своего номера', () => {
    expect(watchStep(w, st(false, null, 4))).toEqual({ next: 'done' });
    expect(watchStep(w, st(false, null, 3)).next).toBe('wait');
    expect(watchStep({ procedureId: 7, after: 3 }, st(false, null, 6)).next).toBe('wait');
    expect(watchStep({ procedureId: 7, after: 3 }, st(false, null, 7))).toEqual({ next: 'done' });
    expect(watchStep({ procedureId: 7, after: 3 }, st(false, null, null)).next).toBe('wait');
  });
});

describe('выбор источника SSH', () => {
  const base: Topology = { version: 1, servers: [], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
  it('по умолчанию не выбрано; список, любой адрес и унаследованное значение; порт сервера сохраняется', () => {
    expect(sshChoice(base, 'x')).toEqual({ mode: null, list: [], inherited: false });
    expect(sshChoice({ ...base, firewall: { admin_allow_from: ['192.0.2.1'] } }, 'x')).toEqual({ mode: 'list', list: ['192.0.2.1'], inherited: true });
    const any = setSshAllow(setFwPerServer(base, 'x', { ssh: { port: 2200 } }), 'x', ['0.0.0.0/0']);
    expect(sshChoice(any, 'x')).toMatchObject({ mode: 'any', inherited: false });
    expect(any.firewall.per_server).toEqual({ x: { ssh: { port: 2200, allow_from: ['0.0.0.0/0'] } } });
    expect(sshChoice(setSshAllow(base, 'x', []), 'x').mode).toBe('list');
  });
});

describe('changeSummary', () => {
  const role = (name: string, title: string, domain_key?: string) => ({ name, title, optional: false, ...(domain_key ? { expose: { domain_key } } : {}) });
  const module = (id: string, title: string, roles: ModuleInfo['roles']): ModuleInfo => ({ id, title, version: '1', roles, config_schema: null });
  const modules = [
    module('ingress-nginx', 'nginx', [role('ingress', 'Веб-сервер nginx')]),
    module('ingress-caddy', 'Caddy', [role('ingress', 'Веб-сервер Caddy')]),
    module('remnawave', 'Remnawave', [role('panel', 'Панель Remnawave', 'panel'), role('node', 'Нода Remnawave')]),
  ];
  const topo = (servers: Topology['servers'], p: Partial<Topology> = {}): Topology => ({ version: 1, servers, modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] }, ...p });
  const applied = topo([{ id: 'node-main', roles: ['controller'] }, { id: 'node-de', roles: ['node'] }], { modules: { remnawave: {} } });
  const diff = (t: Topology) => changeSummary(applied, t, modules);

  it('порядок сервисов отличием не считается, лишний и недостающий считаются', () => {
    const [a, b, less] = [['panel', 'node', 'ingress'], ['ingress', 'panel', 'node'], ['panel', 'node']].map((roles) => topo([{ id: 'main', roles }]));
    expect(draftDiffers(a, b)).toBe(false);
    expect(changeSummary(a, b, modules)).toEqual([]);
    expect(draftDiffers(less, a)).toBe(true);
    expect(a.servers[0].roles).toEqual(['panel', 'node', 'ingress']);
    // остальные списки, как и прежде, с порядком
    expect(draftDiffers({ ...a, firewall: { admin_allow_from: ['1.1.1.1', '2.2.2.2'] } }, { ...a, firewall: { admin_allow_from: ['2.2.2.2', '1.1.1.1'] } })).toBe(true);
  });
  it('без отличий пусто, порядок ключей не важен', () => {
    expect(diff(structuredClone(applied))).toEqual([]);
    expect(diff(Object.fromEntries(Object.entries(applied).reverse()) as Topology)).toEqual([]);
  });
  it('сервис с доменом: одна строка, домен отдельно не назван', () => {
    const t = { ...applied, servers: [{ id: 'node-main', roles: ['controller', 'panel'] }, applied.servers[1]], domains: { panel: 'p.example.com' } };
    expect(diff(t)).toEqual(['Добавлен сервис: Панель Remnawave (node-main)']);
  });
  it('убранный сервер: его сервисы и их модули отдельно не названы', () => {
    expect(diff({ ...applied, servers: [applied.servers[0]], modules: {} })).toEqual(['Убран сервер: node-de']);
  });
  it('ничего не применялось: всё новое', () => {
    expect(changeSummary(null, applied, modules)).toEqual(['Добавлен сервер: node-main', 'Добавлен сервис: Контроллер Orbit (node-main)', 'Добавлен сервер: node-de', 'Добавлен сервис: Нода Remnawave (node-de)']);
    expect(changeSummary(null, topo([]), modules)).toEqual([]);
  });
  it('правки полей названы без ключей из кода; любое отличие даёт хотя бы одну строку', () => {
    const [main, de] = applied.servers;
    expect(diff({ ...applied, servers: [{ ...main, address: '203.0.113.1' }, { ...de, role_config: { node: { port: 1 } } }] })).toEqual(['Изменён адрес сервера: node-main', 'Изменён сервис: Нода Remnawave (node-de)']);
    expect(diff({ ...applied, domains: { panel: 'x.example.com', controller: 'o.example.com' } })).toEqual(['Изменён домен: Панель Remnawave', 'Изменён домен: Контроллер Orbit']);
    expect(diff({ ...applied, modules: { remnawave: { auto_update: true } }, firewall: { admin_allow_from: ['198.51.100.7'], per_server: { 'node-de': { manage: true } } } }))
      .toEqual(['Изменены общие параметры: Remnawave', 'Изменены адреса администратора', 'Изменён файрвол: node-de']);
    expect(diff({ ...applied, servers: [de, main] })).toEqual(['Другие изменения']);
    expect(diff({ ...applied, backups: { telegram: true }, monitoring: { interval_seconds: 60 }, maintenance: { update_window_minutes: 5 }, notifications: { deadman_url: 'https://x' } })).toHaveLength(4);
  });
  it('каскады: убран, изменён, добавлен', () => {
    const l = (id: string, bridge_port = 1) => ({ id, kind: 'cascade' as const, from: 'a', to: 'b', outbound: 'vless' as const, bridge_port, expected_exit_ip: '' });
    expect(changeSummary(topo([], { links: [l('one'), l('two')] }), topo([], { links: [l('two', 2), l('three')] }), [])).toEqual(['Убран каскад: one', 'Изменён каскад: two', 'Добавлен каскад: three']);
  });
});

describe('draftDiffers', () => {
  const a: Topology = { version: 1, servers: [{ id: 'm', roles: ['x', 'y'] }], modules: {}, domains: {}, links: [], firewall: { admin_allow_from: [] } };
  it('порядок ключей и сервисов не важен, порядок в других списках важен', () => {
    expect(draftDiffers(Object.fromEntries(Object.entries(a).reverse()) as Topology, a)).toBe(false);
    expect(draftDiffers({ ...a, servers: [{ id: 'm', roles: ['y', 'x'] }] }, a)).toBe(false);
    expect(draftDiffers({ ...a, servers: [{ id: 'm', roles: ['y'] }] }, a)).toBe(true);
    const two = [{ id: 'm', roles: ['x', 'y'] }, { id: 'n', roles: [] }];
    expect(draftDiffers({ ...a, servers: two }, { ...a, servers: two.toReversed() })).toBe(true);
  });
  it('ничего не применялось: пустой черновик не изменение', () => {
    expect(draftDiffers(a, null)).toBe(true);
    expect(draftDiffers({ ...a, servers: [] }, null)).toBe(false);
  });
});

describe('fieldHref: поле ошибки плана ведёт на экран, где его правят', () => {
  const role = (name: string, p: object = {}) => ({ name, title: name, optional: false, ...p });
  const mods: ModuleInfo[] = [{ id: 'ingress-nginx', title: 'nginx', version: '1', config_schema: null, roles: [role('ingress')] },
    { id: 'm', title: 'M', version: '1', config_schema: null, roles: [role('web', { expose: { domain_key: 'panel' } }), role('agent')] }];
  const t = { version: 1, servers: [{ id: 'main', roles: ['controller', 'ingress'], ingress: 'nginx' }, { id: 'n 1', roles: ['ingress', 'agent', 'web'], ingress: 'nginx' }], modules: { m: {} }, domains: {}, links: [], firewall: { admin_allow_from: [] } } as Topology;
  const at = (p: string) => fieldHref(p, t, mods);
  it('поля сервера: его страница и карточка', () => {
    expect(['servers[1].address', 'servers[1].ingress', 'servers[1].roles[0]', 'servers[1].roles[2]', 'servers[1].role_config.agent.port', 'servers[1].roles', 'servers[1]'].map(at))
      .toEqual(['/servers/n%201#address', '/servers/n%201#sites', '/servers/n%201#sites', '/servers/n%201#service-web', '/servers/n%201#service-agent', '/servers/n%201', '/servers/n%201']);
  });
  it('домен и общие параметры: карточка сервиса, который их показывает', () => {
    expect(['domains.panel', 'domains.controller', 'domains.komodo', 'modules.m.config.token'].map(at)).toEqual(['/servers/n%201#service-web', '/servers/main#service-controller', '/servers/main#service-controller', '/servers/n%201#service-web']);
  });
  it('параметры модулей со своим экраном: сертификаты, мониторинг, копии, обновления', () => {
    const own: ModuleInfo[] = [...mods, { id: 'b', title: 'b', version: '1', config_schema: null, roles: [role('backup', { placement: 'has-backup' })] },
      { id: 'w', title: 'w', version: '1', config_schema: null, roles: [role('monitoring')] }];
    expect(['modules.ingress-nginx.config.x', 'modules.ingress-nginx', 'modules.w.config.port', 'modules.b', 'modules.m.auto_update', 'modules.ingress-nginx.allow_latest', 'firewall.admin_allow_from[0]'].map((p) => fieldHref(p, t, own)))
      .toEqual(['/settings#certificates', '/settings#certificates', '/monitoring#ports', '/backups', '/updates', '/updates', '/settings#access']);
  });
  it('имя каскада, имя сервера, поле без формы и неизвестное поле раздела: экран раздела', () => {
    expect(['links[0].id', 'links[1].kind', 'backups.foo', 'servers[1].id'].map(at)).toEqual(['/cascades', '/cascades', '/backups', '/servers/n%201']);
  });
  it('домен без сервиса: «Сайты» сервера Orbit; незнакомое поле: «Серверы», а не убранные экраны', () => {
    expect(['domains.lost', 'modules.zz', 'servers[7].address', ''].map(at)).toEqual(['/servers/main#sites', '/servers', '/servers', '/servers']);
    expect(fieldHref('domains.lost', { ...t, servers: [] }, mods)).toBe('/servers');
  });
  it('файрвол на странице сервера, у остальных разделов свои экраны', () => {
    expect(['firewall.per_server.main.ssh.allow_from[0]', 'links[0].from', 'backups.schedule', 'maintenance'].map(at)).toEqual(['/servers/main#firewall', '/cascades', '/backups', '/updates']);
    expect(['monitoring.points[0]', 'monitoring.resources.mem.critical', 'notifications.deadman_url', 'monitoring'].map(at)).toEqual(['/monitoring#checks', '/monitoring#limits', '/monitoring#deadman', '/monitoring#checks']);
  });
});

it('issuesAt: одно замечание поля от нескольких серверов показано один раз', () => {
  const i = (path: string, message: string, hint: string): Issue => ({ rule: 'R6', severity: 'error', path, message, hint });
  const list = [i('servers[0].address', 'Нужен IP-адрес сервера.', 'для a'), i('servers[0].address', 'Нужен IP-адрес сервера.', 'для b'), i('servers[0].address', 'Другое', '')];
  expect(issuesAt(list, 'servers[0].address').map((x) => x.hint)).toEqual(['для a', '']);
});
