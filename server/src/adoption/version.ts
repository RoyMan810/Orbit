// Версия образа принятой роли на уровне «Управление» (ТЗ 15, ADR 0008): закрепление в docker-compose.override.yml.
// Compose-файлы администратора не меняются; чужой override Orbit не трогает.
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.ts';
import { runScript } from '../firewall/host.ts';
import type { RunOptions } from '../hooks/runner.ts';
import { isUnknownOutcome, UpdateFailedError, whenConnected, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import type { AdoptedProject, Topology } from '../topology/types.ts';
import { readLock } from '../updates/pins.ts';
import { msg, shellQuote as q } from '../util.ts';
import { collect, type Discovery } from './discover.ts';
import { imageRef } from './match.ts';
import { adoptedConfig, adoptedDiff, adoptedStacks, changedContainers, discoverySalt, OVERRIDE, readAdoptedPins, readDiscovered, settle, snapshotProject, writeAdoptedPin, type AdoptedPin, type Snapshot } from './stacks.ts';

type Version = Pick<AdoptedPin, 'tag' | 'digest'>;
const TERMINAL = 'orbit-update';

export interface AdoptedInstall { stack: string; server: string; project: string; role: string; entry: AdoptedProject }

/** Принятые роли модуля, основной контейнер которых работает на этом образе. */
export function installsOf(t: Topology, registry: ModuleRegistry, module: string, image: string): AdoptedInstall[] {
  const roles = Object.entries(registry.get(module)?.detect?.roles ?? {}).filter(([, s]) => s.images.includes(imageRef(image).repo)).map(([r]) => r);
  return adoptedStacks(t).flatMap(({ stack, server, project, entry }) => Object.keys(entry.roles).filter((r) => roles.includes(r)).map((role) => ({ stack, server, project, role, entry })));
}

export const tagOf = (registry: ModuleRegistry, module: string, image: string, version: string) =>
  `${registry.get(module)?.updates?.sources.find((s) => s.image === image)?.tag_prefix ?? ''}${version.replace(/^v/, '')}`;

/** Для экрана и проверки версий: закрепление, а без него версия из последнего обнаружения. Обнаружение новее закрепления и видит другое: drifted. */
export function knownVersions(db: Db, registry: ModuleRegistry, t: Topology, module: string, image: string) {
  const pins = readAdoptedPins(db);
  const found = readDiscovered(db);
  return installsOf(t, registry, module, image).map((i) => {
    const pin = pins[i.stack] ?? null;
    const server = found[i.server];
    const seen = server?.projects.find((p) => p.name === i.project)?.roles?.find((r) => r.role === i.role);
    const seenTag = seen?.version ? tagOf(registry, module, image, seen.version) : null;
    const drifted = !!pin && !!seen && server.at > pin.at && (seen.built || (!!seenTag && seenTag !== pin.tag));
    const known = drifted ? null : pin;
    return { ...i, pin: known, drifted, built: !known && !!seen?.built, seen_at: known ? null : (server?.at ?? null), current: known ?? (seenTag ? { tag: seenTag, digest: '' } : null) };
  });
}

export interface LiveInstall extends AdoptedInstall {
  /** Почему версию менять нельзя. */
  refusal: string | null;
  /** Override, который создал или исправил не Orbit. */
  foreign: string | null;
  /** Чужой override работает, а в принятых файлах его нет (или наоборот): деплой изменил бы проект. */
  foreign_changed: boolean;
  /** Закрепление, которое сейчас действует на сервере: совпадают учёт, файл и контейнер. */
  pin: AdoptedPin | null;
  /** Учёт, файл закрепления и контейнер расходятся. */
  drifted: boolean;
  /** Куда возвращать при откате: закреплённая версия работающего контейнера; null: исходные compose-файлы. */
  before: Version | null;
  /** Учёт и файл закрепления Orbit как есть, даже если контейнер работает без них. */
  recorded: Version | null;
  file: Version | null;
  live: { service: string; main: string; image: string; image_id: string; digest: string | null; built: boolean; version: string | null; healthy: boolean; git: Discovery['inventory']['dirs'][string]['git'] } | null;
}
export interface InspectDeps { db: Db; client: Pick<StackApi, 'executeTerminal'>; registry: ModuleRegistry; hook?: RunOptions }

const own = (files: string[]) => files.filter((f) => f !== OVERRIDE);

/** Что работает на серверах сейчас: решение о версии не строится на прошлом обнаружении. */
export async function inspect(d: InspectDeps, t: Topology, installs: AdoptedInstall[]): Promise<LiveInstall[]> {
  const pins = readAdoptedPins(d.db);
  const servers = [...new Set(installs.filter((i) => i.entry.level === 'manage').map((i) => i.server))];
  const read = new Map(await Promise.all(servers.map(async (s) => [s, await collect(d.client, d.registry, t, s, discoverySalt(d.db), d.hook)] as const)));
  return Promise.all(installs.map(async (i): Promise<LiveInstall> => {
    const no = (refusal: string): LiveInstall => ({ ...i, refusal, foreign: null, foreign_changed: false, pin: null, drifted: false, before: null, live: null, recorded: null, file: null });
    if (i.entry.level !== 'manage') return no('уровень «Наблюдение»: версию Orbit не меняет');
    const { discovery, error } = read.get(i.server)!;
    if (!discovery) return no(error);
    const p = discovery.projects.find((x) => x.project === i.project);
    const role = p?.roles.find((r) => r.role === i.role);
    if (!p || !role) return no('проект на сервере не найден');
    if (p.status !== 'recognized') return no(`проект распознан не полностью (${p.reasons.join('; ')}): доступно только «Наблюдение»`);
    const c = discovery.inventory.containers.find((x) => x.name === role.containers[0])!;
    const known = i.entry.roles[i.role];
    const changed = !known.containers.includes(c.name) || known.containers.some((n) => !role.containers.includes(n)) ? 'контейнеры'
      : c.compose!.working_dir !== i.entry.run_directory ? 'каталог'
        : own(p.files).sort().join('\n') !== own(i.entry.files).sort().join('\n') ? `compose-файлы (сейчас ${p.files.join(', ')})`
          // копия снимается с базы, записанной при принятии
          : known.database && (known.database.container !== role.data.database?.container || known.database.database !== role.data.database.database) ? 'база данных' : null;
    if (changed) return no(`проект на сервере изменился после принятия: ${changed}. Снимите его с управления и примите заново`);
    const stopped = role.containers.filter((n) => discovery.inventory.containers.find((x) => x.name === n)?.status !== 'running');
    if (stopped.length) return no(`не работают контейнеры ${stopped.join(', ')}: деплой запустил бы их. Сначала запустите проект или разберитесь с остановкой`);
    const ref = imageRef(c.image);
    const digest = c.image.split('@')[1] ?? c.repo_digests.find((x) => imageRef(x).repo === ref.repo)?.split('@')[1] ?? null;
    const live: LiveInstall['live'] = { service: c.compose!.service, main: c.name, image: c.image, image_id: c.image_id, digest: role.built ? null : digest, built: role.built, version: role.version, healthy: c.health === 'healthy', git: discovery.inventory.dirs[c.compose!.working_dir]?.git ?? null };
    let r;
    try {
      r = await runScript(d.client, t, i.server, stateScript(i.entry, live.service, c.name, c.image), TERMINAL);
    } catch (e) {
      return no(`файл закрепления не прочитан: ${msg(e)}`);
    }
    const foreign = said(r.lines);
    if (r.exitCode !== 0 && !foreign?.includes('не Orbit')) return no(foreign ?? `файл закрепления не прочитан (код ${r.exitCode ?? 'не получен'})`);
    const value = (key: string) => r.lines.map((l) => new RegExp(`orbit-${key}: (\\S+)`).exec(l)?.[1]).find(Boolean) ?? null;
    const file = value('file');
    const envFile = value('env');
    if (envFile && envFile !== '.env' && envFile !== `${i.entry.run_directory}/.env`) return no(`проект запущен с --env-file ${envFile}: Orbit запустил бы его без этого файла`);
    const recorded = pins[i.stack] ?? null;
    const works = !!recorded && !role.built && c.image === `${recorded.image}:${recorded.tag}@${recorded.digest}` && file === c.image;
    const before = (file || recorded) && digest && c.image.includes('@') && ref.tag ? { tag: ref.tag, digest } : null;
    if (!before) {
      // деплой и откат берут исходные compose-файлы: они должны запустить тот же образ
      if (!foreign && i.entry.files.includes(OVERRIDE)) return no(`проект принят вместе с файлом ${OVERRIDE}, а работает без него: снимите проект с управления и примите заново`);
      if (value('tag') !== c.image_id) return no(`тег ${c.image} на сервере указывает не на работающий образ (новый образ скачали или собрали, но не запустили): деплой или откат подняли бы другую версию. Запустите проект на сервере с этим образом и повторите`);
    }
    return { ...i, refusal: null, foreign, foreign_changed: !!foreign && p.files.includes(OVERRIDE) !== i.entry.files.includes(OVERRIDE), pin: works ? recorded : null, drifted: !works && !!(recorded || file), before, live, recorded: recorded && { tag: recorded.tag, digest: recorded.digest }, file: file ? { tag: imageRef(file).tag, digest: file.split('@')[1] ?? '' } : null };
  }));
}

/** Что закрепить, чтобы версия не изменилась. digest null: взять в реестре. refusal: закрепить нельзя. */
export function versionToPin(registry: ModuleRegistry, module: string, image: string, i: LiveInstall): { tag: string; digest: string | null; refusal?: undefined } | { refusal: string } {
  const l = i.live!;
  if (l.built) {
    if (!l.git) return { refusal: 'образ собран на сервере, а каталог проекта не клон git (или git не ответил): собранную версию подтвердить нельзя' };
    if (l.git.modified.length) return { refusal: `в файлах клона есть правки (${l.git.modified.join(', ')}): опубликованный образ их не содержит` };
    if (!l.git.exact_tag) return { refusal: `клон не на теге версии (${l.git.describe}): опубликованного образа этой версии нет` };
    if (!l.version) return { refusal: 'версию работающего образа определить не удалось' };
    if (l.git.exact_tag.replace(/^v/, '') !== l.version) return { refusal: `работает образ версии ${l.version}, а клон на теге ${l.git.exact_tag}: пересоберите бота или верните клон на его версию` };
    const tag = tagOf(registry, module, image, l.version);
    return { tag, digest: readLock(registry, module).find((x) => x.image === image && x.tag === tag)?.digest ?? null };
  }
  const ref = imageRef(l.image);
  if (ref.repo !== imageRef(image).repo) return { refusal: `образ ${l.image} не из известного Orbit репозитория ${image}` };
  if (!l.digest) return { refusal: 'digest работающего образа неизвестен: образ загружен не из реестра' };
  return { tag: l.version ? tagOf(registry, module, image, l.version) : ref.tag || 'latest', digest: l.digest };
}

/** build сбрасывается всегда: без ключа в исходном файле это ничего не меняет, а с ним compose не соберёт образ вместо закреплённого. */
export const overrideFile = (service: string, image: string, v: Version): string =>
  `# orbit:pin\n# Файл создал Orbit: здесь закреплена версия образа. Меняйте её в Orbit на экране «Обновления».\nservices:\n  ${JSON.stringify(service)}:\n    image: ${image}:${v.tag}@${v.digest}\n    build: !reset null\n`;

/** Тот же фрагмент одной строкой: для override, который администратор ведёт сам. */
const fragment = (service: string, image: string, v: Version) => `services: {${JSON.stringify(service)}: {image: "${image}:${v.tag}@${v.digest}", build: !reset null}}`;
export const foreignRefusal = (i: LiveInstall, image: string, v: Version) => `${i.foreign}. Orbit чужие файлы не меняет. Чтобы закрепить версию самим, внесите в свой файл: ${fragment(i.live!.service, image, v)}`;

/** Команда ручного запуска, если compose сам не подхватит override. */
export function manualCommand(entry: AdoptedProject): string | null {
  const files = own(entry.files);
  if (files.length === 1 && /^(docker-)?compose\.ya?ml$/.test(files[0])) return null;
  return `docker compose ${[...files, OVERRIDE].map((f) => `-f ${f}`).join(' ')} up -d`;
}

/** Останавливает скрипт на override, который создал или исправил не Orbit: свой файл узнаётся по всему содержимому, кроме версии. */
function guard(entry: AdoptedProject, service: string): string[] {
  // shortcut: файлы прежнего вида после смены overrideFile станут чужими; при её изменении добавить сюда прежний хеш
  const hash = createHash('sha256').update(overrideFile(service, '', { tag: '', digest: '' }).replace(/^ {4}image: .*$/m, '    image:')).digest('hex');
  return [
    `cd ${q(entry.run_directory)} || { echo 'orbit: каталог проекта не найден'; exit 1; }`,
    'for f in compose.override.yml compose.override.yaml docker-compose.override.yml docker-compose.override.yaml; do',
    '  [ -e "$f" ] || [ -L "$f" ] || continue',
    `  [ "$f" = ${OVERRIDE} ] && [ ! -L "$f" ] && [ "$(sed 's/^    image: .*/    image:/' "$f" | sha256sum | cut -d' ' -f1)" = ${hash} ] && continue`,
    '  echo "orbit: в каталоге проекта есть $f, созданный или исправленный не Orbit"; exit 1',
    'done',
  ];
}
export const said = (lines: string[]) => lines.map((l) => /orbit: (.*)/.exec(l)?.[1]).find(Boolean) ?? null;

/** Только чтение: версия в файле закрепления, образ под локальным тегом, --env-file последнего запуска. */
export const stateScript = (entry: AdoptedProject, service: string, main: string, image: string): string => [
  `docker image inspect -f 'orbit-tag: {{.Id}}' ${q(image)} 2>/dev/null`,
  `docker inspect -f 'orbit-env: {{index .Config.Labels "com.docker.compose.project.environment_file"}}' ${q(main)} || exit 2`,
  ...guard(entry, service),
  `[ ! -e ${OVERRIDE} ] || sed -n 's/^    image: /orbit-file: /p' ${OVERRIDE}`,
].join('\n');

/** contents null: убрать файл Orbit. Код выхода не 0: файл прежний. */
export function overrideScript(entry: AdoptedProject, service: string, contents: string | null): string {
  const base = own(entry.files);
  return [
    ...guard(entry, service),
    ...(contents === null ? [`rm -f ${OVERRIDE} || { echo 'orbit: файл закрепления не удалён'; exit 1; }`] : [
      "tmp=$(mktemp .orbit-pin.XXXXXX) || { echo 'orbit: нет места или прав на запись'; exit 1; }",
      'trap \'rm -f "$tmp"\' EXIT',
      `echo ${Buffer.from(contents, 'utf8').toString('base64')} | base64 -d > "$tmp" && chmod --reference=${q(base[0])} "$tmp" && chown --reference=${q(base[0])} "$tmp" || { echo 'orbit: файл закрепления не записан'; exit 1; }`,
      // текст ошибки compose не показывается: он цитирует строки .env
      `docker compose -p ${q(entry.project)} ${base.map((f) => `-f ${q(f)}`).join(' ')} -f "$tmp" config -q >/dev/null 2>&1 || { echo 'orbit: docker compose не принял файлы проекта вместе с закреплением (docker compose config -q на сервере покажет причину)'; exit 1; }`,
      `mv -f "$tmp" ${OVERRIDE} || { echo 'orbit: файл закрепления не записан'; exit 1; }`,
    ]),
  ].join('\n');
}

/** Смена версии принятой роли: хранится в процедуре, чтобы откат знал прежнее состояние. */
export interface AdoptedChange { role: string; service: string; main: string; healthy: boolean; image: string; /** Id образа до смены. */ running: string; /** null: вернуть исходные compose-файлы. */ before: Version | null; target: Version; /** Учёт и файл закрепления до смены: возвращаются, если деплоя не было. */ recorded: Version | null; file: Version | null }

export function changeOf(i: LiveInstall, image: string, target: Version): AdoptedChange {
  const l = i.live!;
  return { role: i.role, service: l.service, main: l.main, healthy: l.healthy, image, running: l.image_id, before: i.before, target, recorded: i.recorded, file: i.file };
}

/** Compose цитирует строки .env, поэтому журнал деплоя не пересказывается: известная причина или ссылка на Komodo. */
function deployError(e: unknown): string {
  if (!(e instanceof UpdateFailedError)) return msg(e);
  const known = ([[/no space left/i, 'на сервере нет места'], [/toomanyrequests|rate limit/i, 'реестр образов ограничил число загрузок'], [/manifest unknown|not found/i, 'образ не найден в реестре']] as const).find(([re]) => re.test(e.message));
  return `Komodo не смог задеплоить проект${known ? `: ${known[1]}` : ''}. Подробности в журнале стека в Komodo`;
}

export interface ChangeResult { state: 'ok' | 'failed' | 'unknown'; detail: string; /** false: основной контейнер прежний, файлы возвращены. */ deployed: boolean; /** Другие контейнеры проекта, которые изменились. */ others: string[]; /** Адреса до первого деплоя; undefined: до деплоя не дошло. */ addresses?: Addresses }

type Adopted = ReturnType<typeof adoptedStacks>[number];
type RunScript = (script: string, terminal: string) => Promise<string[]>;
export type ChangeDeps = InspectDeps & { client: StackApi; poll?: { intervalMs?: number; timeoutMs?: number } };
/** Что именно меняется у принятой установки: файлы до деплоя и проверка контейнера после него. */
export interface Change {
  main: string;
  /** Контейнеры, которые деплой пересоздаёт вместе с main. */
  also?: string[];
  /** Адреса до первого деплоя: возврат прежних файлов сверяется с ними же. */
  addresses?: Addresses;
  /** Последняя сверка с планом перед записью; строка: почему менять нельзя. */
  stop(a: Adopted): Promise<string | null>;
  /** back: вернуть прежние файлы. Скрипты с кодом выхода не 0 ничего не меняют. */
  write(a: Adopted, back: boolean, run: RunScript, /** Деплоя не было и не будет: вернуть и учёт. */ untouched?: boolean): Promise<void>;
  /** Строка: контейнер запущен не с тем, что записано; undefined: прочитать не удалось. */
  check(a: Adopted, back: boolean): Promise<string | null | undefined>;
}

/** Адреса контейнеров в сетях Docker: «сеть имя» -> адрес; null: прочитать не удалось. shortcut: только IPv4, IPv6 нужен, если чужой nginx ходит к контейнерам по нему. */
export type Addresses = Record<string, string> | null;
async function addresses(d: ChangeDeps, t: Topology, server: string, names: string[]): Promise<Addresses> {
  const script = `docker inspect -f '{{$n := .Name}}{{range $net, $v := .NetworkSettings.Networks}}orbit-ip: {{$net}} {{$n}} {{$v.IPAddress}}{{println}}{{end}}' ${names.map(q).join(' ')}`;
  const r = await runScript(d.client, t, server, script, TERMINAL).catch(() => null);
  if (r?.exitCode !== 0) return null;
  return Object.fromEntries(r.lines.flatMap((l) => { const m = /orbit-ip: (\S+) \/(\S+) (\d[\d.]*)/.exec(l); return m ? [[`${m[1]} ${m[2]}`, m[3]]] : []; }));
}
const byIp = (a: string, b: string) => a.split('.').reduce((r, x, i) => r || Number(x) - Number(b.split('.')[i]), 0);

/** true: зависимости стоят в списке раньше зависящих от них; null: перезапускать нельзя, контейнер с network_mode: container остался бы без сети. */
async function startOrder(d: ChangeDeps, t: Topology, server: string, list: string[]): Promise<boolean | null> {
  const label = (n: string) => `{{index .Config.Labels "com.docker.compose.${n}"}}`;
  const r = await runScript(d.client, t, server, `docker inspect -f 'orbit-dep: {{.Name}} ${label('service')} [${label('depends_on')}]' ${list.map(q).join(' ')} && docker ps -aq | xargs docker inspect -f 'orbit-net: {{.HostConfig.NetworkMode}}'`, TERMINAL).catch(() => null);
  if (!r) return null;
  const deps = new Map(r.lines.flatMap((l) => { const m = /orbit-dep: \/(\S+) (\S+) \[(.*)\]/.exec(l); return m ? [[m[1], { service: m[2], on: m[3].split(',').map((x) => x.split(':')[0]) }] as const] : []; }));
  if (r.exitCode !== 0 || deps.size !== list.length || r.lines.some((l) => l.includes('orbit-net: container:'))) return null;
  return list.every((n, i) => !list.slice(i + 1).some((later) => deps.get(n)!.on.includes(deps.get(later)!.service)));
}

/**
 * Docker выдаёт при запуске наименьший свободный адрес сети: контейнеры, пересозданные вместе, меняются адресами, а чужой nginx
 * в контейнере помнит старый и отвечает 502 (стенд M7). Возвращает адреса запуском по их прежнему порядку. Вызывать только после
 * проверки здоровья: до неё приложение может мигрировать базу, и остановка прервала бы миграцию.
 * note: что осталось не так; исключение: контейнер остановлен и не запустился.
 */
export async function keepAddresses(d: ChangeDeps, t: Topology, server: string, before: Addresses): Promise<{ restarted: boolean; note: string }> {
  const reload = 'если nginx или Caddy стоит в контейнере, перезагрузите его конфигурацию, иначе возможен ответ 502';
  const unread = { restarted: false, note: `внутренние адреса контейнеров проверить не удалось: ${reload}` };
  if (!before) return unread;
  const names = (keys: string[]) => [...new Set(keys.map((k) => k.split(' ')[1]))];
  const all = names(Object.keys(before));
  if (!all.length) return { restarted: false, note: '' };
  const compare = async () => {
    const now = await addresses(d, t, server, all);
    if (!now) return null;
    const keys = Object.keys(before).sort((a, b) => byIp(before[a], before[b]));
    return { moved: names(keys.filter((k) => now[k] && now[k] !== before[k])), lost: names(keys.filter((k) => !now[k])) };
  };
  const note = (c: { moved: string[]; lost: string[] }) => [
    c.moved.length ? `сменился внутренний адрес контейнеров ${c.moved.join(', ')}: ${reload}` : '',
    c.lost.length ? `у контейнеров ${c.lost.join(', ')} нет адреса в прежней сети Docker: проверьте, что они работают` : '',
  ].filter(Boolean).join('; ');
  const c = await compare();
  if (!c) return unread;
  const ordered = c.moved.length < 2 || c.lost.length ? null : await startOrder(d, t, server, c.moved);
  if (ordered === null) return { restarted: false, note: note(c) };
  const list = c.moved.map(q).join(' ');
  // echo: длинное молчание терминала Komodo неотличимо от обрыва
  const start = `docker start "$c" >/dev/null 2>&1 || { sleep 3; docker start "$c" >/dev/null 2>&1; } || { echo "orbit: контейнер $c остановлен Orbit и не запустился, запустите его командой docker start $c"; rc=1; };`;
  const wait = `i=0; while [ $i -lt 30 ] && [ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$c" 2>/dev/null)" = starting ]; do echo .; sleep 2; i=$((i+1)); done;`;
  // приложение ждёт готовности базы. Если его прежний адрес меньше адреса базы (так бывает после перезагрузки сервера), запускаются все сразу.
  // HUP: обрыв терминала не бросает контейнеры остановленными
  const r = await runScript(d.client, t, server, `trap '' HUP; docker stop ${list} >/dev/null 2>&1; rc=0; ${ordered ? '' : `docker start ${list} >/dev/null 2>&1; `}for c in ${list}; do ${start} ${wait} done; exit $rc`, TERMINAL, 15 * 60_000);
  const stopped = r.lines.flatMap((l) => (l.includes('orbit: ') ? [said([l])!] : []));
  if (r.exitCode !== 0) throw new Error(stopped.join('; ') || `перезапуск контейнеров ${c.moved.join(', ')} не подтверждён: проверьте, что они работают`);
  const after = await compare();
  return { restarted: true, note: after ? note(after) : unread.note };
}

/** Записывает файлы и деплоит проект; back: возвращает прежнее. Пока контейнер не тронут, сбой возвращает только файлы, без деплоя. Здоровье проверяет вызывающий. */
export async function changeInstall(d: ChangeDeps, t: Topology, stack: string, c: Change, back = false): Promise<ChangeResult> {
  const result = (state: ChangeResult['state'], detail: string, deployed: boolean): ChangeResult => ({ state, detail, deployed, others: [], addresses: c.addresses });
  const a = adoptedStacks(t).find((x) => x.stack === stack);
  if (!a) return result('failed', 'проект снят с управления', false);
  if (a.entry.level !== 'manage') return result('failed', 'уровень «Наблюдение»: Orbit эту установку не меняет', false);
  const snapshot = () => snapshotProject({ client: d.client, topology: t }, a.server, a.project);
  let written = false;
  const run: RunScript = async (script, terminal) => {
    const before = written;
    written = true; // обрыв связи: файл мог записаться
    const r = await runScript(d.client, t, a.server, script, terminal);
    if (r.exitCode === 0) return r.lines;
    written = before || r.exitCode === null;
    throw new Error(said(r.lines) ?? `файл не записан (код ${r.exitCode ?? 'не получен'})`);
  };
  const undo = async (detail: string): Promise<ChangeResult> => {
    if (back || !written) return result('failed', detail, false);
    try {
      await c.write(a, true, run, true);
      return result('failed', `${detail}. Контейнер ${c.main} не менялся`, false);
    } catch (e) {
      return result('unknown', `${detail}. Контейнер ${c.main} не менялся, но прежний файл вернуть не удалось: ${msg(e)}`, false);
    }
  };

  let was: Snapshot;
  try {
    if (!back) {
      // между планом и записью прошли подтверждение и копия: сервер и уровень могли измениться
      const stop = await c.stop(a);
      if (stop) return result('failed', stop, false);
    }
    was = await snapshot();
    if (c.addresses === undefined) c.addresses = await addresses(d, t, a.server, [...was.keys()]);
    await c.write(a, back, run);
  } catch (e) {
    return undo(msg(e));
  }
  try {
    await whenConnected(async () => d.client.waitUpdate(await d.client.deployStack(stack), d.poll), d.poll?.intervalMs);
  } catch (e) {
    if (isUnknownOutcome(e)) return result('unknown', `исход неизвестен: ${msg(e)}`, true);
    const now = await snapshot().catch(() => null);
    if (!now) return result('unknown', `${deployError(e)}. Состояние контейнеров прочитать не удалось`, true);
    // образ не скачался: новая версия не запускалась, базу она не меняла
    return [c.main, ...(c.also ?? [])].every((n) => now.get(n) === was.get(n)) ? undo(deployError(e)) : result('failed', deployError(e), true);
  }
  try {
    const now = await snapshot();
    const wrong = await c.check(a, back);
    if (wrong === undefined) return result('unknown', `исход неизвестен: контейнер ${c.main} после деплоя не прочитан`, true);
    if (wrong) return result('failed', wrong, true);
    return { ...result('ok', '', true), others: changedContainers(was, now).filter((n) => n !== c.main) };
  } catch (e) {
    return result('unknown', `исход неизвестен: ${msg(e)}`, true);
  }
}

export const CHANGED = 'установка изменилась после построения плана, постройте его заново';

/** Записывает закрепление и деплоит проект; back: возвращает прежнюю версию. */
export function changeVersion(d: ChangeDeps, t: Topology, stack: string, c: AdoptedChange, back = false, first?: Addresses): Promise<ChangeResult> {
  return changeInstall(d, t, stack, {
    main: c.main,
    addresses: first,
    async stop(a) {
      const [now] = await inspect(d, t, [{ ...a, role: c.role }]);
      return now.refusal ?? now.foreign ?? (JSON.stringify({ ...changeOf(now, c.image, c.target), healthy: c.healthy }) === JSON.stringify(c) ? null : CHANGED);
    },
    async write(a, undo, run, untouched) {
      const v = untouched ? c.recorded : undo ? c.before : c.target;
      const file = untouched ? c.file : v;
      await run(overrideScript(a.entry, c.service, file && overrideFile(c.service, c.image, file)), TERMINAL);
      // учёт до UpdateStack, как при принятии: прерванную смену видит следующий план
      writeAdoptedPin(d.db, stack, v && { image: c.image, ...v });
      const config = adoptedConfig(a.server, a.entry, !!v);
      const same = async () => !adoptedDiff(config, (await d.client.getStack(stack)).config).length;
      if (!(await same())) await settle(d.client.updateStack(stack, config), same, `Komodo сохранил стек ${stack} не с теми параметрами`);
    },
    async check(a, undo) {
      const r = await runScript(d.client, t, a.server, `docker inspect -f 'orbit-now: {{.Config.Image}} {{.Image}}' ${q(c.main)}`, TERMINAL);
      const [, image, id] = r.lines.map((l) => /orbit-now: (\S+) (\S+)/.exec(l)).find(Boolean) ?? [];
      if (!id) return undefined;
      const v = undo ? c.before : c.target;
      return (v ? image === `${c.image}:${v.tag}@${v.digest}` : id === c.running) ? null : `контейнер ${c.main} после деплоя работает не на том образе: ${image}`;
    },
  }, back);
}
