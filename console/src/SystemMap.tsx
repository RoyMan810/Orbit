// Схема: серверы, их сервисы и связи между ними. Узлы на HTML, линии рисуются по их местам на экране и идут только между столбцами.
import { useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type MouseEvent } from 'react';
import { Tooltip } from '@mantine/core';
import { cascadeHref, roleTitles, serverHref, type ModuleInfo } from './lib.ts';
import { mapView, type Change, type ViewCascade, type ViewServer } from './mapView.ts';
import { Link } from './nav.tsx';
import { needsAddress } from './overview.ts';
import { Panel } from './server/Panel.tsx';
import { text } from './text.ts';
import { Hint, Status, type StatusKind } from './ui/ui.tsx';
import c from './SystemMap.module.css';

const t = text.overview;
type Kind = 'cascade' | 'manages' | 'uses';
/** ids: что выделяется вместе с линией. trunk: линии с одним началом идут общим стволом. */
interface Wire { id: string; a: string; b: string; kind: Kind; status?: StatusKind; change?: Change; ids: string[]; trunk: string; arrow?: boolean }
interface Line extends Omit<Wire, 'a' | 'b' | 'trunk'> { d: string; head?: string }
/** at: номер столбца, в котором стоит узел. */
interface Box { l: number; r: number; t: number; h: number; at: number }

const chip = (x: { server: string; role: string }) => `${x.server}/${x.role}`;

/** Путь с изломом под 45 градусов. */
function track(x1: number, y1: number, x2: number, y2: number): string {
  const bend = Math.min(Math.abs(y2 - y1), Math.max(x2 - x1 - 8, 0)) / 2;
  const mid = (x1 + x2) / 2;
  return `M${x1} ${y1}H${mid - bend}L${mid + bend} ${y2}H${x2}`;
}

/** Высота схемы, если не растягивать её до низа: по самому высокому столбцу. От нынешней высоты не зависит, поэтому перестановка экрана её не меняет. */
function naturalHeight(root: HTMLElement): number {
  const px = (e: Element, ...names: ('paddingTop' | 'paddingBottom' | 'rowGap')[]) => { const s = getComputedStyle(e); return names.map((n) => parseFloat(s[n]) || 0); };
  const tall = [...root.querySelectorAll('[data-stage]')].map((stage) => {
    const nodes = [...stage.children].filter((e) => e.tagName !== 'H3');
    const [top, gap] = px(stage, 'paddingTop', 'rowGap');
    return top + nodes.reduce((sum, e) => sum + e.getBoundingClientRect().height, 0) + gap * (nodes.length - 1);
  });
  return Math.max(0, ...tall) + px(root, 'paddingTop', 'paddingBottom').reduce((a, b) => a + b);
}

/** Линии по местам узлов: в соседний столбец через промежуток, в дальний над узлами, внутри столбца скобкой слева. */
function route(root: HTMLElement, wires: Wire[]): Line[] {
  const o = root.getBoundingClientRect();
  const rect = (e: Element, at: number): Box => { const r = e.getBoundingClientRect(); return { l: r.left - o.left, r: r.right - o.left, t: r.top - o.top, h: r.height, at }; };
  const stages = [...root.querySelectorAll('[data-stage]')].map(rect);
  const nodes = new Map([...root.querySelectorAll('[data-stage]')].flatMap((s, at) => [...s.querySelectorAll<HTMLElement>('[data-node]')].map((e) => [e.dataset.node!, rect(e, at)] as const)));
  const top = Math.max(0, ...[...root.querySelectorAll('h3')].map((e) => { const r = rect(e, 0); return r.t + r.h; }));
  const placed = wires.flatMap((w) => {
    const [a, b] = [nodes.get(w.a), nodes.get(w.b)];
    if (!a || !b) return [];
    const [lo, hi] = a.at <= b.at ? [a, b] : [b, a];
    return [{ w, a, b, lo, hi, near: hi.at - lo.at }];
  });
  type Placed = (typeof placed)[number];

  // место ствола в промежутке перед столбцом (или в полосе над узлами): поровну между всеми стволами
  const slots = new Map<string, string[]>();
  const take = (where: string, trunk: string) => { const l = slots.get(where) ?? []; if (!l.includes(trunk)) slots.set(where, [...l, trunk]); };
  const direct = (p: Placed) => p.near === 1 && p.w.kind === 'cascade';
  for (const p of placed) {
    if (direct(p)) continue;
    take(`${p.hi.at}`, p.w.trunk);
    if (p.near > 1) { take(`${p.lo.at + 1}`, p.w.trunk); take('top', p.w.trunk); }
  }
  const slot = (where: string, trunk: string, from: number, to: number) => { const l = slots.get(where)!; return from + ((to - from) * (l.indexOf(trunk) + 1)) / (l.length + 1); };
  const gap = (at: number, trunk: string) => slot(`${at}`, trunk, Math.max(stages[at - 1]?.r ?? 0, stages[at].l - 64), stages[at].l);

  // порты каскадов распределяются по стороне сервера в порядке линий
  const port = (p: Placed, node: Box, other: Box) => {
    if (p.w.kind !== 'cascade') return node.t + node.h / 2 + (node === (p.w.kind === 'manages' ? p.a : p.b) ? 4 : -4);
    const side = (x: Placed, n: Box) => (n === x.lo ? 'r' : 'l');
    const id = p.a === node ? p.w.a : p.w.b;
    const same = placed.flatMap((x) => (x.w.kind !== 'cascade' ? [] : ([[x.w.a, x.a, x.b], [x.w.b, x.b, x.a]] as const).filter(([n, box]) => n === id && side(x, box) === side(p, node)).map(([, , far]) => far)))
      .sort((x, y) => x.t - y.t);
    return node.t + (node.h * (same.indexOf(other) + 1)) / (same.length + 1);
  };
  return placed.map((p): Line => {
    const { lo, hi, near } = p;
    const { id, kind, status, change, ids, trunk, arrow } = p.w;
    const [y1, y2] = [port(p, lo, hi), port(p, hi, lo)];
    const d = near === 0 ? `M${lo.l} ${y1}H${gap(lo.at, trunk)}V${y2}H${hi.l}`
      : direct(p) ? track(lo.r, y1, hi.l, y2)
        : near === 1 ? `M${lo.r} ${y1}H${gap(hi.at, trunk)}V${y2}H${hi.l}`
          : `M${lo.r} ${y1}H${gap(lo.at + 1, trunk)}V${slot('top', trunk, top, top + 20)}H${gap(hi.at, trunk)}V${y2}H${hi.l}`;
    const [x, y, dir] = p.b === hi ? [hi.l, y2, -1] : [lo.r, y1, 1];
    return { id, kind, status, change, ids, d, head: arrow ? `M${x} ${y}l${dir * 11} -6v12z` : undefined };
  });
}

/** onHeight: сколько места нужно всей панели, чтобы схема поместилась без прокрутки. */
export function SystemMap({ modules, onHeight, ...source }: Omit<Parameters<typeof mapView>[0], 'modules'> & { modules: ModuleInfo[]; onHeight: (px: number) => void }) {
  const { applied, draft, rows, servers, links } = source;
  const view = useMemo(() => mapView({ applied, draft, rows, servers, links, modules }), [applied, draft, rows, servers, links, modules]);
  const title = roleTitles(modules);
  const wires = useMemo((): Wire[] => {
    const ends = (id: string) => (view.servers.find((s) => s.id === id)?.services ?? []).filter((s) => needsAddress(modules, s.role) || view.wires.some((w) => w.kind === 'manages' && w.to.server === id && w.to.role === s.role)).map((s) => chip({ server: id, role: s.role }));
    return [
      ...view.wires.map((w): Wire => { const [a, b] = [chip(w.from), chip(w.to)]; return { id: `${a} ${b}`, a, b, kind: w.kind, change: w.change, ids: [a, b], trunk: `${w.kind} ${w.kind === 'manages' ? a : b} ${w.change}` }; }),
      ...view.cascades.flatMap((l): Wire[] => {
        const node = `link:${l.key}`;
        const [a, b] = [`server:${l.from}`, `server:${l.to}`];
        const w = { kind: 'cascade' as const, status: l.status, change: l.change, ids: [node, a, b, ...ends(l.from), ...ends(l.to)], trunk: node };
        return [{ ...w, id: `${node} 1`, a, b: node }, { ...w, id: `${node} 2`, a: node, b, arrow: true }];
      }),
    ];
  }, [view, modules]);

  const map = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState<{ w: number; h: number; wide: boolean; lines: Line[] }>({ w: 0, h: 0, wide: false, lines: [] });
  useLayoutEffect(() => {
    const root = map.current;
    if (!root) return;
    const area = root.parentElement!;
    const draw = () => {
      setDrawn({ w: root.offsetWidth, h: root.offsetHeight, wide: root.offsetWidth > area.clientWidth, lines: route(root, wires) });
      onHeight(Math.ceil(naturalHeight(root) + area.parentElement!.offsetHeight - area.clientHeight));
    };
    draw();
    const ro = new ResizeObserver(draw);
    for (const e of [root, area, area.parentElement!, ...root.querySelectorAll('[data-stage], [data-node]')]) ro.observe(e);
    return () => ro.disconnect();
  }, [wires, onHeight]);

  // действует последнее событие: фокус снимает наведение, движение мыши перекрывает фокус
  const [hover, setHover] = useState<string>();
  const [focus, setFocus] = useState<string>();
  const hot = hover ?? focus;
  const lit = hot ? new Set([hot, ...wires.filter((w) => w.ids.includes(hot)).flatMap((w) => w.ids)]) : null;
  // схему прокрутили под неподвижной мышью: браузер сообщает о движении, которого не было
  const spot = useRef('');
  const move = (e: MouseEvent) => { const now = `${e.clientX} ${e.clientY}`; if (now !== spot.current) { spot.current = now; setHover(at(e)); } };
  const at = (e: MouseEvent | FocusEvent) => (e.target as Element).closest('a')?.querySelector<HTMLElement>('[data-node]')?.dataset.node;
  const dim = (...ids: string[]) => (lit && !ids.some((id) => lit.has(id)) ? true : undefined);

  const plate = (s: ViewServer) => (
    <article key={s.id} aria-label={s.id} className={c.plate} data-kind={s.status} data-change={s.change} data-node={`server:${s.id}`} data-dim={dim(`server:${s.id}`, ...s.services.map((x) => chip({ server: s.id, role: x.role })))}>
      <Link href={serverHref(s.id)} className={c.head}><strong>{s.id}</strong><Status kind={s.status}>{s.label}</Status></Link>
      {s.services.length ? (
        <ul>{s.services.map((x) => {
          const id = chip({ server: s.id, role: x.role });
          return (
            <li key={x.role}>
              <Link href={x.href} className={c.link}>
                <span className={c.chip} data-node={id} data-change={x.change} data-dim={dim(id)} data-lit={(lit?.has(id) ?? false) || undefined}>
                  <span className={c.name}><span>{x.title}<span className={c.sr}> {t.onServer(s.id)}</span></span>{x.status === 'ok' && <Status kind="ok" hideLabel>{x.label}</Status>}</span>
                  {x.domain && <span className={c.small}>{x.domain}</span>}
                  {x.status !== 'ok' && <Status kind={x.status}>{x.label}</Status>}
                  {x.change === 'edited' && <Status kind="draft">{t.edited}</Status>}
                </span>
              </Link>
            </li>
          );
        })}</ul>
      ) : <p>{t.noServices}</p>}
      {s.aux.length > 0 && <div className={c.aux}>{s.aux.map((x) => <span key={x.role}>{x.title} <Status kind={x.status} hideLabel={x.status === 'ok'}>{x.label}</Status></span>)}</div>}
    </article>
  );
  const pill = (l: ViewCascade) => (
    <Link key={l.key} href={cascadeHref(l.id)} className={c.link}>
      <span className={c.pill} data-kind={l.status} data-change={l.change} data-node={`link:${l.key}`} data-dim={dim(`link:${l.key}`)}>
        <span className={c.name}><strong>{l.id}<span className={c.sr}> {t.route(l.from, l.to)}</span></strong><Status kind={l.status}>{l.label}</Status></span>
        {l.change !== 'new' && <span className={c.checks}>
          {l.checks.length ? l.checks.map((x, i) => (
            <Tooltip key={i} label={`${t.checkHint[x.kind]}: ${x.label}`}><span aria-label={`${t.checks[x.kind]}: ${x.label}`}><Status kind={x.status}>{t.checks[x.kind]}</Status></span></Tooltip>
          )) : t.noLinkChecks}
        </span>}
      </span>
    </Link>
  );

  const named = (x: { server: string; role: string }) => t.object.service(title(x.role), x.server);
  const changed = view.servers.some((s) => s.change || s.services.some((x) => x.change)) || wires.some((w) => w.change);
  return (
    <Panel title={t.mapTitle}>
      <div className={c.scroll} role="region" aria-label={t.mapArea} tabIndex={0} onMouseMove={move} onMouseLeave={() => setHover(undefined)} onFocus={(e) => { setFocus(at(e)); setHover(undefined); }} onBlur={() => setFocus(undefined)}>
        <div ref={map} className={c.map}>
          {view.stages.map((s) => (
            <div key={`${s.kind} ${s.ids[0]}`} className={c.stage} data-stage={s.kind}>
              {s.title && <h3>{s.title}</h3>}
              {s.ids.map((id) => (s.kind === 'links' ? pill(view.cascades.find((l) => l.key === id)!) : plate(view.servers.find((x) => x.id === id)!)))}
            </div>
          ))}
          {view.servers.length <= 1 && <div className={c.alone}><p>{t.mapAlone} <Link href="/servers">{text.nav.servers}</Link>.</p></div>}
          <svg className={c.lines} width={drawn.w} height={drawn.h} aria-hidden>
            {drawn.lines.map((x) => <g key={x.id} data-line={x.kind} data-kind={x.status} data-change={x.change} data-dim={dim(...x.ids.filter((id) => id === hot))}><path d={x.d} />{x.head && <path className={c.arrow} d={x.head} />}</g>)}
          </svg>
        </div>
      </div>
      {(view.wires.length > 0 || view.cascades.length > 0) && <>
        <div className={c.legend} aria-hidden>
          {(['cascade', 'manages', 'uses', ...(changed ? ['draft' as const] : [])] as const).map((k) => (
            <span key={k}><svg width="34" height="12"><g data-line={k === 'draft' ? 'manages' : k} data-change={k === 'draft' ? 'new' : undefined}><path d={k === 'cascade' ? 'M0 6H26' : 'M0 6H34'} />{k === 'cascade' && <path className={c.arrow} d="M34 6l-11 -6v12z" />}</g></svg>{t.legend[k]}</span>
          ))}
          <Hint>{t.legend.hint}</Hint>
        </div>
        <ul className={c.sr} aria-label={t.relations}>
          {view.cascades.map((l) => <li key={l.key}>{t.says.cascade(l.from, l.to, l.label)}</li>)}
          {view.wires.map((w) => <li key={`${chip(w.from)} ${chip(w.to)}`}>{t.says[w.kind](named(w.from), named(w.to))}{w.change && ` (${t.says[w.change]})`}</li>)}
        </ul>
      </>}
      {drawn.wide && <Hint>{t.wide}</Hint>}
    </Panel>
  );
}
