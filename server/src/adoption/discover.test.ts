// Разбор вывода чтения и распознавание ролей настоящими хуками модулей.
// fixtures/*.txt: образцы вывода скрипта чтения (что составлено руками, сказано в начале файла). Остальные случаи составлены здесь.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadModules } from '../modules/registry.ts';
import type { Topology } from '../topology/types.ts';
import { analyze, collect, readScript, type Discovery, type ProjectResult } from './discover.ts';
import { domainsOf, imageRef } from './match.ts';

const registry = loadModules(resolve(import.meta.dirname, '../../../modules'));
const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const run = (output: string) => analyze(registry, 'main', output);

interface Spec {
  name: string;
  image: string;
  project?: string;
  service?: string;
  dir?: string;
  files?: string[];
  status?: string;
  network?: string;
  mounts?: [type: string, name: string, source: string, destination: string][];
  env?: Record<string, string>;
  source?: string;
  version?: string;
  ports?: number[];
}
interface Extra { git?: string[]; listen?: string[]; web?: string[]; static?: string[] }

/** Вывод read.sh из кратких описаний контейнеров; id = имя. */
function output(specs: Spec[], extra: Extra = {}): string {
  const dirOf = (s: Spec) => s.dir ?? `/opt/${s.project}`;
  const containers = specs.map((s) =>
    JSON.stringify({
      id: s.name, name: `/${s.name}`, image: s.image, image_id: `img-${s.name}`, created: '', started: '', status: s.status ?? 'running', health: '', restarts: 0,
      network_mode: s.network ?? 'bridge',
      ports: Object.fromEntries((s.ports ?? []).map((p) => [`${p}/tcp`, [{ HostIp: '0.0.0.0', HostPort: String(p) }]])),
      mounts: (s.mounts ?? []).map(([type, name, source, destination]) => ({ type, name, source, destination, rw: true })),
      project: s.project ?? '', service: s.project ? (s.service ?? s.name) : '', dir: s.project ? dirOf(s) : '',
      files: s.project ? (s.files ?? ['docker-compose.yml']).map((f) => `${dirOf(s)}/${f}`).join(',') : '',
      version_label: s.version ?? '', source_label: s.source ?? '',
    }),
  );
  const sections = {
    docker: ['engine 29.0.0', 'compose 5.0.0'],
    projects: ['[]'],
    containers,
    env: specs.flatMap((s) => Object.entries(s.env ?? {}).map(([k, v]) => `${s.name}\t${k}\t${v}`)),
    images: [], files: [], dotenv: [],
    git: extra.git ?? [], listen: extra.listen ?? [], web: extra.web ?? [], static: extra.static ?? [], end: [],
  };
  return Object.entries(sections).map(([k, v]) => [`### orbit:${k}`, ...v].join('\n')).join('\n') + '\n';
}

const dbVolume = (name: string): Spec['mounts'] => [['volume', name, `/var/lib/docker/volumes/${name}/_data`, '/var/lib/postgresql']];
const panel = (project = 'remnawave', dir?: string): Spec[] => [
  { name: 'remnawave', image: 'remnawave/backend:3', project, dir, env: { __RW_METADATA_VERSION: '3.4.11' } },
  { name: 'remnawave-db', image: 'postgres:18.4', project, dir, mounts: dbVolume('remnawave-db-data'), env: { POSTGRES_USER: 'postgres', POSTGRES_DB: 'postgres' } },
  { name: 'remnawave-redis', image: 'valkey/valkey:9-alpine', project, dir },
];
const BOT_DIR = '/opt/bot';
const bot = (project = 'bot'): Spec[] => [
  { name: 'remnawave_bot', image: `${project}-bot`, project, service: 'bot', dir: BOT_DIR, source: 'https://github.com/fr1ngg/remnawave-bedolaga-telegram-bot', version: 'v5.3.0', mounts: [['bind', '', `${BOT_DIR}/data`, '/app/data']] },
  { name: 'remnawave_bot_db', image: 'postgres:18-alpine', project, service: 'postgres', dir: BOT_DIR, mounts: dbVolume(`${project}_postgres18_data`), env: { POSTGRES_USER: 'remnawave_user', POSTGRES_DB: 'remnawave_bot' } },
];
const project = (d: Discovery, name: string): ProjectResult => d.projects.find((p) => p.project === name)!;
const statuses = (d: Discovery) => Object.fromEntries(d.projects.map((p) => [p.project ?? p.containers[0], p.status]));

describe('записанный вывод сервера', () => {
  it('официальная схема: панель, бот, Subscription Page, посторонние проекты', async () => {
    const d = await run(fixture('stand-main.txt'));
    expect(statuses(d)).toEqual({ nginx: 'unrecognized', remnawave: 'recognized', 'remnawave-bedolaga-telegram-bot': 'recognized', subscription: 'recognized', 'su-stack-0': 'unrecognized' });
    const rw = project(d, 'remnawave');
    expect(rw).toMatchObject({ run_directory: '/opt/remnawave', files: ['docker-compose.yml'], containers: ['remnawave', 'remnawave-db', 'remnawave-redis'] });
    expect(rw.roles[0]).toMatchObject({
      module: 'remnawave', role: 'panel', version: '3.4.11', version_from: 'env', floating: true, built: false,
      data: { database: { container: 'remnawave-db', database: 'postgres', user: 'postgres', image: expect.stringMatching(/^postgres:/) }, paths: { '.env': '/opt/remnawave/.env' }, volumes: ['remnawave-db-data', 'valkey-socket'], binds: [] },
    });
    const b = project(d, 'remnawave-bedolaga-telegram-bot');
    expect(b.files).toEqual(['docker-compose.local.yml']);
    expect(b.roles[0]).toMatchObject({ module: 'bedolaga', role: 'bot', version: '5.3.0', version_from: 'label', built: true, floating: false, differences: ['образ собран на сервере'] });
    expect(b.roles[0].data.binds).toContain('/opt/remnawave-bedolaga-telegram-bot/uploads');
    expect(b.roles[0].data.paths).toEqual({ data: '/opt/remnawave-bedolaga-telegram-bot/data', uploads: '/opt/remnawave-bedolaga-telegram-bot/uploads', '.env': '/opt/remnawave-bedolaga-telegram-bot/.env' });
    // локаль времени смонтирована только на чтение: не данные
    expect(b.roles[0].data.binds).not.toContain('/etc/localtime');
    // роль без бэкапа: путь к .env не отдаётся, топология его не приняла бы
    expect(project(d, 'subscription').roles[0].data.paths).toEqual({});
    expect(project(d, 'subscription').roles[0]).toMatchObject({ role: 'subscription-page', version: null, version_from: null, floating: true });
    expect(d.ingress.listeners).toEqual([{ port: 443, process: 'docker-proxy', container: 'remnawave-nginx' }]);
    expect(d.ingress.sites).toEqual([{ source: 'remnawave-nginx', file: '/opt/remnawave/nginx/nginx.conf', stream: false, listen: ['443 ssl'], server_names: ['panel.example.com'], root: null, proxy: ['http://remnawave'] }]);
    expect(d.ingress.upstreams).toEqual([{ source: 'remnawave-nginx', name: 'remnawave', servers: ['remnawave:3000'] }]);
  });

  it('сервер ноды: нода в host-сети, её слушатель на 443', async () => {
    const d = await run(fixture('stand-node.txt'));
    expect(project(d, 'remnanode')).toMatchObject({ status: 'recognized', roles: [expect.objectContaining({ role: 'node', version: null, floating: true })] });
    expect(d.ingress.listeners).toEqual([{ port: 443, process: 'rw-core', container: 'remnanode' }]);
  });

  it('другой каталог и имя проекта не мешают', async () => {
    const d = await run(output(panel('my panel', '/srv/x y')));
    expect(project(d, 'my panel')).toMatchObject({ status: 'recognized', run_directory: '/srv/x y', files: ['docker-compose.yml'] });
  });

  it('повторный разбор того же вывода даёт тот же результат', async () => {
    const text = fixture('stand-main.txt');
    expect(await run(text)).toEqual(await run(text));
  });

  it('обрезанный вывод и мусор: ошибка, а не пустой результат', async () => {
    const text = fixture('stand-main.txt');
    for (const cut of [text.slice(0, text.indexOf('### orbit:end')), text.slice(0, 900), '', text.replace('### orbit:git\n', ''), text.replace('engine 28.5.2\n', '')]) {
      await expect(run(cut)).rejects.toThrow();
    }
  });
});

describe('исходы распознавания', () => {
  it('установка без .env: пути к нему нет, иначе бэкап отказывал бы всегда', async () => {
    const withEnv = (hash: string) => output(panel()).replace('### orbit:files\n', `### orbit:files\n/opt/remnawave\t/opt/remnawave/.env\t${hash}\n`);
    expect(project(await run(withEnv('-')), 'remnawave').roles[0].data.paths).toEqual({});
    expect(project(await run(withEnv('a'.repeat(64))), 'remnawave').roles[0].data.paths).toEqual({ '.env': '/opt/remnawave/.env' });
  });
  it('каталог бота на томе Docker: в пути бэкапа не попадает, и это видно', async () => {
    const [app, db] = bot();
    const d = await run(output([{ ...app, mounts: [['volume', 'bot_data', '/var/lib/docker/volumes/bot_data/_data', '/app/data']] }, db]));
    const r = project(d, 'bot').roles[0];
    expect(r.data.paths).toEqual({});
    expect(r.differences.join()).toContain('каталог /app/data на томе Docker: в бэкап Orbit не попадёт');
  });

  it('несколько ролей в одном проекте, в том числе разных модулей', async () => {
    const d = await run(output([...panel('all'), ...bot('all'), { name: 'remnanode', image: 'remnawave/node:3.4.6', project: 'all' }]));
    const p = project(d, 'all');
    expect(p.status).toBe('partial');
    expect(p.roles.map((r) => r.role).sort()).toEqual(['bot', 'node', 'panel']);
    expect(p.reasons[0]).toContain('несколько ролей');
    // чья из двух баз чья, по образам не понять
    expect(p.reasons.join()).toContain('несколько контейнеров PostgreSQL');
  });

  it('контейнер без compose и остановленный контейнер', async () => {
    const d = await run(output([{ name: 'lonely', image: 'remnawave/node:3.4.6' }, { name: 'other', image: 'nginx:1.30' }, { name: 'off', image: 'remnawave/node:3.4.6', project: 'n', status: 'exited' }]));
    expect(statuses(d)).toEqual({ lonely: 'unrecognized', other: 'unrecognized', n: 'recognized' });
    expect(d.projects[0].reasons).toEqual(['образ знаком (node), но контейнер запущен без compose']);
    expect(d.projects[1].reasons).toEqual(['контейнер запущен без compose']);
    expect(project(d, 'n').roles[0].differences).toContain('контейнер off не запущен (exited)');
  });

  it('имя каталога, проекта и контейнера ничего не распознаёт', async () => {
    const d = await run(output([{ name: 'remnawave', image: 'example/panel:1', project: 'remnawave', dir: '/opt/remnawave' }]));
    expect(statuses(d)).toEqual({ remnawave: 'unrecognized' });
  });

  it('панель с внешней БД и с БД в каталоге хоста: частично', async () => {
    const external = await run(output(panel().slice(0, 1)));
    expect(project(external, 'remnawave')).toMatchObject({ status: 'partial', reasons: ['в проекте нет PostgreSQL: внешняя БД или другой проект'] });
    const specs = panel();
    specs[1].mounts = [['bind', '', '/srv/pg', '/var/lib/postgresql']];
    const bind = await run(output(specs));
    expect(project(bind, 'remnawave').status).toBe('partial');
    expect(project(bind, 'remnawave').reasons[0]).toContain('не на именованном томе');
  });

  it('собранный бот без uploads, не на теге и с изменённым compose', async () => {
    const d = await run(output(bot(), { git: [`${BOT_DIR}\tref\tv5.3.0-4-gabc1234\t`, `${BOT_DIR}\tM\tdocker-compose.local.yml`] }));
    const r = project(d, 'bot').roles[0];
    expect(project(d, 'bot').status).toBe('recognized');
    expect(r.data.binds).toEqual([`${BOT_DIR}/data`]);
    expect(r.differences).toEqual(['образ собран на сервере', 'клон git не на теге (v5.3.0-4-gabc1234)', 'изменены файлы клона: docker-compose.local.yml']);
  });

  it('бот без /app/data с хоста: частично', async () => {
    const specs = bot();
    specs[0].mounts = [];
    expect(project(await run(output(specs)), 'bot').status).toBe('partial');
  });

  it('несколько compose-файлов, свой override, compose.yaml; версия по тегу и по digest', async () => {
    const specs: Spec[] = [{ name: 'sp', image: 'remnawave/subscription-page:8.0.1', project: 'subscription', files: ['compose.yaml', 'my.override.yml'] }];
    const p = project(await run(output(specs)), 'subscription');
    expect(p).toMatchObject({ status: 'recognized', files: ['compose.yaml', 'my.override.yml'] });
    expect(p.roles[0]).toMatchObject({ version: '8.0.1', version_from: 'tag', floating: false });

    const lock = (await import('../updates/pins.ts')).readLock(registry, 'remnawave').find((i) => i.image === 'remnawave/node')!;
    const text = output([{ name: 'n', image: 'docker.io/remnawave/node:latest', project: 'n' }]).replace('### orbit:images', `### orbit:images\nimg-n\t["remnawave/node@${lock.digest}"]`);
    expect(project(await run(text), 'n').roles[0]).toMatchObject({ version: lock.tag, version_from: 'digest', floating: true });
  });

  it('nginx службой хоста: stream по SNI, сайт и статический кабинет; нода и Subscription Page рядом', async () => {
    const w = (...x: string[]) => x.map((l) => `host\t/etc/nginx/nginx.conf\t${l}`);
    const d = await run(
      output([{ name: 'remnanode', image: 'remnawave/node:latest', project: 'remnanode', network: 'host' }, { name: 'sp', image: 'remnawave/subscription-page:latest', project: 'subscription', ports: [3010] }], {
        listen: ['443\t0.0.0.0\tnginx\t', '80\t0.0.0.0\tnginx\t'],
        web: w('map\t$backend\tcab.example.com\tweb', 'upstream\tweb', 'upstream_server\t127.0.0.1:8443', 'end', 'server\tstream', 'listen\t443', 'proxy_pass\t$backend', 'end', 'server\thttp', 'listen\t127.0.0.1:8443\tssl', 'server_name\tcab.example.com', 'root\t/srv/cabinet', 'end', 'server\thttp', 'server_name\tother.example.com', 'root\t/var/www/html', 'end'),
        static: ['host\t/srv/cabinet\tfonts/TwemojiCountryFlags.woff2', 'host\t/srv/cabinet\tminiapp/redirect.html', 'host\t/var/www/html\tminiapp/redirect.html'],
      }),
    );
    expect(statuses(d)).toEqual({ remnanode: 'recognized', subscription: 'recognized' });
    expect(d.ingress.listeners).toEqual([{ port: 443, process: 'nginx', container: null }, { port: 80, process: 'nginx', container: null }]);
    expect(d.ingress.sni_map).toEqual([{ source: 'host', variable: '$backend', name: 'cab.example.com', target: 'web' }]);
    expect(d.ingress.sites.map((s) => s.stream)).toEqual([true, false, false]);
    // кабинет статикой не проект; каталог только с одним из файлов не засчитан
    expect(d.static_installs).toEqual([{ module: 'bedolaga', role: 'cabinet', source: 'host', root: '/srv/cabinet', domains: ['cab.example.com'] }]);
  });
});

describe('domainsOf', () => {
  const site = (src: string, name: string, ...rest: string[]) => ['server\thttp', `server_name\t${name}`, ...rest, 'end'].map((l) => `${src}\tnginx.conf\t${l}`);
  const of = async (web: string[], name: string, more: { static?: string[]; specs?: Spec[] } = {}) => domainsOf((await run(output([...bot(), ...(more.specs ?? [])], { web, static: more.static }))).inventory, name);
  const nginx = (project: string): Spec => ({ name: 'web', image: 'nginx:1', project });

  it('сайт кабинета, который шлёт /api/ боту, доменом бота не считается', async () => {
    const files = await of(site('host', 'cab.example.com', 'root\t/srv/cabinet', 'proxy_pass\thttp://remnawave_bot:8080'), 'remnawave_bot', { static: ['host\t/srv/cabinet\tminiapp/redirect.html'] });
    expect(files).toEqual([]);
    const container = await of(site('host', 'cab.example.com', 'proxy_pass\thttp://cab:80', 'proxy_pass\thttp://remnawave_bot:8080'), 'remnawave_bot', { specs: [{ name: 'cab', image: 'x', project: 'cab' }] });
    expect(container).toEqual([]);
    // каталог проверки ACME у своего сайта не мешает
    expect(await of(site('host', 'bot.example.com', 'root\t/var/www/acme', 'proxy_pass\thttp://remnawave_bot:8080'), 'remnawave_bot')).toEqual(['bot.example.com']);
  });
  it('имя службы учитывается только у веб-сервера того же проекта', async () => {
    const web = site('web', 'bot.example.com', 'proxy_pass\thttp://bot:8080');
    expect(await of(web, 'remnawave_bot', { specs: [nginx('other')] })).toEqual([]);
    expect(await of(web, 'remnawave_bot', { specs: [nginx('bot')] })).toEqual(['bot.example.com']);
  });
});

describe('collect и параметры скрипта', () => {
  const topology = { version: 1, servers: [{ id: 'main', roles: [] }], modules: {}, domains: {}, links: [], firewall: {} } as unknown as Topology;
  const client = (exitCode: number | null, lines: string[]) => ({ executeTerminal: async () => ({ exitCode, lines }) });
  const salt = 'a'.repeat(32);

  it('результат, ненулевой код, неизвестный исход, обрезанный вывод, сбой запроса', async () => {
    expect((await collect(client(0, fixture('stand-node.txt').split('\n')), registry, topology, 'main', salt)).discovery?.projects).toHaveLength(1);
    expect((await collect(client(1, ['orbit: docker ps']), registry, topology, 'main', salt)).error).toContain('docker ps');
    // контейнер исчез посреди чтения: одна осечка не ошибка, постоянная = ошибка
    let calls = 0;
    const flaky = (bad: number) => ({ executeTerminal: async () => (++calls <= bad ? { exitCode: 1, lines: ['orbit: docker inspect mounts'] } : { exitCode: 0, lines: fixture('stand-node.txt').split('\n') }) });
    expect((await collect(flaky(2), registry, topology, 'main', salt)).discovery?.projects).toHaveLength(1);
    calls = 0;
    expect((await collect(flaky(9), registry, topology, 'main', salt)).error).toContain('docker inspect');
    expect(calls).toBe(3);
    expect((await collect(client(null, []), registry, topology, 'main', salt)).error).toContain('не получен');
    expect((await collect(client(0, ['### orbit:docker']), registry, topology, 'main', salt)).error).toContain('не удалось проверить');
    expect((await collect({ executeTerminal: async () => Promise.reject(new Error('нет связи')) }, registry, topology, 'main', salt)).error).toContain('нет связи');
  });

  it('в скрипт подставляются только значения по шаблону', () => {
    expect(readScript(registry, salt)).toContain("PUBLIC_ENV='NODE_PORT POSTGRES_DB POSTGRES_USER __RW_METADATA_VERSION'");
    for (const bad of ["x'; reboot; '", 'short']) expect(() => readScript(registry, bad)).toThrow();
    const evil = { ...registry, list: () => [{ id: 'x', version: '1.0.0', roles: {}, detect: { public_env: ["A'; id"], roles: {} } }] };
    expect(() => readScript(evil, salt)).toThrow('недопустимое');
  });

  it('база для копии: с которой работает приложение, а не POSTGRES_DB', async () => {
    const specs = panel();
    specs[0].env!.DATABASE_URL = 'panel_db';
    const [role] = project(await analyze(registry, 'main', output(specs)), 'remnawave').roles;
    expect(role.data.database).toMatchObject({ database: 'panel_db', user: 'postgres' });
    expect(role.differences.join()).toContain('приложение работает с базой panel_db');
    specs[0].env!.DATABASE_URL = '?';
    const [vague] = project(await analyze(registry, 'main', output(specs)), 'remnawave').roles;
    expect(vague.data.database!.database).toBe('postgres');
    expect(vague.differences.join()).toContain('не разобрано');
    const [same] = project(await analyze(registry, 'main', output(panel())), 'remnawave').roles;
    expect(same.data.database!.database).toBe('postgres');
    expect(same.differences.join()).not.toContain('работает с базой');
  });

  it('образ: docker.io, library, тег и порт реестра', () => {
    expect(imageRef('docker.io/library/postgres:18')).toEqual({ repo: 'postgres', tag: '18', pinned: false });
    expect(imageRef('reg:5000/a/b@sha256:1')).toEqual({ repo: 'reg:5000/a/b', tag: '', pinned: true });
  });
});
