import type { ReactNode } from 'react';
import { Title } from '@mantine/core';
import c from './server.module.css';

/** Блок страницы сервера; id: якорь для ссылки из плана. */
export const Panel = ({ id, title, actions, className, children }: { id?: string; className?: string; title: string; actions?: ReactNode; children: ReactNode }) => (
  <section id={id} className={className ? `${c.panel} ${className}` : c.panel} aria-label={title}><div className={c.cardHead}><Title order={2} size="h3">{title}</Title>{actions}</div>{children}</section>
);
