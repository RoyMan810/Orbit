import { useEffect, useState, type ReactNode } from 'react';
import { text } from './text.ts';

// SPA-навигация без роутера: путь берётся из location, смена идёт через pushState.
let dirty = false;

/** Экраны с черновиком сообщают о несохранённых изменениях; их видит и navigate, и beforeunload. */
export function setDirty(v: boolean): void {
  dirty = v;
}

/** Переход без перезагрузки; при несохранённом черновике спрашивает подтверждение (force пропускает). */
export function navigate(href: string, force = false): void {
  if (!force && dirty && !confirm(text.unsaved)) return;
  dirty = false;
  history.pushState(null, '', href);
  dispatchEvent(new PopStateEvent('popstate'));
}

/** shortcut: кнопка «назад» браузера идёт без подтверждения; только pathname без query. */
export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = ''; // часть браузеров требует returnValue
      }
    };
    addEventListener('popstate', on);
    addEventListener('beforeunload', warn);
    return () => {
      removeEventListener('popstate', on);
      removeEventListener('beforeunload', warn);
    };
  }, []);
  return path;
}

export function Link({ href, children, style }: { href: string; children: ReactNode; style?: React.CSSProperties }) {
  return (
    <a href={href} style={style} onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      navigate(href);
    }}>{children}</a>
  );
}
