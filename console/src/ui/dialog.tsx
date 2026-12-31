// Свои диалоги вместо confirm, prompt и alert: что произойдёт и можно ли отменить.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Modal, TextInput } from '@mantine/core';
import { text } from '../text.ts';
import c from './dialog.module.css';

const t = text.ui.dialog;

export interface Question {
  title: string;
  /** Что произойдёт. */
  what: ReactNode;
  /** Можно ли отменить. */
  undo: ReactNode;
  /** Кнопка согласия: глагол действия. */
  ok: string;
  cancel?: string;
  /** Необратимое или опасное: красная кнопка. */
  danger?: boolean;
  /** Подтверждение вводом: кнопка включится, когда введено это слово. */
  typed?: { label: string; value: string };
}

type Open = Question & { id: number; answer: (yes: boolean) => void };
let show: ((q: Open) => void) | null = null;
let seq = 0;
let open = false;
/** Поверх экрана открыт вопрос: Esc относится к нему, а не к окну под ним. */
export const isAsking = () => open;

/** Вопрос администратору. true только при явном согласии: закрытие, Esc и отсутствие окна значат «нет». */
export function ask(q: Question): Promise<boolean> {
  return new Promise((answer) => { if (show) { open = true; show({ ...q, id: ++seq, answer }); } else answer(false); });
}

export function DialogHost() {
  const [q, setQ] = useState<Open | null>(null);
  useEffect(() => {
    show = (next) => setQ((prev) => { prev?.answer(false); return next; });
    return () => { show = null; };
  }, []);
  return q && <Dialog key={q.id} q={q} onAnswer={(yes) => { setTimeout(() => { open = seq !== q.id; }); q.answer(yes); setQ((cur) => (cur?.id === q.id ? null : cur)); }} />;
}

/** Окно исчезает сразу, поэтому фокус возвращаем сами; если экран уже увёл его дальше, не мешаем. Кнопки, открывшей окно, может уже не быть: тогда фокус на экране. */
export function useFocusBack(): void {
  const from = useRef(document.activeElement);
  useEffect(() => {
    const back = from.current;
    return () => { setTimeout(() => { if (document.activeElement === document.body) (back instanceof HTMLElement && back.isConnected && back !== document.body ? back : document.querySelector('main'))?.focus({ preventScroll: true }); }); };
  }, []);
}

function Dialog({ q, onAnswer }: { q: Open; onAnswer: (yes: boolean) => void }) {
  const [typed, setTyped] = useState('');
  useFocusBack();
  const ready = !q.typed || typed === q.typed.value;
  return (
    <Modal opened onClose={() => onAnswer(false)} title={q.title} closeButtonProps={{ 'aria-label': t.close }} transitionProps={{ duration: 0 }}>
      <form onSubmit={(e) => { e.preventDefault(); if (ready) onAnswer(true); }}>
        <h3 className={c.h}>{t.what}</h3>
        <div className={c.what}>{q.what}</div>
        <h3 className={c.h}>{t.undo}</h3>
        <div>{q.undo}</div>
        {q.typed && <TextInput mt="md" data-autofocus label={q.typed.label} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />}
        <div className={c.actions}>
          <Button data-autofocus={q.typed ? undefined : true} onClick={() => onAnswer(false)}>{q.cancel ?? t.cancel}</Button>
          <Button type="submit" variant="filled" color={q.danger ? 'fail' : 'action'} disabled={!ready}>{q.ok}</Button>
        </div>
      </form>
    </Modal>
  );
}
