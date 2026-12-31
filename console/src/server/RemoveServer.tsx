// «Убрать сервер»: вопрос с вводом имени, затем план, отключение или «Забыть». Что из этого возможно, решает removalOf.
import { useEffect, useRef, useState } from 'react';
import { Button } from '@mantine/core';
import { api, ApiError } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { adoptedProject, draftDiffers, roleTitles } from '../lib.ts';
import { autoRoles, removeServer } from '../services.ts';
import { text } from '../text.ts';
import { ask } from '../ui/dialog.tsx';
import { LongTask } from '../ui/LongTask.tsx';
import { Ic, Notice } from '../ui/ui.tsx';
import { removalOf, type ListedServer, type ServerRow } from './state.ts';
import c from './server.module.css';

const t = text.server.drop;

export interface RemoveProps { row: ListedServer; info?: ServerRow; /** Есть ли запись в Komodo; null: список не прочитан */ inKomodo: boolean | null; /** Сервер убран без плана; disconnected: он был подключён, а не только стоял в черновике */ onGone: (id: string, disconnected: boolean) => void; /** Перечитать список серверов */ onStale: () => void }

/** Кнопка для шапки и то, что показывается под ней. На сервере Orbit нет ни того, ни другого. */
export function useRemoveServer({ row, info, inKomodo, onGone, onStale }: RemoveProps) {
  const d = useSharedDraft();
  const id = row.name;
  const [asked, setAsked] = useState(false);
  const [since, setSince] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // пока вопрос открыт, черновик и связь могут измениться
  const now = useRef(d);
  useEffect(() => { now.current = d; });
  const topology = d.topology!;
  const { applied, modules } = d;
  const can = removalOf({ id, link: row.link, inKomodo, topology, applied, modules, phase: d.run.state?.phase, changed: d.changed });
  const why = 'why' in can ? can.why : null;
  // причина ушла: при следующей правке предупреждение само не всплывает
  useEffect(() => { if (!why) setAsked(false); }, [why]);
  const latest = useRef(can);
  useEffect(() => { latest.current = can; });
  if ([topology, applied].some((x) => x?.servers.some((s) => s.id === id && s.roles.includes('controller')))) return { button: null, status: null };

  /** false: черновик не сохранился, сервер в нём остался. Причину показывает полоса изменений. */
  const dropDraft = async () => {
    const x = now.current;
    if (!x.topology!.servers.some((s) => s.id === id)) return true;
    x.setTopology(removeServer(x.topology!, x.modules, id));
    return (await x.save()) === 'saved';
  };
  const toPlan = () => {
    const x = now.current;
    x.run.dismiss(); // итог прошлого применения не должен выглядеть итогом этого
    // сервера в черновике уже нет: его убрала прошлая попытка, и она могла что-то остановить
    const restore = x.topology!.servers.some((s) => s.id === id);
    x.setTopology(removeServer(x.topology!, x.modules, id));
    x.openPlan({ removeServer: id, restore });
  };
  const disconnect = async (forget: boolean) => {
    setSince(Date.now());
    try {
      await api(`/api/servers/${encodeURIComponent(info!.id)}`, 'DELETE', { confirm: id, ...(forget ? { forget } : {}) });
    } catch (e) {
      const known = e instanceof ApiError && typeof e.body.message === 'string';
      // от прерванного применения остались сервисы: их останавливает план
      if (known && e.body.error === 'has_services' && !forget && !draftDiffers(now.current.topology!, now.current.applied)) return toPlan();
      // ответ потерян: сервер мог уже отключиться, итог прошлого удаления в полосе звал бы убрать его ещё раз
      if (!known) now.current.run.dismiss();
      setError(known ? e.message : t.lost);
      onStale();
      // правок в черновике нет: removalOf при них не пускает
      if (forget) await now.current.reload();
      return;
    } finally {
      setSince(null);
    }
    now.current.run.dismiss(); // итог сорванного удаления в полосе звал бы убрать этот сервер ещё раз
    if (forget) await now.current.reload();
    if (forget || await dropDraft()) onGone(id, true); else onStale();
  };

  const start = async () => {
    setError(null);
    setAsked('why' in can);
    if (!('how' in can)) return;
    const { how } = can;
    const s = applied?.servers.find((x) => x.id === id);
    const title = roleTitles(modules);
    const own = s ? [...s.roles.filter((r) => !adoptedProject(s, r)).map((r) => title(r, r === 'ingress' ? `ingress-${s.ingress}` : undefined)), ...autoRoles(applied!, modules, id).map((r) => title(r))] : [];
    const links = [...new Map([...topology.links, ...(applied?.links ?? [])].map((l) => [l.id, l])).values()].filter((l) => l.from === id || l.to === id).map((l) => `${l.from} → ${l.to}`);
    const adopted = [...(s?.adopted ?? []).map((a) => a.project), ...(s?.adopted_static ?? []).map((a) => title(a.role))];
    const list = (head: string, items: string[]) => items.length > 0 && <><p>{head}</p><ul className={c.lines}>{items.map((i) => <li key={i}>{i}</li>)}</ul></>;
    const what = <>
      {how === 'draft' && <p>{t.draftOnly}</p>}
      {how === 'forget' && <><p>{t.forgetWhat}</p>{list(t.mayRun, own)}</>}
      {how === 'plan' && (inKomodo ? list(t.stops, own) : <p>{t.noRecord}</p>)}
      {((how === 'plan' && inKomodo && !own.length) || how === 'disconnect') && <p>{t.nothing}</p>}
      {list(t.gone, links)}
      {how === 'forget' && links.length > 0 && <p>{t.gonePorts}</p>}
      {list(t.adopted, adopted)}
      {how !== 'draft' && <p>{t.stays}</p>}
    </>;
    const ok = how === 'plan' ? t.toPlan : how === 'forget' ? t.forget : t.open;
    const undo = how === 'plan' ? (topology.servers.some((x) => x.id === id) ? t.undoPlan : t.undoBegun) : how === 'draft' ? t.undoDraft : t.undoNow;
    if (!(await ask({ title: how === 'forget' ? t.askForget(id) : t.ask(id), what, undo, ok, danger: true, typed: { label: t.typed(id), value: id } }))) return;
    // спрашивали о другом действии: пусть прочитает новый вопрос
    if (!('how' in latest.current) || latest.current.how !== how) return;
    if (how === 'plan') toPlan();
    else if (how === 'draft') { if (await dropDraft()) onGone(id, false); } else await disconnect(how === 'forget');
  };

  return {
    button: <Button variant="subtle" color="fail" leftSection={<Ic name="remove" />} disabled={since !== null} onClick={() => void start()}>{'how' in can && can.how === 'forget' ? t.forget : t.open}</Button>,
    status: <>
      {since !== null && <LongTask title={t.running(id)} startedAt={since} stays="server" />}
      {error && <Notice kind="fail" title={t.failed}>{error}</Notice>}
      {asked && why && <Notice kind="warn" title={t.why.title}>{why}</Notice>}
    </>,
  };
}
