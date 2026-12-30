// Каркас: боковое меню с группами, тема, выход.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useComputedColorScheme, useMantineColorScheme } from '@mantine/core';
import { api, DRAFT_CHANGED } from '../api.ts';
import type { Incident, Topology } from '../lib.ts';
import { Link } from '../nav.tsx';
import { draftDiffers } from '../overview.ts';
import { text } from '../text.ts';
import { Ic, IconButton } from './ui.tsx';
import c from './Shell.module.css';

const t = text.shell;
type Screen = keyof typeof text.nav;
export const GROUPS: { title: string; items: [href: string, name: Screen][] }[] = [
  { title: text.navGroups.watch, items: [['/', 'overview'], ['/incidents', 'incidents'], ['/journal', 'journal']] },
  { title: text.navGroups.config, items: [['/servers', 'servers'], ['/topology', 'topology'], ['/modules', 'modules'], ['/cascades', 'cascades'], ['/firewall', 'firewall'], ['/plan', 'plan']] },
  { title: text.navGroups.care, items: [['/updates', 'updates'], ['/backups', 'backups'], ['/settings', 'settings']] },
];
/** Экраны без своего пункта подсвечивают тот, откуда на них попадают. */
const PARENT: [string, string][] = [['/incidents/', '/incidents'], ['/rollback/', '/journal'], ['/adopt', '/servers'], ['/import', '/settings'], ['/welcome', '/settings']];
export const sectionOf = (path: string) => PARENT.find(([p]) => path.startsWith(p))?.[1] ?? path;

/** Отметки в меню. Не загрузилось: отметки нет, сам раздел покажет ошибку. */
function useMarks(path: string) {
  const [marks, setMarks] = useState({ open: 0, draft: false });
  useEffect(() => {
    let alive = true;
    const load = () => {
      void api<Incident[]>('/api/incidents?state=open').then((l) => alive && setMarks((m) => ({ ...m, open: l.filter((i) => i.state === 'open').length })), () => undefined);
      void api<{ topology: Topology; applied: Topology | null }>('/api/draft')
        .then((d) => alive && setMarks((m) => ({ ...m, draft: draftDiffers(d.topology, d.applied) })), () => undefined);
    };
    load();
    // инциденты открываются и без действий пользователя
    const timer = setInterval(load, 30_000);
    addEventListener(DRAFT_CHANGED, load);
    return () => { alive = false; clearInterval(timer); removeEventListener(DRAFT_CHANGED, load); };
  }, [path]);
  return marks;
}

/** Знак и название. Тот же рисунок в console/public/favicon.svg. */
const Brand = () => (
  <div className={c.brand}>
    <svg width="26" height="26" viewBox="0 0 32 32" aria-hidden>
      <path d="M17.9 5.2A11 11 0 1 0 26.8 14.1" fill="none" stroke="currentColor" strokeWidth="4.5" />
      <circle cx="23.8" cy="8.2" r="4.6" fill="var(--action)" />
    </svg>
    Orbit
  </div>
);

export function Shell({ path, user, onLogout, children }: { path: string; user: string; onLogout: () => void; children: ReactNode }) {
  const marks = useMarks(path);
  const here = sectionOf(path);
  const main = useRef<HTMLElement>(null);
  const shown = useRef(path);
  // после перехода клавиатура и диктор продолжают с нового экрана, а не с меню
  useEffect(() => {
    const name = GROUPS.flatMap((g) => g.items).find(([href]) => href === here)?.[1];
    document.title = name ? `${text.nav[name]} | Orbit` : 'Orbit';
    if (shown.current === path) return;
    shown.current = path;
    scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [path, here]);
  return (
    <div className={c.app}>
      <header className={c.side}>
        <Brand />
        <nav aria-label={t.nav}>
          {GROUPS.map((g) => (
            <div key={g.title} role="group" aria-label={g.title}>
              <div className={c.group} aria-hidden>{g.title}</div>
              {g.items.map(([href, name]) => (
                <Link key={href} href={href} current={here === href} className={c.item}>
                  <Ic name={name} /><span>{text.nav[name]}</span>
                  {name === 'incidents' && marks.open > 0 && <span className={c.mark} data-kind="fail" aria-label={t.openIncidents(marks.open)}>{marks.open}</span>}
                  {name === 'plan' && marks.draft && <span className={c.mark} data-kind="draft">{t.draftMark}</span>}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className={c.who}><span title={user}>{user}</span><ThemeButton /><IconButton icon="logout" label={t.logout} onClick={onLogout} /></div>
      </header>
      <main ref={main} tabIndex={-1} className={c.main}>{children}</main>
    </div>
  );
}

export function ThemeButton() {
  const dark = useComputedColorScheme('light') === 'dark';
  const { setColorScheme } = useMantineColorScheme();
  return <IconButton icon={dark ? 'light' : 'dark'} label={dark ? t.toLight : t.toDark} onClick={() => setColorScheme(dark ? 'light' : 'dark')} />;
}

/** Экраны до входа: вход и мастер. */
export const Outside = ({ children, wide }: { children: ReactNode; wide?: boolean }) => (
  <div className={c.outside}>
    <header><Brand /><ThemeButton /></header>
    <main className={c.sheet} data-wide={wide || undefined}>{children}</main>
  </div>
);
