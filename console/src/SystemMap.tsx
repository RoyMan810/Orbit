// Схема серверов и каскадов: станции и линии, как на щите диспетчера. Узлы на HTML, линии рисуются по их местам на экране.
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Tooltip } from '@mantine/core';
import type { Topology } from './lib.ts';
import { Link } from './nav.tsx';
import { layout, type MapLink, type MapServer } from './overview.ts';
import { text } from './text.ts';
import { Section, Status, type StatusKind } from './ui/ui.tsx';
import c from './SystemMap.module.css';

const t = text.overview;
interface Line { id: string; kind: StatusKind; d: string }

/** Путь с изломом под 45 градусов. */
function track(x1: number, y1: number, x2: number, y2: number): string {
  const dir = Math.sign(x2 - x1) || 1;
  const bend = Math.min(Math.abs(y2 - y1), Math.max(Math.abs(x2 - x1) - 8, 0)) / 2;
  const mid = (x1 + x2) / 2;
  return `M${x1} ${y1}H${mid - dir * bend}L${mid + dir * bend} ${y2}H${x2}`;
}

export function SystemMap({ applied, servers, links }: { applied: Topology; servers: MapServer[]; links: MapLink[] }) {
  const map = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState<{ w: number; h: number; wide: boolean; list: Line[] }>({ w: 0, h: 0, wide: false, list: [] });
  const plan = useMemo(() => layout(applied), [applied]);
  const byId = new Map(servers.map((s) => [s.id, s]));
  const linkById = new Map(links.map((l) => [l.id, l]));

  const key = JSON.stringify(links.map((l) => [l.id, l.status]));
  useLayoutEffect(() => {
    const root = map.current;
    if (!root) return;
    const draw = () => {
      const o = root.getBoundingClientRect();
      const box = (sel: string) => {
        const e = root.querySelector(sel);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { l: r.left - o.left + root.scrollLeft, r: r.right - o.left + root.scrollLeft, t: r.top - o.top, h: r.height };
      };
      // порты распределяются по стороне узла в порядке линий
      const ends = links.flatMap((l) => {
        const pill = box(`[data-link="${CSS.escape(l.id)}"]`);
        const from = box(`[data-server="${CSS.escape(l.from)}"]`);
        const to = box(`[data-server="${CSS.escape(l.to)}"]`);
        if (!pill || !from || !to) return [];
        return ([[from, l.from], [to, l.to]] as const).map(([node, id]) => ({ l, node, pill, y: pill.t + pill.h / 2, port: `${id}:${node.r <= pill.l ? 'r' : 'l'}` }));
      });
      const list = ends.map((e, i): Line => {
        const same = ends.filter((x) => x.port === e.port).sort((a, b) => a.y - b.y);
        const y = e.node.t + (e.node.h * (same.indexOf(e) + 1)) / (same.length + 1);
        const right = e.port.endsWith(':r');
        return { id: `${e.l.id}${i}`, kind: e.l.status, d: track(right ? e.node.r : e.node.l, y, right ? e.pill.l : e.pill.r, e.y) };
      });
      setLines({ w: root.scrollWidth, h: root.scrollHeight, wide: root.scrollWidth > root.clientWidth, list });
    };
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(root);
    [...root.children].forEach((x) => ro.observe(x));
    return () => ro.disconnect();
    // links здесь не нужен: key меняется вместе с составом и статусами
  }, [key, plan]);

  const node = (id: string) => {
    const s = byId.get(id)!;
    return (
      <article key={id} className={c.plate} data-kind={s.status} data-server={id}>
        <header><strong>{id}</strong><Status kind={s.status}>{s.label}</Status></header>
        {s.services.length ? <ul>{s.services.map((r) => <li key={r.role} data-kind={r.status}><span>{r.title}</span>{r.status === 'ok' ? <Status kind="ok" hideLabel>{r.label}</Status> : <Status kind={r.status}>{r.label}</Status>}</li>)}</ul> : <p>{t.noServices}</p>}
      </article>
    );
  };
  const pill = (id: string) => {
    const l = linkById.get(id)!;
    return (
      <Link key={id} href="/cascades" className={c.link}>
        <span className={c.pill} data-kind={l.status} data-link={id}>
          <span className={c.top}><strong>{id}</strong><Status kind={l.status}>{l.label}</Status></span>
          <span className={c.route}>{l.from} → {l.to}</span>
          <span className={c.checks}>
            {l.checks.length ? l.checks.map((x, i) => (
              <Tooltip key={i} label={`${t.checkHint[x.kind]}: ${x.label}`}><span aria-label={`${t.checks[x.kind]}: ${x.label}`}><Status kind={x.status}>{t.checks[x.kind]}</Status></span></Tooltip>
            )) : t.noLinkChecks}
          </span>
        </span>
      </Link>
    );
  };

  const last = plan.columns.length - 1;
  return (
    <Section title={t.mapTitle} hint={lines.wide ? `${t.mapHint}. ${t.wide}` : t.mapHint} actions={<Legend />}>
      <div ref={map} className={c.map} role="region" aria-label={t.mapTitle} tabIndex={0} data-only-loose={last < 0 || undefined}>
        <svg className={c.lines} width={lines.w} height={lines.h} aria-hidden>{lines.list.map((x) => <path key={x.id} d={x.d} data-kind={x.kind} />)}</svg>
        {plan.loose.length > 0 && <div className={c.col} data-loose><h3>{t.loose}</h3>{plan.loose.map(node)}</div>}
        {plan.columns.map((ids, i) => (
          <Fragment key={i}>
            <div className={c.col}><h3>{i === 0 ? t.entry : i === last ? t.exit : ids.every((id) => links.some((l) => l.from === id)) ? t.middle : t.middleExit}</h3><div className={c.spread}>{ids.map(node)}</div></div>
            {i < last && <div className={`${c.col} ${c.lane}`}><h3>{t.links}</h3><div className={c.spread}>{plan.lanes[i].map((l) => pill(l.id))}</div></div>}
          </Fragment>
        ))}
      </div>
    </Section>
  );
}

const Legend = () => (
  <div className={c.legend} aria-hidden>
    {(['ok', 'fail', 'warn', 'unknown', 'skipped'] as const).map((k) => <span key={k}><svg className={c.sample} width="30" height="8"><path d="M0 4H30" data-kind={k} /></svg>{t.service[k]}</span>)}
  </div>
);
