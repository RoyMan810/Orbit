// Каркас: меню строкой сверху, тема, выход, полоса изменений внизу.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useComputedColorScheme, useMantineColorScheme } from '@mantine/core';
import { api } from '../api.ts';
import type { Incident } from '../lib.ts';
import { Link } from '../nav.tsx';
import { menuMark } from '../overview.ts';
import { text } from '../text.ts';
import { ChangeBar } from './ChangeBar.tsx';
import { Ic, IconButton } from './ui.tsx';
import c from './Shell.module.css';

const t = text.shell;
type Screen = keyof typeof text.nav;
const ITEMS: [href: string, name: Screen][] = [
  ['/', 'overview'], ['/servers', 'servers'], ['/cascades', 'cascades'], ['/monitoring', 'monitoring'], ['/journal', 'journal'], ['/updates', 'updates'], ['/backups', 'backups'], ['/settings', 'settings'],
];
/** Экраны без своего пункта подсвечивают тот, откуда на них попадают. */
const PARENT: [string, string][] = [['/incidents/', '/monitoring'], ['/rollback/', '/journal'], ['/servers/', '/servers'], ['/cascades/', '/cascades'], ['/import', '/settings']];
const sectionOf = (path: string) => PARENT.find(([p]) => path.startsWith(p))?.[1] ?? path;

/** Открытые инциденты для меню. Не загрузилось: отметки нет, сам раздел покажет ошибку. */
function useOpenIncidents(path: string) {
  const [mark, setMark] = useState({ fails: 0, loads: 0 });
  useEffect(() => {
    let alive = true;
    const load = () => void api<Incident[]>('/api/incidents?state=open').then((l) => alive && setMark(menuMark(l)), () => undefined);
    load();
    // инциденты открываются и без действий пользователя
    const timer = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, [path]);
  return mark;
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

export function Shell({ path, planOpen, user, onLogout, children }: { path: string; planOpen: boolean; user: string; onLogout: () => void; children: ReactNode }) {
  const mark = useOpenIncidents(path);
  const marked = [mark.fails && t.openIncidents(mark.fails), mark.loads && t.openLoads(mark.loads)].filter(Boolean).join(', ');
  const here = sectionOf(path);
  const main = useRef<HTMLElement>(null);
  const shown = useRef(path);
  // после перехода клавиатура и диктор продолжают с нового экрана, а не с меню
  useEffect(() => {
    const name = ITEMS.find(([href]) => href === here)?.[1];
    document.title = name ? `${text.nav[name]} | Orbit` : 'Orbit';
    if (shown.current === path) return;
    shown.current = path;
    main.current?.focus({ preventScroll: true });
    // ссылка из окна плана ведёт к разделу экрана: /monitoring#checks
    const part = document.getElementById(location.hash.slice(1));
    if (part) part.scrollIntoView(); else scrollTo(0, 0);
  }, [path, here]);
  return (
    <div className={c.app}>
      <header className={c.top}>
        <Brand />
        <nav aria-label={t.nav}>
          {ITEMS.map(([href, name]) => (
            <Link key={href} href={href} current={here === href} className={c.item}>
              <Ic name={name} /><span>{text.nav[name]}</span>
              {name === 'monitoring' && marked && <span className={c.mark} data-load={!mark.fails || undefined} title={marked} aria-label={marked}>{!mark.fails && <Ic name="warn" />}{mark.fails + mark.loads}</span>}
            </Link>
          ))}
        </nav>
        <div className={c.who}><span title={user}>{user}</span><ThemeButton /><IconButton icon="logout" label={t.logout} onClick={onLogout} /></div>
      </header>
      <main ref={main} tabIndex={-1} className={c.main}>{children}</main>
      <ChangeBar planOpen={planOpen} />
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
