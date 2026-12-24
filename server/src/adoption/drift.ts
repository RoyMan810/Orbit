// Расхождения принятых установок (ТЗ 15, ADR 0008, работа 8): что на сервере изменили мимо Orbit.
// Состав проекта сравнивается с топологией, а образы, хеши файлов, имена .env и правила UFW с эталоном: он снимается при принятии
// и меняется только по «Принять» или когда значение задал сам Orbit. Значения .env сюда не попадают, только хеши с солью.
import { createHash } from 'node:crypto';
import type { Db } from '../db/index.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { getSetting, setSetting } from '../setup/index.ts';
import type { AdoptedProject, Topology } from '../topology/types.ts';
import { adoptedStacks, discoverySalt, OVERRIDE, readAdoptedEnv, readAdoptedPins, readDiscovered, writeAdoptedEnv, writeAdoptedPin, writeDiscovered, type DiscoveredServer } from './stacks.ts';
import { overrideFile } from './version.ts';

export interface DriftItem {
  /** structure, status, pin, image:<контейнер>, compose:<файл>, env:<имя>, ufw:foreign, ufw:orbit, ufw:docker, ufw:enabled */
  id: string;
  /** null: относится к серверу целиком. */
  project: string | null;
  stack: string | null;
  text: string;
  /** Как принять: record = обновить запись Orbit, draft = новая запись топологии в черновик, repin = закрепить работающую версию; null: нельзя. */
  accept: 'record' | 'draft' | 'repin' | null;
  /** Как вернуть; null: Orbit это не задавал. */
  restore: 'env' | 'pin' | 'plan' | null;
  /** Для accept = draft. */
  entry?: AdoptedProject;
  /** Для restore = pin. */
  pin?: { module: string; image: string };
}
export interface ServerDrift {
  server: string;
  /** Последняя удачная проверка; null: не проверялся. */
  at: string | null;
  /** Последняя проверка не удалась: расхождения ниже могли устареть. */
  error: { at: string; message: string } | null;
  items: DriftItem[];
  risks: string[];
}

type Print = NonNullable<DiscoveredServer['projects'][number]['print']>;
type Ufw = NonNullable<DiscoveredServer['ufw']>;
type Rules = Pick<Ufw, 'enabled' | 'foreign' | 'orbit'>;
interface Baseline {
  /** Стек -> эталон проекта. */
  projects: Record<string, Print>;
  /** Сервер -> эталон UFW; orbit и enabled null: правила только что применил Orbit, эталон снимет следующая проверка. */
  ufw: Record<string, { foreign: string[]; orbit: string[] | null; enabled: boolean | null }>;
}
const BASELINE = 'adoption.baseline';
const FAILED = 'adoption.failed';
const read = <T>(db: Db, key: string, none: T): T => JSON.parse(getSetting(db, key) ?? JSON.stringify(none)) as T;
const baseline = (db: Db) => read<Baseline>(db, BASELINE, { projects: {}, ufw: {} });
const save = (db: Db, b: Baseline) => setSetting(db, BASELINE, JSON.stringify(b));

export const envHash = (db: Db, value: string): string => createHash('sha256').update(discoverySalt(db) + value).digest('hex');

export function recordFailure(db: Db, server: string, message: string | null): void {
  const { [server]: _old, ...rest } = read<Record<string, { at: string; message: string }>>(db, FAILED, {});
  void _old;
  setSetting(db, FAILED, JSON.stringify(message === null ? rest : { ...rest, [server]: { at: new Date().toISOString(), message } }));
}

const seenOf = (db: Db, server: string, project: string) => readDiscovered(db)[server]?.projects.find((p) => p.name === project);

/** Дополняет эталон тем, чего в нём ещё нет: новый проект, а после «Принять» новые файлы и контейнеры из записи топологии. */
export function fillBaseline(db: Db, t: Topology | null, only?: string): void {
  const b = baseline(db);
  const found = readDiscovered(db);
  const stacks = adoptedStacks(t).filter((a) => !only || a.stack === only);
  for (const a of stacks) {
    const print = seenOf(db, a.server, a.project)?.print;
    if (!print) continue;
    const have = (b.projects[a.stack] ??= print);
    const names = Object.values(a.entry.roles).flatMap((r) => r.containers);
    for (const [n, c] of Object.entries(print.containers)) if (names.includes(n)) have.containers[n] ??= c;
    for (const [f, h] of Object.entries(print.files)) if (a.entry.files.includes(f)) have.files[f] ??= h;
  }
  for (const server of new Set(stacks.map((a) => a.server))) {
    const ufw = found[server]?.ufw;
    if (!ufw) continue;
    const have = (b.ufw[server] ??= { enabled: ufw.enabled, foreign: ufw.foreign, orbit: ufw.orbit });
    have.orbit ??= ufw.orbit;
    have.enabled ??= ufw.enabled;
  }
  save(db, b);
}

/** Снятие с управления: новое принятие начнётся с нового эталона. */
export function dropBaseline(db: Db, t: Topology, stack: string, server: string): void {
  const b = baseline(db);
  delete b.projects[stack];
  if (!adoptedStacks(t).some((a) => a.server === server)) delete b.ufw[server];
  save(db, b);
}

/** Orbit сам записал параметры .env. */
export function noteEnv(db: Db, { stack, server, project }: { stack: string; server: string; project: string }, set: Record<string, string>): void {
  const b = baseline(db);
  const p = b.projects[stack];
  if (!p) return;
  const hashes = Object.fromEntries(Object.entries(set).map(([k, v]) => [k, envHash(db, v)]));
  p.env = { ...p.env, ...hashes };
  save(db, b);
  // и последняя проверка: иначе до следующей своя же правка выглядела бы расхождением
  const found = readDiscovered(db);
  const print = found[server]?.projects.find((x) => x.name === project)?.print;
  if (print) { Object.assign(print.env, hashes); writeDiscovered(db, found); }
}

/** Orbit сам применил правила UFW. */
export function noteFirewall(db: Db, server: string): void {
  // прочитанное до применения устарело: ни расхождений, ни эталона из него
  const found = readDiscovered(db)[server];
  if (found) writeDiscovered(db, { [server]: { ...found, ufw: undefined } });
  const b = baseline(db);
  if (!b.ufw[server]) return;
  b.ufw[server] = { ...b.ufw[server], orbit: null, enabled: null };
  save(db, b);
}

const sorted = (xs: string[]) => [...xs].sort();
/** Состав проекта: null = как в топологии. */
function structure(have: AdoptedProject, now: AdoptedProject): string | null {
  const names = (e: AdoptedProject) => Object.values(e.roles).flatMap((r) => r.containers);
  const [a, b] = [names(have), names(now)];
  const data = (e: AdoptedProject) => JSON.stringify(Object.entries(e.roles).sort(([x], [y]) => x.localeCompare(y)).map(([r, v]) => [r, Object.entries(v.database ?? {}).sort(), Object.entries(v.paths ?? {}).sort()]));
  const list = (xs: string[]) => xs.join(', ');
  const out = [
    ...(b.some((n) => !a.includes(n)) ? [`новые контейнеры: ${list(b.filter((n) => !a.includes(n)))}`] : []),
    ...(a.some((n) => !b.includes(n)) ? [`нет контейнеров: ${list(a.filter((n) => !b.includes(n)))}`] : []),
    ...(have.run_directory !== now.run_directory ? [`каталог ${have.run_directory} → ${now.run_directory}`] : []),
    ...(JSON.stringify(sorted(have.files)) !== JSON.stringify(sorted(now.files)) ? [`compose-файлы: ${list(have.files)} → ${list(now.files)}`] : []),
    ...(data(have) !== data(now) ? ['роли, база данных или пути к данным'] : []),
  ];
  return out.length ? out.join('; ') : null;
}

function projectDrift(db: Db, registry: ModuleRegistry, a: ReturnType<typeof adoptedStacks>[number], b: Print | undefined): DriftItem[] {
  const items: DriftItem[] = [];
  const add = (id: string, text: string, accept: DriftItem['accept'], restore: DriftItem['restore'] = null, entry?: AdoptedProject) =>
    items.push({ id, project: a.project, stack: a.stack, text, accept, restore, ...(entry ? { entry } : {}) });
  const seen = seenOf(db, a.server, a.project);
  if (!seen) {
    add('status', 'проекта нет на сервере: его остановили и удалили или переименовали', null);
    return items;
  }
  const { print, entry } = seen;
  if (!print) return items; // обнаружение сделано до появления сверки: сравнить не с чем
  const manage = a.entry.level === 'manage';
  if (seen.status !== 'recognized' && manage) add('status', `проект распознан не полностью: ${seen.notes.join('; ')}. Обновления и параметры для него недоступны`, null);
  const pin = readAdoptedPins(db)[a.stack];
  // свой файл закрепления в запись топологии не входит
  const own = (files: string[]) => (pin ? files.filter((f) => f !== OVERRIDE) : files);
  if (entry) {
    const next = { ...entry, files: own(entry.files), level: a.entry.level };
    const text = structure({ ...a.entry, files: own(a.entry.files) }, next);
    if (text) add('structure', `изменился состав проекта: ${text}`, 'draft', null, next);
  } else add('status', `проект больше нельзя записать в топологию: ${seen.refusal ?? seen.notes.join('; ')}`, null);

  const main = Object.values(a.entry.roles)[0]?.containers[0];
  // проверка старше закрепления о нём ещё не знает
  if (pin && main && print.containers[main] && readDiscovered(db)[a.server].at > pin.at) {
    const c = print.containers[main];
    const want = `${pin.image}:${pin.tag}@${pin.digest}`;
    const file = print.files[OVERRIDE];
    const why = c.image !== want ? `работает ${c.image}${c.version ? ` (версия ${c.version})` : ''}`
      : file === undefined ? `проект запущен без файла ${OVERRIDE}: следующий запуск может вернуть другую версию`
        : file !== envHash(db, overrideFile(c.service, pin.image, pin)) ? `файл ${OVERRIDE} ${file === null ? 'удалён' : 'изменён'}` : null;
    if (why) add('pin', `Orbit закрепил ${pin.image}:${pin.tag}, но ${why}`, manage ? 'repin' : 'record', manage ? 'pin' : null);
    if (why && manage) items.at(-1)!.pin = { module: registry.roleOwner(a.roles[0])!.module.id, image: pin.image };
  }
  if (!b) return items;
  for (const [n, c] of Object.entries(print.containers)) {
    const was = b.containers[n];
    if (!was || (pin && n === main) || was.id === c.id) continue;
    add(`image:${n}`, `контейнер ${n} работает на другом образе: было ${was.image}${was.version ? ` (${was.version})` : ''}, стало ${c.image}${c.version ? ` (${c.version})` : ''}`, 'record');
  }
  for (const f of own(Object.keys(b.files))) {
    const now = print.files[f];
    if (now !== undefined && now !== b.files[f]) add(`compose:${f}`, now === null ? `файл ${f} удалён` : `файл ${f} изменён`, 'record');
  }
  const set = readAdoptedEnv(db)[a.stack] ?? {};
  for (const name of sorted([...new Set([...Object.keys(b.env), ...Object.keys(print.env)])])) {
    if (b.env[name] === print.env[name]) continue;
    const what = b.env[name] === undefined ? 'добавлен' : print.env[name] === undefined ? 'удалён' : 'изменён';
    add(`env:${name}`, `.env: параметр ${name} ${what}${Object.hasOwn(set, name) ? ' (значение задавал Orbit)' : ''}`, 'record', manage && Object.hasOwn(set, name) ? 'env' : null);
  }
  return items;
}

function ufwDrift(t: Topology, server: string, ufw: Ufw | null | undefined, b: Baseline['ufw'][string] | undefined): DriftItem[] {
  if (!ufw || !b) return [];
  const items: DriftItem[] = [];
  const managed = !!t.firewall.per_server?.[server]?.manage;
  const add = (id: string, text: string, accept: DriftItem['accept'], restore: DriftItem['restore']) => items.push({ id, project: null, stack: null, text, accept, restore });
  const diff = (was: string[], now: string[]) => [...now.filter((r) => !was.includes(r)).map((r) => `добавлено «${r}»`), ...was.filter((r) => !now.includes(r)).map((r) => `удалено «${r}»`)].join(', ');
  if (b.enabled !== null && b.enabled !== ufw.enabled) add('ufw:enabled', `UFW ${ufw.enabled ? 'включён' : 'выключен'} не через Orbit`, managed ? null : 'record', managed ? 'plan' : null);
  // отмеченное к удалению убирает сам Orbit
  const dropped = t.firewall.per_server?.[server]?.delete_foreign ?? [];
  const foreign = diff(b.foreign.filter((r) => ufw.foreign.includes(r) || !dropped.includes(r)), ufw.foreign);
  if (foreign) add('ufw:foreign', `правила UFW, которыми Orbit не управляет: ${foreign}`, 'record', null);
  const orbit = b.orbit && diff(b.orbit, ufw.orbit);
  if (orbit) add('ufw:orbit', `правила UFW, заданные Orbit: ${orbit}`, managed ? null : 'record', managed ? 'plan' : null);
  if (managed && ufw.docker.length) add('ufw:docker', `порты Docker, закрытые Orbit: на сервере иначе, план вернёт «${ufw.docker.join('», «')}»`, null, 'plan');
  return items;
}

/** Порты сайтов и VPN открыты намеренно. */
const PUBLIC = [80, 443];

export function driftOf(db: Db, registry: ModuleRegistry, t: Topology | null): ServerDrift[] {
  const b = baseline(db);
  const found = readDiscovered(db);
  const failed = read<Record<string, { at: string; message: string }>>(db, FAILED, {});
  const pins = readAdoptedPins(db);
  const stacks = adoptedStacks(t);
  return [...new Set(stacks.map((a) => a.server))].map((server) => {
    const mine = stacks.filter((a) => a.server === server);
    const d = found[server];
    const error = failed[server] ?? null;
    if (!d) return { server, at: null, error, items: [], risks: [] };
    const floating = mine.filter((a) => !pins[a.stack]).flatMap((a) => (d.projects.find((p) => p.name === a.project)?.roles ?? []).filter((r) => r.floating).map((r) => `${r.role} (проект ${a.project})`));
    const open = d.published.filter((p) => !(p.proto === 'tcp' && PUBLIC.includes(p.port)) && !d.ufw?.closed.some((c) => c.port === p.port && c.proto === p.proto));
    return {
      server, at: d.at, error,
      items: [...mine.flatMap((a) => projectDrift(db, registry, a, b.projects[a.stack])), ...ufwDrift(t!, server, d.ufw, b.ufw[server])],
      risks: [
        ...(d.ufw === null ? ['правила UFW прочитать не удалось: их изменения не видны'] : []),
        ...(floating.length ? [`версия не закреплена (плавающий тег): ${floating.join(', ')}`] : []),
        ...(open.length ? [`порты Docker открыты в обход UFW: ${open.map((p) => `${p.port}/${p.proto} (${p.container})`).join(', ')}`] : []),
      ],
    };
  });
}

/** «Принять»: запись Orbit становится такой, как на сервере при последней проверке. Ответ: причина отказа или null. */
export function acceptDrift(db: Db, registry: ModuleRegistry, t: Topology | null, server: string, project: string | null, id: string, at: string): string | null {
  const now = driftOf(db, registry, t).find((s) => s.server === server);
  if (now?.at !== at) return 'Сервер проверили заново: посмотрите новый список расхождений.';
  const item = now.items.find((i) => i.id === id && i.project === project);
  if (!item) return 'Этого расхождения больше нет.';
  if (item.accept !== 'record') return 'Это расхождение принимается иначе: обновите страницу.';
  const b = baseline(db);
  const [kind, name] = [id.split(':')[0], id.slice(id.indexOf(':') + 1)];
  if (kind === 'ufw') {
    const ufw = readDiscovered(db)[server].ufw!;
    Object.assign(b.ufw[server], { [name]: ufw[name as keyof Rules] });
  } else {
    const stack = item.stack!;
    const print = seenOf(db, server, project!)!.print!;
    const have = (b.projects[stack] ??= print);
    if (kind === 'pin') {
      writeAdoptedPin(db, stack, null);
      have.containers = { ...have.containers, ...print.containers };
      if (print.files[OVERRIDE] !== undefined) have.files[OVERRIDE] = print.files[OVERRIDE];
    } else if (kind === 'image') have.containers[name] = print.containers[name];
    else if (kind === 'compose') have.files[name] = print.files[name];
    else {
      if (print.env[name] === undefined) delete have.env[name];
      else have.env[name] = print.env[name];
      // значение теперь задаёт администратор: вернуть его Orbit больше не предлагает
      const { [name]: own, ...rest } = readAdoptedEnv(db)[stack] ?? {};
      if (own !== undefined) { writeAdoptedEnv(db, stack, null); if (Object.keys(rest).length) writeAdoptedEnv(db, stack, rest); }
    }
  }
  save(db, b);
  return null;
}
