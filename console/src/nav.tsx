import { useEffect, useState, type ReactNode } from 'react';
import { Button, type ButtonProps } from '@mantine/core';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import c from './nav.module.css';

// SPA-навигация без роутера: путь берётся из location, смена идёт через pushState.
const dirty = new Set<string>();
let keyShown = false;
/** Номер открытой записи истории (лежит в history.state): по нему видно, куда и на сколько шагов ушёл браузер. */
let index = 0;
/** Идёт вопрос об уходе «назад» или «вперёд»: повторное нажатие второго окна не открывает. */
let asking = false;
const indexNow = (): number | undefined => (history.state as { index?: number } | null)?.index;

/** Формы сообщают о несохранённых изменениях; их видит и navigate, и beforeunload. */
export function setDirty(v: boolean, form = 'draft'): void {
  if (v) dirty.add(form);
  else dirty.delete(form);
}

/** Форма со своим сохранением (не черновик топологии). */
export function useDirty(form: string, v: boolean): void {
  useEffect(() => {
    setDirty(v, form);
    return () => setDirty(false, form);
  }, [form, v]);
}

/** На экране новый ключ бэкапов: показывается один раз, уход без сохранения теряет доступ к будущим копиям. */
export function setKeyShown(v: boolean): void {
  keyShown = v;
}

/** Есть что терять: несохранённый черновик или показанный один раз ключ. */
export const hasUnsaved = () => dirty.size > 0 || keyShown;

/** Можно ли уйти с экрана: спрашивает подтверждение, если что-то потеряется (force: черновик уже сохранён, остальные формы нет). */
export async function mayLeave(force = false): Promise<boolean> {
  if (keyShown && !(await ask({ ...text.backupKey.leave, danger: true }))) return false;
  return ![...dirty].some((f) => !force || f !== 'draft') || ask({ ...text.unsaved, danger: true });
}

/** Переход без перезагрузки; при несохранённом черновике спрашивает подтверждение (force пропускает). */
export function navigate(href: string, force = false): void {
  void mayLeave(force).then((ok) => {
    if (!ok) return;
    dirty.clear();
    history.pushState({ index: ++index }, '', href);
    dispatchEvent(new PopStateEvent('popstate'));
  });
}

/** Закрытие и перезагрузка страницы спрашивают подтверждение, пока есть что терять. */
export function useUnloadWarning(): void {
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (hasUnsaved()) {
        e.preventDefault();
        e.returnValue = ''; // часть браузеров требует returnValue
      }
    };
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, []);
}

/** Только pathname без query. «Назад» и «вперёд» браузера при несохранённом вводе возвращаются на место и спрашивают. */
export function usePath(): string {
  const [path, setPath] = useState(location.pathname);
  useUnloadWarning();
  useEffect(() => {
    index = indexNow() ?? 0;
    history.replaceState({ index }, '');
    // переходы, которые сделали мы сами: undo возвращает на место, leave уводит после согласия
    let own: 'undo' | 'leave' | null = null;
    let shown = location.pathname;
    const show = () => { shown = location.pathname; setPath(shown); };
    const on = () => {
      // новая запись от ссылки на якорь (#telegram): номер ей даём сами, экран тот же
      if (indexNow() === undefined) {
        history.replaceState({ index: ++index }, '');
        show();
        return;
      }
      const to = indexNow()!;
      const by = to - index;
      if (own === 'undo') { own = null; return; }
      if (own === null && by !== 0 && location.pathname !== shown && hasUnsaved()) {
        own = 'undo';
        history.go(-by); // popstate отменить нельзя: переход уже случился
        if (asking) return;
        asking = true;
        void mayLeave().then((ok) => {
          asking = false;
          if (!ok) return;
          dirty.clear();
          own = 'leave';
          history.go(by);
        });
        return;
      }
      own = null;
      index = to;
      show();
    };
    addEventListener('popstate', on);
    return () => removeEventListener('popstate', on);
  }, []);
  return path;
}

const go = (href: string) => (e: React.MouseEvent) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(href);
};

export function Link({ href, children, className = c.link, current }: { href: string; children: ReactNode; className?: string; /** Открытый сейчас раздел меню */ current?: boolean }) {
  return <a href={href} className={className} aria-current={current ? 'page' : undefined} onClick={go(href)}>{children}</a>;
}

/** Переход, который выглядит как кнопка. */
export function LinkButton({ href, children, ...rest }: { href: string; children: ReactNode } & Pick<ButtonProps, 'variant' | 'leftSection' | 'color'>) {
  return <Button component="a" href={href} onClick={go(href)} {...rest}>{children}</Button>;
}
