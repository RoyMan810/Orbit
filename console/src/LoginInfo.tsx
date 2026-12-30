import { useEffect, useState } from 'react';
import { Button } from '@mantine/core';
import { api, ApiError, useAction } from './api.ts';
import { text } from './text.ts';
import { Facts, Hint, Ic, LoadError, Notice, Row, Stack } from './ui/ui.tsx';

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

  const load = () => run(async () => {
    try {
      setUsername((await api<{ username: string }>(url)).username);
    } catch (e) {
      // 404: входить не во что (роль без входа или принятая), блока нет
      if (!(e instanceof ApiError && e.status === 404)) throw e;
    }
  }, fail);
  useEffect(() => void load(), [url]);

  const show = () => run(async () => setPassword((await api<{ password: string }>(url, 'POST')).password), fail);

  if (username === null) return message && <LoadError onRetry={() => void load()}>{message.text}</LoadError>;
  const error = message && <Notice kind="fail">{message.text}</Notice>;
  return (
    <Stack>
      <Facts items={[[t.user, username], [t.password, <Row>{password}{/* одна и та же кнопка, при запросе не disabled: фокус не теряется */}<Button aria-disabled={busy} onClick={() => { if (busy) return; if (password === null) void show(); else setPassword(null); }}>{password === null ? t.show : t.hide}</Button>{domain && <Button component="a" href={`https://${domain}`} target="_blank" rel="noreferrer" leftSection={<Ic name="external" />}>{t.open}</Button>}</Row>]]} />
      {error}
      <Hint>{t.changed}</Hint>
    </Stack>
  );
}
