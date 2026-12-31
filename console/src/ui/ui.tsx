// Общие части экранов. Описание и правила: dev/docs/design-system.md
import { useState, type ReactNode } from 'react';
import { ActionIcon, Button, Loader, Title, Tooltip, type ActionIconProps } from '@mantine/core';
import { text } from '../text.ts';
import { iconProps, icons, type IconName } from './icons.ts';
import c from './ui.module.css';

const t = text.ui;

export function Ic({ name }: { name: IconName }) {
  const I = icons[name];
  return <I {...iconProps} className={c.icon} />;
}

/** Заголовок экрана и всё, что под ним. actions: действия всего экрана справа от заголовка. */
export function Page({ title, intro, actions, children }: { title: ReactNode; intro?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className={c.pageHead}>
        <div><Title order={1}>{title}</Title>{intro && <p className={c.intro}>{intro}</p>}</div>
        {actions && <div className={c.row}>{actions}</div>}
      </div>
      {children}
    </div>
  );
}

export function Section({ title, hint, actions, children, order = 2 }: { title: ReactNode; hint?: ReactNode; actions?: ReactNode; children?: ReactNode; order?: 2 | 3 }) {
  return (
    <section className={c.section}>
      <div className={c.sectionHead}><Title order={order}>{title}</Title>{actions && <div className={c.row}>{actions}</div>}</div>
      {hint && <p className={c.hint}>{hint}</p>}
      {children}
    </section>
  );
}

/** Ряд кнопок или полей с одинаковым шагом. */
export const Row = ({ children, end }: { children: ReactNode; end?: boolean }) => <div className={end ? `${c.row} ${c.rowEnd}` : c.row}>{children}</div>;
/** Поля формы в столбик, ширина для чтения. */
export const Stack = ({ children }: { children: ReactNode }) => <div className={c.stack}>{children}</div>;
export const Hint = ({ children }: { children: ReactNode }) => <span className={c.hint}>{children}</span>;

export type StatusKind = 'ok' | 'fail' | 'warn' | 'unknown' | 'stale' | 'skipped' | 'disabled' | 'running' | 'draft' | 'danger';

/** Статус: цвет, иконка и слово вместе. hideLabel только там, где рядом есть слово; слово остаётся для диктора и в подсказке. */
export function Status({ kind, children, hideLabel }: { kind: StatusKind; children: string; hideLabel?: boolean }) {
  if (hideLabel) return <Tooltip label={children}><span className={c.status} data-kind={kind} role="img" aria-label={children}><Ic name={kind} /></span></Tooltip>;
  return <span className={c.status} data-kind={kind}><Ic name={kind} />{children}</span>;
}

/** Сообщение на экране. Ошибки и предупреждения читаются диктором сразу (role=alert), остальное спокойно (role=status). */
export function Notice({ kind, title, children, action, quiet }: { kind: 'ok' | 'fail' | 'warn' | 'info' | 'draft' | 'unknown'; title?: ReactNode; children?: ReactNode; action?: ReactNode; /** Постоянная подсказка, а не событие: без role */ quiet?: boolean }) {
  return (
    <div className={c.notice} data-kind={kind} role={quiet ? undefined : kind === 'fail' || kind === 'warn' || kind === 'unknown' ? 'alert' : 'status'}>
      <Ic name={kind} />
      <div className={c.noticeBody}>{title && <strong>{title}</strong>}{children && <div>{children}</div>}</div>
      {action && <div className={c.row}>{action}</div>}
    </div>
  );
}

/** Ошибка словами; строки после первой технические и свёрнуты. */
export function ErrorText({ children }: { children: string }) {
  const [head, ...raw] = children.split('\n');
  return <>{head}{raw.length > 0 && <details><summary>{t.details}</summary><code>{raw.join('\n')}</code></details>}</>;
}

export const Loading = ({ children = text.loading }: { children?: ReactNode }) => <p className={c.loading} role="status"><Loader size={18} color="action" />{children}</p>;

/** Пусто: что здесь будет и что сделать. */
export const Empty = ({ children, action }: { children: ReactNode; action?: ReactNode }) => <div className={c.empty}><p>{children}</p>{action}</div>;

/** Данные не загрузились: причина и повтор. Не путать с пустым состоянием. */
export const LoadError = ({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) => (
  <Notice kind="fail" title={t.loadFailed} action={onRetry && <Button leftSection={<Ic name="refresh" />} onClick={onRetry}>{t.retry}</Button>}>{children}</Notice>
);

/** Кнопка только с иконкой: подпись обязательна, она же подсказка. */
export function IconButton({ icon, label, ...rest }: { icon: IconName; label: string; onClick?: () => void; disabled?: boolean } & Pick<ActionIconProps, 'color'>) {
  return <Tooltip label={label}><ActionIcon aria-label={label} {...rest}><Ic name={icon} /></ActionIcon></Tooltip>;
}

/** Команда, ключ или коды: моноширинный блок с копированием. */
export function CopyBlock({ value, copyLabel = t.copy }: { value: string; copyLabel?: string }) {
  const [state, setState] = useState<'copied' | 'failed' | null>(null);
  return (
    <div className={c.copy}>
      <pre>{value}</pre>
      <Button leftSection={<Ic name="copy" />} onClick={() => void navigator.clipboard.writeText(value).then(() => setState('copied'), () => setState('failed'))}>{state === 'copied' ? t.copied : copyLabel}</Button>
      {state === 'failed' && <span role="alert" className={c.hint}>{t.copyFailed}</span>}
    </div>
  );
}

/** Пары «название: значение». */
export function Facts({ items }: { items: [label: string, value: ReactNode][] }) {
  return <dl className={c.facts}>{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}
