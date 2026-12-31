import { useEffect, useState, type ReactNode } from 'react';
import { Button, type ButtonProps } from '@mantine/core';
import { text } from './text.ts';
import { ask } from './ui/dialog.tsx';
import c from './nav.module.css';

// SPA-навигация без роутера: путь берётся из location, смена идёт через pushState.
const dirty = new Set<string>();
let keyShown = false;
/** Адрес окна плана: оно открывается поверх экрана, экран под ним остаётся. */
export const PLAN = '/plan';
/** Запись истории. index: её номер, по нему видно, куда и на сколько шагов ушёл браузер. under и removeServer: экран под окном плана и сервер, который убирает этот план; переживают F5. restore: сервер ушёл из черновика этим же нажатием, закрытие окна его вернёт. */
interface Entry { index?: number; under?: string; removeServer?: string; restore?: boolean }
const entry = () => (history.state ?? {}) as Entry;
let index = 0;
/** Окно плана уже закрывается: history.back() срабатывает не сразу, второй Esc увёл бы ещё на шаг назад. */
let closing = false;
/** Идёт вопрос об уходе «назад» или «вперёд»: повторное нажатие второго окна не открывает. */
let asking = false;
const indexNow = (): number | undefined => entry().index;
const screenNow = (): string => (location.pathname === PLAN ? entry().under ?? '/' : location.pathname);
/** Черновик общий для всех экранов и переход его не теряет: спрашивают только формы со своим сохранением. */
const forms = () => [...dirty].some((f) => f !== 'draft');
/** Человек согласился уйти: формы экрана больше не спрашивают. */
export const dropForms = () => { for (const f of dirty) if (f !== 'draft') dirty.delete(f); };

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

/** Можно ли уйти с экрана: спрашивает подтверждение, если что-то потеряется. all: выход из консоли, пропадёт и черновик. */
export async function mayLeave(all = false): Promise<boolean> {
  if (keyShown && !(await ask({ ...text.backupKey.leave, danger: true }))) return false;
  return !(all ? dirty.size > 0 : forms()) || ask({ ...text.unsaved, danger: true });
}

/** Переход без перезагрузки; спрашивает подтверждение, если форма на экране не сохранена. Окно плана экран не меняет. */
export function navigate(href: string, plan: Pick<Entry, 'removeServer' | 'restore'> = {}): void {
  const from = screenNow();
  const open = () => {
    history.pushState({ index: ++index, ...(href === PLAN ? { under: from, ...plan } : {}) } satisfies Entry, '', href);
    dispatchEvent(new PopStateEvent('popstate'));
  };
  if (href === PLAN ? location.pathname !== PLAN : new URL(href, location.href).pathname === from) {
    open();
    // экран тот же и сам к разделу не прокрутит: /monitoring#checks поверх /monitoring
    if (href !== PLAN) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    return;
  }
  if (href !== PLAN) void mayLeave().then((ok) => { if (ok) { dropForms(); open(); } });
}

/** Закрывает окно плана: возвращает на экран, с которого его открыли; открытое по прямому адресу стоит поверх Обзора. */
export function closePlan(): void {
  if (location.pathname !== PLAN || closing) return;
  if (entry().under) {
    closing = true;
    forgetRemoval();
    return history.back();
  }
  history.replaceState({ index }, '', '/');
  dispatchEvent(new PopStateEvent('popstate'));
}

/** Удаление начато или окно закрыто: запись истории его больше не просит, ни после F5, ни по «Вперёд». */
export const forgetRemoval = () => history.replaceState({ ...entry(), removeServer: undefined, restore: undefined } satisfies Entry, '');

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

const whereNow = () => ({ screen: screenNow(), plan: location.pathname === PLAN, removeServer: location.pathname === PLAN ? entry().removeServer : undefined, restore: location.pathname === PLAN && !!entry().restore });

/** Открытый экран (pathname без query) и окно плана над ним. «Назад» и «вперёд» браузера при несохранённой форме возвращаются на место и спрашивают. */
export function usePath() {
  const [where, setWhere] = useState(whereNow);
  useUnloadWarning();
  useEffect(() => {
    index = indexNow() ?? 0;
    history.replaceState({ ...entry(), index }, '');
    // переходы, которые сделали мы сами: undo возвращает на место, leave уводит после согласия
    let own: 'undo' | 'leave' | null = null;
    let shown = screenNow();
    const show = () => { closing = false; shown = screenNow(); setWhere(whereNow()); };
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
      if (own === null && by !== 0 && screenNow() !== shown && (forms() || keyShown)) {
        own = 'undo';
        history.go(-by); // popstate отменить нельзя: переход уже случился
        if (asking) return;
        asking = true;
        void mayLeave().then((ok) => {
          asking = false;
          if (!ok) return;
          dropForms();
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
  return where;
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
