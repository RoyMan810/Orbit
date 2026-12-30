// Выбор сервисов для сервера. ServicePicker общий для страницы сервера и мастера добавления сервера.
import { useEffect, useMemo, useState } from 'react';
import { Button, Checkbox } from '@mantine/core';
import { apiOnce } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import type { ModuleInfo, ModuleRole, Topology } from '../lib.ts';
import { addServices, autoChanges, primaryFields, prunePicked, unavailable } from '../services.ts';
import { text } from '../text.ts';
import { LongTask } from '../ui/LongTask.tsx';
import { Hint, Ic, Row } from '../ui/ui.tsx';
import { emptyChoice } from './state.ts';
import c from './server.module.css';

const t = text.server.add;

/** Ответ о допустимых значениях обязательных полей. reason: добавить нельзя, failed: узнать не удалось. */
type Choice = { reason: string | null } | { failed: string };

/** Источник выбора (панель для ноды) есть только в черновике: пока план не применён, спрашивать некого. */
function notYetApplied(role: ModuleRole, modules: ModuleInfo[], next: Topology, applied: Topology | null): string | null {
  const placed = (x: Topology | null, r: string) => !!x?.servers.some((s) => s.roles.includes(r));
  for (const cap of role.requires ?? []) {
    const providers = modules.flatMap((m) => m.roles).filter((r) => r.provides?.includes(cap));
    if (!providers.some((r) => placed(applied, r.name))) return t.applyFirst(providers.filter((r) => placed(next, r.name)).map((r) => r.title));
  }
  return null;
}

export function ServicePicker({ server, value, onChange }: { server: string; value: string[]; onChange: (roles: string[]) => void }) {
  const { topology, modules, applied } = useSharedDraft();
  const has = topology!.servers.find((s) => s.id === server)?.roles ?? [];
  const list = modules.flatMap((m) => m.roles.filter((r) => !r.placement && r.name !== 'ingress' && !has.includes(r.name)).map((r) => ({ m, r })));
  const next = addServices(topology!, modules, server, value);
  const why = (r: ModuleRole) => unavailable(next, modules, server, r.name) ?? (primaryFields(r.config_schema ?? null).length ? notYetApplied(r, modules, next, applied) : null);

  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [attempt, setAttempt] = useState(0);
  const [since, setSince] = useState<number | null>(null);
  // спрашиваются только сервисы с обязательным выбором, которые можно было бы добавить; строка: чтобы не спрашивать заново при каждой перерисовке
  const wanted = list.filter(({ r }) => primaryFields(r.config_schema ?? null).length && why(r) === null).map(({ m, r }) => `${m.id} ${r.name}`).join('\n');
  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    setSince(Date.now());
    void Promise.all(wanted.split('\n').map(async (key): Promise<[string, Choice]> => {
      const [module, name] = key.split(' ');
      const role = modules.find((m) => m.id === module)!.roles.find((r) => r.name === name)!;
      try {
        const reply = await apiOnce<{ options: Record<string, unknown>; message?: string }>(`/api/modules/${encodeURIComponent(module)}/options?role=${encodeURIComponent(name)}&server=${encodeURIComponent(server)}`);
        return [name, { reason: emptyChoice(role, reply) }];
      } catch (e) {
        return [name, { failed: (e as Error).message }];
      }
    })).then((found) => { if (alive) { setChoices(Object.fromEntries(found)); setSince(null); } });
    return () => { alive = false; setSince(null); };
  }, [wanted, modules, server, attempt]);

  const rows = list.map(({ r }) => {
    const reason = why(r);
    const asked = reason === null && wanted.split('\n').some((k) => k.endsWith(` ${r.name}`));
    const choice = asked ? choices[r.name] : undefined;
    const failed = choice && 'failed' in choice ? t.failed(choice.failed) : null;
    return { r, failed, stop: reason ?? failed ?? (choice && 'reason' in choice ? choice.reason : null), wait: asked && !choice };
  });
  // отмеченное стало недоступно: отметка снимается, причина видна у строки
  const lost = value.filter((v) => rows.find((x) => x.r.name === v)?.stop !== null);
  useEffect(() => { if (lost.length) onChange(prunePicked(topology!, modules, server, value.filter((v) => !lost.includes(v)))); });

  const pick = (role: string, on: boolean) => onChange(on ? [...value, role] : prunePicked(topology!, modules, server, value.filter((r) => r !== role)));
  if (!list.length) return <Hint>{t.none}</Hint>;
  return (
    <>
      <ul className={c.picker}>
        {rows.map(({ r, failed, stop, wait }) => (
          <li key={r.name}>
            <Checkbox label={r.title} description={stop ?? r.description} checked={value.includes(r.name)} disabled={!value.includes(r.name) && (stop !== null || wait)} onChange={(e) => pick(r.name, e.target.checked)} />
            {failed && <Button leftSection={<Ic name="refresh" />} onClick={() => { setChoices({}); setAttempt(attempt + 1); }}>{text.ui.retry}</Button>}
          </li>
        ))}
      </ul>
      {since !== null && <LongTask title={t.reading} startedAt={since} stays="screen" />}
    </>
  );
}

/** Выбор, «Orbit сделает сам» и добавление в черновик. plan: черновик с выбранным. */
export function AddService({ server, plan, onAdd }: { server: string; plan: (roles: string[]) => Topology; onAdd: (roles: string[]) => void }) {
  const { topology, modules } = useSharedDraft();
  const [picked, setPicked] = useState<string[]>([]);
  const auto = useMemo(() => (picked.length ? autoChanges(topology!, plan(picked), modules, picked) : []), [topology, modules, picked, plan]);
  return (
    <div className={c.add}>
      <ServicePicker server={server} value={picked} onChange={setPicked} />
      {auto.length > 0 && <div role="status"><strong>{t.auto}</strong><ul className={c.lines}>{auto.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      <Row><Button variant="filled" leftSection={<Ic name="add" />} disabled={!picked.length} onClick={() => onAdd(picked)}>{t.ok}</Button>{!picked.length && <Hint>{t.pick}</Hint>}</Row>
    </div>
  );
}
