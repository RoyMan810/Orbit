// Каркас: боковое меню с группами, тема, выход.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useComputedColorScheme, useMantineColorScheme } from '@mantine/core';
import { api } from '../api.ts';
import { useSharedDraft } from '../draft.tsx';
import { draftDiffers, type Incident } from '../lib.ts';
import { Link } from '../nav.tsx';
import { text } from '../text.ts';
import { ChangeBar } from './ChangeBar.tsx';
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
const PARENT: [string, string][] = [['/incidents/', '/incidents'], ['/rollback/', '/journal'], ['/adopt', '/servers'], ['/servers/', '/servers'], ['/import', '/settings'], ['/welcome', '/settings']];
export const sectionOf = (path: string) => PARENT.find(([p]) => path.startsWith(p))?.[1] ?? path;

/** Число открытых инцидентов для меню. Не загрузилось: отметки нет, сам раздел покажет ошибку. */
function useOpenIncidents(path: string) {
  const [open, setOpen] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => void api<Incident[]>('/api/incidents?state=open').then((l) => alive && setOpen(l.filter((i) => i.state === 'open').length), () => undefined);
    load();
    // инциденты открываются и без действий пользователя
    const timer = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, [path]);
  return open;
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
  const open = useOpenIncidents(path);
  const { topology, applied } = useSharedDraft();
  const here = sectionOf(path);
  const main = useRef<HTMLElement>(null);
  const shown = useRef(path);
  // после перехода клавиатура и диктор продолжают с нового экрана, а не с меню
  useEffect(() => {
    const name = GROUPS.flatMap((g) => g.items).find(([href]) => href === here)?.[1];
    document.title = name ? `${text.nav[name]} | Orbit` : 'Orbit';
    if (shown.current === path) return;
    shown.current = path;
    main.current?.focus({ preventScroll: true });
    // ссылка из окна плана ведёт к разделу экрана: /settings#monitoring
    const part = document.getElementById(location.hash.slice(1));
    if (part) part.scrollIntoView(); else scrollTo(0, 0);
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
                  {name === 'incidents' && open > 0 && <span className={c.mark} data-kind="fail" aria-label={t.openIncidents(open)}>{open}</span>}
                  {name === 'plan' && topology && draftDiffers(topology, applied) && <span className={c.mark} data-kind="draft">{t.draftMark}</span>}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className={c.who}><span title={user}>{user}</span><ThemeButton /><IconButton icon="logout" label={t.logout} onClick={onLogout} /></div>
      </header>
      <div className={c.col}>
        <main ref={main} tabIndex={-1} className={c.main}>{children}</main>
        <ChangeBar planOpen={planOpen} />
      </div>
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
