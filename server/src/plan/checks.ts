// Проверки плана: то, что Komodo принял бы молча, а сервис сломался бы или потерял данные. Действуют на любом пути, не только при откате.
import { TOKEN_SECRET } from '../backup/token.ts';
import { READ_TIMEOUT_MS, type StackApi } from '../komodo/client.ts';
import type { ModuleRegistry } from '../modules/registry.ts';
import { capabilityProvider, placedRoles, variableName, type PlacedRole } from '../render/context.ts';
import { renderTopology, type RenderedStack } from '../render/render.ts';
import { isMarker, secretFields, secretName } from '../topology/secrets.ts';
import { adoptedStackName, isAdopted, type Topology } from '../topology/types.ts';
import { readLock } from '../updates/pins.ts';
import { shellQuote } from '../util.ts';
import { PlanError, type KomodoState, type PlanInput, type Step } from './plan.ts';

/** Секрет, которым читаются уже лежащие на сервере данные: его значение вводит администратор (POST /api/plan/secrets). */
export interface LostSecret { name: string; module: string; role: string; server: string; secret: string }

/** Шаги, создающие или меняющие что-то на сервере; удаление и снятие с управления не в счёт. */
const ON_SERVER = new Set(['stack.create', 'stack.update', 'stack.deploy', 'file.write', 'ingress.switch', 'reload', 'stack.adopt', 'firewall.apply', 'hook']);

/** Роли с data, для которых нужно знать, остались ли тома: пропал секрет или роль создаётся заново. */
function dataNeeds(stacks: RenderedStack[], registry: ModuleRegistry, komodo: KomodoState) {
  return stacks.flatMap((st) => {
    const data = registry.get(st.module)!.roles[st.role].data;
    if (!data) return [];
    const lost = data.secrets.filter((s) => !komodo.variables.includes(variableName(st.module, s)));
    const fresh = !komodo.stacks[st.name];
    return lost.length || fresh ? [{ st, volumes: data.volumes, lost, fresh }] : [];
  });
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(\[[0-9;?]*[ -/]*[@-~]|\][^\x07]*\x07|.)/g;

/** Существующие тома из нужных планом, одна команда на сервер; null: прочитать не удалось. Недоступные серверы не опрашиваются. */
export async function collectVolumes(d: { topology: Topology; registry: ModuleRegistry; komodo: KomodoState; unreachable: Record<string, string>; client: Pick<StackApi, 'executeTerminal'> }): Promise<Record<string, Set<string> | null>> {
  const stacks = Object.values(renderTopology(d.topology, d.registry).servers).flatMap((s) => s.stacks);
  const wanted = new Map<string, string[]>();
  for (const { st, volumes } of dataNeeds(stacks, d.registry, d.komodo)) {
    if (!Object.hasOwn(d.unreachable, st.server)) wanted.set(st.server, [...(wanted.get(st.server) ?? []), ...volumes]);
  }
  return Object.fromEntries(await Promise.all([...wanted].map(async ([server, volumes]) => {
    const command = volumes.map((v) => `docker volume ls -q --filter ${shellQuote(`name=^${v}$`)}`).join(' && ');
    const r = await d.client.executeTerminal(server, command, 'orbit-data', READ_TIMEOUT_MS).catch(() => null);
    return [server, r?.exitCode === 0 ? new Set(r.lines.map((l) => l.replace(ANSI, '').trim()).filter((l) => volumes.includes(l))) : null] as const;
  })));
}

/** Название роли из манифеста; имя из кода, только если манифест названия не даёт. */
const roleTitle = (registry: ModuleRegistry, module: string, role: string) => registry.get(module)?.roles[role]?.title ?? role;

function checkServers(input: PlanInput, steps: Step[]): void {
  if (!input.servers) return;
  const missing = input.topology.servers.map((s) => s.id).filter((id) => !input.servers!.includes(id) && steps.some((x) => x.server === id && ON_SERVER.has(x.kind) && x.data?.hook !== 'remove'));
  if (missing.length) throw new PlanError('Есть серверы, не подключённые к Komodo.', undefined, `${missing.join(', ')}: подключите их к Komodo или уберите из настроек.`);
}

function checkData(input: PlanInput, want: RenderedStack[], steps: Step[]): void {
  const unread: string[] = [];
  const lost: LostSecret[] = [];
  const found: string[] = [];
  for (const n of dataNeeds(want, input.registry, input.komodo)) {
    const { server, role, module, name: stack } = n.st;
    if (Object.hasOwn(input.unreachable ?? {}, server)) continue;
    const have = input.volumes?.[server];
    if (!have) {
      unread.push(`${roleTitle(input.registry, module, role)} (${server})`);
      continue;
    }
    const volumes = n.volumes.filter((v) => have.has(v));
    if (!volumes.length) continue;
    if (n.lost.length) {
      found.push(`${roleTitle(input.registry, module, role)} (${server}): том ${volumes.join(', ')}`);
      lost.push(...n.lost.map((secret) => ({ name: variableName(module, secret), module, role, server, secret })));
    } else if (n.fresh) {
      for (const s of steps.filter((x) => x.stack === stack && x.kind === 'stack.deploy')) {
        s.dangerous = true;
        s.summary += `. На сервере остался том ${volumes.join(', ')}: сервис поднимется на данных того времени`;
      }
    }
  }
  if (unread.length) throw new PlanError('Неизвестно, остались ли на серверах прежние данные.', undefined, `Не прочитаны тома Docker: ${unread.join(', ')}. Проверьте связь с сервером и повторите.`);
  if (lost.length) {
    throw new PlanError('Остались данные без прежних паролей, новые пароли к ним не подойдут.', lost, `${found.join('; ')}. Восстановите контроллер из бэкапа или введите прежние значения секретов.`);
  }
}

/** Komodo при отсутствующей Variable сообщает об успехе и запускает контейнер с буквальным [[ИМЯ]]. */
function checkVariables(input: PlanInput, want: RenderedStack[], scheduled: Set<string>): void {
  const { topology, registry, komodo } = input;
  const problems = new Map<string, string>();
  const fields = (module: string) => {
    const schema = registry.configSchema(module);
    const title = registry.get(module)?.title ?? module;
    return schema ? secretFields(schema, topology.modules[module]?.config).map((f) => ({ ...f, name: variableName(module, secretName(f.path)), field: `${title}: «${typeof f.schema.title === 'string' ? f.schema.title : 'секретное значение'}»` })) : [];
  };
  // недоступный сервер и модуль без ролей план остальных не закрывают
  const up = (server: string) => !Object.hasOwn(input.unreachable ?? {}, server);
  const used = new Set(input.viaUpdate ? want.map((st) => st.module) : placedRoles(topology, registry).filter((p) => up(p.server.id)).map((p) => p.moduleId));
  for (const module of Object.keys(topology.modules).filter((m) => used.has(m))) {
    for (const f of fields(module)) if (isMarker(f.value) && !komodo.variables.includes(f.name)) problems.set(f.name, f.field);
  }
  const created = new Set([...komodo.variables, ...scheduled]);
  for (const st of want.filter((x) => up(x.server))) {
    // core_secrets пишет ядро шагами этого же плана; у обновления модуля таких шагов нет, и намеренно отсутствовать может только токен бота
    const own = registry.get(st.module)!.roles[st.role].stack!.core_secrets ?? [];
    const core = new Set((input.viaUpdate ? own.filter((s) => s === TOKEN_SECRET) : own).map((s) => variableName(st.module, s)));
    const text = [st.environment, st.pre_deploy, st.post_deploy, ...st.files.map((f) => f.contents)].join('\n');
    for (const [, name] of text.matchAll(/\[\[([A-Za-z0-9_]+)\]\]/g)) {
      if (created.has(name) || core.has(name) || problems.has(name)) continue;
      const token = Object.entries(registry.get(st.module)!.roles[st.role].tokens ?? {}).find(([s]) => variableName(st.module, s) === name)?.[1].title;
      problems.set(name, fields(st.module).find((f) => f.name === name)?.field ?? `${token ?? 'секрет'} для ${roleTitle(registry, st.module, st.role)} (${st.server})`);
    }
  }
  if (problems.size) {
    throw new PlanError('Секреты пропали из Komodo: сервисы получили бы пустышки вместо паролей.', undefined, `Введите значения заново и сохраните черновик. Не хватает: ${[...new Set(problems.values())].join('; ')}.`);
  }
}

const numbers = (v: string | number) => /^v?(\d+(?:\.\d+){0,2})$/.exec(String(v))?.[1].split('.').map(Number);

/** Действующая версия основного (первого в images.lock) образа роли-поставщика. */
function providerVersion(input: PlanInput, p: PlacedRole): string | undefined {
  const main = readLock(input.registry, p.moduleId!).find((i) => i.role === p.name);
  if (!main) return undefined;
  if (!isAdopted(p.server, p.name)) return input.pins?.find((x) => x.module === p.moduleId && x.image === main.image)?.tag ?? main.tag;
  const project = p.server.adopted?.find((a) => Object.hasOwn(a.roles, p.name));
  const pin = project && input.adoptedPins?.[adoptedStackName(p.server.id, project.project)];
  return pin?.image === main.image ? pin.tag : undefined;
}

function checkRequired(input: PlanInput): string[] {
  const { registry } = input;
  const placed = placedRoles(input.topology, registry);
  const low = new Map<string, string>();
  const unknown = new Set<string>();
  for (const p of placed) {
    if (!p.moduleId || isAdopted(p.server, p.name)) continue;
    for (const r of [...(p.role.requires ?? []), ...(registry.get(p.moduleId)!.requires ?? [])]) {
      if (r.min === undefined) continue;
      const provider = capabilityProvider(placed, registry, r.capability, p.server.id);
      if (!provider) continue;
      const version = providerVersion(input, provider);
      const have = version === undefined ? undefined : numbers(version);
      const need = numbers(r.min);
      const [who, what] = [p.role.title ?? p.name, provider.role.title ?? provider.name];
      if (!have || !need) unknown.add(`${who}: версия ${version ?? 'неизвестна'} у ${what} (${provider.server.id}) не сравнима с нужной ${r.min}`);
      else if (([0, 1, 2].map((i) => (have[i] ?? 0) - (need[i] ?? 0)).find((x) => x !== 0) ?? 0) < 0) low.set(`Версия на сервере ${provider.server.id} ниже нужной.`, `Нужна версия не ниже ${r.min} (${what} для ${who}), стоит ${version}. Обновите её.`);
    }
  }
  if (low.size) throw new PlanError([...low.keys()][0], undefined, [...low.values()].join(' '));
  return [...unknown];
}

/** Отказ бросает PlanError; возвращает предупреждения. Может пометить шаги опасными. */
export function checkPlan(input: PlanInput, want: RenderedStack[], steps: Step[], scheduled: Set<string>): string[] {
  checkServers(input, steps);
  // тома и Variables проверяются у планов по живому Komodo (план черновика и обновление модуля); расчёты без volumes их не имеют.
  // Обновление модуля тома не читает, поэтому пропавший секрет там отказ.
  if (input.volumes || input.viaUpdate) {
    // обновление не закрывают секреты чужих стеков: иначе сорвался бы и откат после восстановления копии
    const mine = input.viaUpdate ? want.filter((st) => input.viaUpdate!.includes(st.name)) : want;
    checkData(input, mine, steps);
    checkVariables(input, mine, scheduled);
  }
  return checkRequired(input);
}
