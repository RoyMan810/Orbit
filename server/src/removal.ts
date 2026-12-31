// Убрать сервер (ADR 0011): что уходит вместе с ним из топологии, отключение от Komodo и данные Orbit, хранящиеся по его имени.
import { isDeepStrictEqual } from 'node:util';
import { dropBaseline, recordFailure } from './adoption/drift.ts';
import { adoptedStacks, dropDiscovered, readAdoptedStacks, writeAdoptedEnv, writeAdoptedPin, type AdoptedStack } from './adoption/stacks.ts';
import { readOrbitStacks } from './apply/apply.ts';
import type { Db } from './db/index.ts';
import { addRevision, finishProcedure } from './journal.ts';
import type { StackApi } from './komodo/client.ts';
import type { ModuleRegistry } from './modules/registry.ts';
import { clearRotated, readRotated } from './monitoring/role-secrets.ts';
import { orbitStackNames } from './plan/plan.ts';
import { asList, effectiveRoles, placedRoles } from './render/context.ts';
import type { ServersApi } from './servers.ts';
import { appliedTopology, emptyTopology, isAdopted, storedTopology, writeDraft, type Topology } from './topology/types.ts';
import { validateTopology, type InstalledDomains } from './topology/validate.ts';
import { effectiveVersions } from './updates/pins.ts';

export const removedText = (name: string) => `Сервер ${name} убран. Агент Komodo на нём остаётся, Orbit его не удаляет.`;

/** Топология без сервера, а также ключи доменов и модули, которые без него никому не нужны. */
export function withoutServer(t: Topology, registry: ModuleRegistry, id: string): { next: Topology; domains: string[]; modules: string[] } {
  const next = structuredClone(t);
  next.servers = next.servers.filter((s) => s.id !== id);
  next.links = next.links.filter((l) => l.from !== id && l.to !== id);
  delete next.firewall.per_server?.[id];
  const points = next.monitoring?.points;
  if (points) next.monitoring!.points = points.filter((p) => p !== id);
  // схема требует непустых значений: пустой раздел равен отсутствующему
  if (points && !next.monitoring!.points!.length) delete next.monitoring!.points;
  if (next.monitoring && !Object.keys(next.monitoring).length) delete next.monitoring;
  const [was, now] = [placedRoles(t, registry), placedRoles(next, registry)];
  const domainsOf = (list: typeof was) => list.flatMap((p) => asList(p.role.expose).flatMap((e) => e.domain_key ?? []));
  const modulesOf = (list: typeof was) => list.flatMap((p) => p.moduleId ?? []);
  const orphans = (of: (list: typeof was) => string[]) => { const used = new Set(of(now)); return [...new Set(of(was))].filter((k) => !used.has(k)); };
  const [domains, modules] = [orphans(domainsOf), orphans(modulesOf)];
  for (const k of domains) delete next.domains[k];
  // параметры ingress и мониторинга живут на своих экранах и остаются
  const inSettings = (m: string) => ['ingress', 'monitoring'].some((r) => Object.hasOwn(registry.get(m)?.roles ?? {}, r));
  for (const m of modules) if (!(inSettings(m) && next.modules[m]?.config)) delete next.modules[m];
  return { next, domains, modules };
}

/** Порядок ролей и пустые разделы отличием не считаются (порядок ключей не учитывает само сравнение). */
function comparable(t: Topology): Topology {
  const c = structuredClone(t);
  for (const s of c.servers) s.roles.sort();
  if (!Object.keys(c.firewall.per_server ?? {}).length) delete c.firewall.per_server;
  if (c.monitoring && !c.monitoring.points?.length) delete c.monitoring.points;
  if (!Object.keys(c.monitoring ?? {}).length) delete c.monitoring;
  return c;
}

/** Черновик отличается от применённого не только убранным сервером. Осиротевшие домены и модули могут и уйти, и остаться прежними. */
export function hasOtherChanges(applied: Topology | null, draft: Topology, registry: ModuleRegistry, id: string): boolean {
  if (!applied) return true;
  const { next, domains, modules } = withoutServer(applied, registry, id);
  const orphans = <T>(to: Record<string, T>, from: Record<string, T>, mine: Record<string, T>, keys: string[]) => {
    for (const k of keys) if (Object.hasOwn(mine, k) && Object.hasOwn(from, k)) to[k] = from[k]; else delete to[k];
  };
  orphans(next.domains, applied.domains, draft.domains, domains);
  orphans(next.modules, applied.modules, draft.modules, modules);
  return !isDeepStrictEqual(comparable(next), comparable(draft));
}

export interface RemovalDeps { db: Db; registry: ModuleRegistry; /** Имя сервера Orbit из настроек установки. */ controllerServer?: string }
interface Refusal { error: string; message: string }

/** На этом сервере работает сам Orbit: по настройкам установки, применённому или черновику. */
const isController = ({ db, controllerServer }: RemovalDeps, name: string): boolean =>
  name === controllerServer || (['applied', 'topology'] as const).some((id) => storedTopology(db, id)?.servers.some((s) => s.id === name && s.roles.includes('controller')));
const CONTROLLER_REFUSAL: Refusal = { error: 'controller', message: 'Этот сервер убрать нельзя: на нём работает сам Orbit.' };

/** Почему план с этим черновиком нельзя применить как «Убрать сервер»; null: можно. */
export function removalRefusal(d: RemovalDeps, name: string): Refusal | null {
  const { db, registry } = d;
  if (isController(d, name)) return CONTROLLER_REFUSAL;
  const draft = storedTopology(db, 'topology') ?? emptyTopology();
  if (draft.servers.some((s) => s.id === name)) return { error: 'still_in_draft', message: `Сервер ${name} ещё есть в черновике. Уберите его из черновика, сохраните и повторите.` };
  if (hasOtherChanges(appliedTopology(db), draft, registry, name)) return { error: 'other_changes', message: 'В черновике есть и другие изменения. Сначала примените или отмените их, затем убирайте сервер.' };
  return null;
}

/** Процедуры удаления сервера, исход которых остался неизвестен. */
const interruptedOf = (db: Db) =>
  (db.prepare("SELECT id, kind, details FROM procedures WHERE status = 'unknown' AND kind IN ('apply', 'server.delete')").all() as { id: number; kind: string; details: string }[]).flatMap((p) => {
    const d = JSON.parse(p.details) as { id?: string; name?: string; forget?: boolean; remove_server?: { id: string | null; name: string } };
    if (p.kind === 'apply') return d.remove_server ? [{ procedure: p.id, ...d.remove_server, forget: false }] : [];
    return d.name ? [{ procedure: p.id, id: d.id ?? null, name: d.name, forget: !!d.forget }] : [];
  });
export const interruptedRemoval = (db: Db, name: string): boolean => interruptedOf(db).some((p) => p.name === name);
/** Имя сервера, запись которого в Komodo прерванное «Забыть сервер» уже удалило. */
export const interruptedForget = (db: Db, id: string): string | undefined => interruptedOf(db).find((p) => p.forget && p.id === id)?.name;

/** Удаляет запись в Komodo; ошибка не мешает, если записи уже нет (ответ потерялся, а запрос применился). */
export async function deleteServer(client: Pick<ServersApi, 'deleteServer' | 'listServers'>, id: string): Promise<void> {
  try {
    await client.deleteServer(id);
  } catch (e) {
    const gone = await client.listServers().then((list) => !list.some((s) => s.id === id), () => false);
    if (!gone) throw e;
  }
}

/** Стеки сервера, созданные Orbit: по учёту и по применённой топологии. */
function ownStacks(db: Db, registry: ModuleRegistry, applied: Topology | null, name: string): string[] {
  const server = applied?.servers.find((s) => s.id === name);
  const placed = server ? effectiveRoles(applied!, registry, server).filter((r) => !isAdopted(server, r)) : [];
  const recorded = readOrbitStacks(db);
  const roles = new Set([...placed, ...registry.list().flatMap((m) => Object.keys(m.roles))]);
  return [...roles].filter((r) => placed.includes(r) || recorded.includes(`${name}-${r}`)).map((r) => `${name}-${r}`);
}
const adoptedOf = (db: Db, applied: Topology | null, name: string): AdoptedStack[] =>
  [...readAdoptedStacks(db).filter((x) => !x.released), ...adoptedStacks(applied)].filter((x) => x.server === name);

type KomodoStacks = Awaited<ReturnType<StackApi['listStacks']>>;

/** Имя стека Orbit -> имя сервера, под которым его знает Orbit. */
function stackOwners(db: Db, registry: ModuleRegistry): Map<string, string> {
  const applied = appliedTopology(db);
  const roles = registry.list().flatMap((m) => Object.keys(m.roles)).sort((a, b) => b.length - a.length);
  const out = new Map<string, string>();
  for (const n of readOrbitStacks(db)) {
    const role = roles.find((r) => n.endsWith(`-${r}`));
    if (role) out.set(n, n.slice(0, -role.length - 1));
  }
  for (const s of applied?.servers ?? []) for (const n of ownStacks(db, registry, applied, s.id)) out.set(n, s.id);
  for (const x of [...readAdoptedStacks(db).filter((y) => !y.released), ...adoptedStacks(applied)]) out.set(x.stack, x.server);
  return out;
}

/** Тот ли это сервер, за который его принимает Orbit: имя в Komodo можно сменить, а привязка стеков (id сервера) остаётся. Общая проверка обоих маршрутов. */
export function identityRefusal(d: RemovalDeps, server: { id: string | null; name: string }, stacks: KomodoStacks): Refusal | null {
  const owners = stackOwners(d.db, d.registry);
  const bound = stacks.flatMap((s) => (s.info?.server_id && owners.has(s.name) ? [{ mine: s.info.server_id === server.id, owner: owners.get(s.name)! }] : []));
  if ([server.name, ...bound.filter((b) => b.mine).map((b) => b.owner)].some((n) => isController(d, n))) return CONTROLLER_REFUSAL;
  const other = bound.find((b) => b.mine !== (b.owner === server.name));
  return other ? { error: 'renamed', message: `Сервисы сервера ${other.owner} в Komodo привязаны к серверу с другим именем: похоже, его переименовали. Верните ему в Komodo имя ${other.owner} и повторите.` } : null;
}

/** На сервере есть то, что Orbit применял: пока он отвечает, это нужно остановить планом. stacks: null, если Komodo их не отдал, тогда верим учёту. */
export function hasServices(db: Db, registry: ModuleRegistry, { id, name }: { id: string; name: string }, stacks: KomodoStacks | null): boolean {
  const applied = appliedTopology(db);
  const own = ownStacks(db, registry, applied, name);
  // стек, удалённый в Komodo вручную, план уже не остановит: ждать его незачем
  const live = stacks ? stacks.some((s) => own.includes(s.name) || (s.info?.server_id === id && readOrbitStacks(db).includes(s.name))) : own.length > 0;
  return !!applied?.servers.find((s) => s.id === name)?.roles.length || live || adoptedOf(db, applied, name).length > 0;
}

/** Все стеки сервера, о которых знает Orbit: их записи в Komodo после удаления сервера никому не нужны. */
export const knownStacks = (db: Db, registry: ModuleRegistry, name: string): string[] => {
  const applied = appliedTopology(db);
  return [...new Set([...ownStacks(db, registry, applied, name), ...adoptedOf(db, applied, name).map((x) => x.stack)])];
};

/** Записи стеков забытого сервера. Только отвязанные: DeleteStack привязанного стека сначала останавливает контейнеры. */
export async function deleteDetachedStacks(client: StackApi, names: string[]): Promise<void> {
  const existing = new Set((await client.listStacks()).map((s) => s.name));
  for (const n of names) if (existing.has(n) && (await client.getStack(n)).config.server_id === '') await client.deleteStack(n);
}

/** Почему забыть сервер нельзя: без него черновик или применённое состояние не собрать, и следующий план не построился бы. */
export function forgetRefusal(db: Db, registry: ModuleRegistry, name: string, installed?: InstalledDomains): string | null {
  const [applied, draft] = [appliedTopology(db), storedTopology(db, 'topology')];
  const errorOf = (t: Topology) => validateTopology(t, registry, installed).find((i) => i.severity === 'error');
  const unrenderable = (t: Topology) => { try { orbitStackNames(t, null, registry); return false; } catch { return true; } };
  const lost = draft && !errorOf(draft) ? errorOf(withoutServer(draft, registry, name).next) : undefined;
  if (!lost && !(applied && !unrenderable(applied) && unrenderable(withoutServer(applied, registry, name).next))) return null;
  return `Без сервера ${name} не работают сервисы на других серверах. ${lost ? `${lost.message} ${lost.hint} ` : ''}Сначала исправьте это в черновике и примените план, затем забудьте сервер.`;
}

/** Данные Orbit по имени сервера. Снятые установки остаются в учёте: новый сервер с тем же именем получит предупреждение. */
function dropState(db: Db, registry: ModuleRegistry, name: string, author: string, stacks: string[]): void {
  const adopted = adoptedOf(db, appliedTopology(db), name);
  writeDraft(db, 'orbit_stacks', readOrbitStacks(db).filter((n) => !stacks.includes(n)), author);
  writeDraft(db, 'adopted_stacks', readAdoptedStacks(db).map((x) => (x.server === name ? { ...x, released: true } : x)), author);
  for (const x of adopted) { writeAdoptedEnv(db, x.stack, null); writeAdoptedPin(db, x.stack, null); }
  clearRotated(db, readRotated(db).filter((x) => x.server === name));
  recordFailure(db, name, null);
  dropDiscovered(db, name);
  const names = [...stacks, ...registry.list().flatMap((m) => Object.keys(m.roles).map((r) => `${name}-${r}`))];
  for (const table of ['health_state', 'unfinished_stacks', 'pending_redeploy']) for (const n of names) db.prepare(`DELETE FROM ${table} WHERE stack = ?`).run(n);
  for (const table of ['firewall_check', 'firewall_apply']) db.prepare(`DELETE FROM ${table} WHERE server = ?`).run(name);
  db.prepare('DELETE FROM point_status WHERE point = ?').run(name);
}

/** Записи в Komodo больше нет: чистит данные сервера и пишет ревизию. forget: сервер уходит и из черновика, и из применённого. */
export function finishRemoval(db: Db, registry: ModuleRegistry, server: { id: string | null; name: string }, author: string, forget = false): void {
  const { name } = server;
  db.exec('BEGIN');
  try {
    const stacks = knownStacks(db, registry, name);
    dropState(db, registry, name, author, stacks);
    if (forget) {
      for (const id of ['applied', 'topology'] as const) {
        const t = storedTopology(db, id);
        if (t?.servers.some((s) => s.id === name)) writeDraft(db, id, withoutServer(t, registry, name).next, author);
      }
    }
    const applied = appliedTopology(db);
    for (const stack of stacks) dropBaseline(db, applied ?? emptyTopology(), stack, name);
    addRevision(db, author, forget ? `Сервер ${name} забыт: сервисы на нём не останавливались. Агент Komodo на нём остаётся.` : removedText(name), server, forget && applied ? { topology: applied, versions: effectiveVersions(db, registry) } : undefined);
    for (const p of interruptedOf(db)) if (p.name === name) finishProcedure(db, p.procedure, 'succeeded', undefined, true);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
