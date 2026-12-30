import { useEffect, useState } from 'react';
import { Button } from '@mantine/core';
import { api, ApiError, useAction } from './api.ts';
import { text } from './text.ts';
import { Facts, Hint, Notice, Row, Stack } from './ui/ui.tsx';

const t = text.loginInfo;

interface Props { server: string; role: string; domain?: string }

/** Как войти в установленную панель. Пароль только в состоянии: у другого сервиса и после ухода с экрана его нет. */
export const LoginInfo = (p: Props) => <Info key={`${p.server}/${p.role}`} {...p} />;

function Info({ server, role, domain }: Props) {
  const url = `/api/servers/${encodeURIComponent(server)}/login/${encodeURIComponent(role)}`;
  const [username, setUsername] = useState<string | null>(null);
  const [password, setPassword] = useState<string | null>(null);
  // поздний ответ после ухода с экрана React отбрасывает вместе с состоянием
  const { busy, message, run } = useAction();
  const fail = (e: Error) => `${t.failed}: ${e.message}`;

  useEffect(() => void run(async () => {
    try {
      setUsername((await api<{ username: string }>(url)).username);
    } catch (e) {
      // 404: входить не во что (роль без входа или принятая), блока нет
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
  }, fail), [url]);

  const show = () => run(async () => setPassword((await api<{ password: string }>(url, 'POST')).password), fail);

  const error = message && <Notice kind="fail">{message.text}</Notice>;
  if (username === null) return error;
  return (
    <Stack>
      <Facts items={[[t.user, username], [t.password, password ?? <Button variant="default" disabled={busy} onClick={() => void show()}>{t.show}</Button>]]} />
      {error}
      {domain && <Row><Button component="a" href={`https://${domain}`} target="_blank" rel="noreferrer">{t.open}</Button></Row>}
      <Hint>{t.changed}</Hint>
    </Stack>
  );
}
