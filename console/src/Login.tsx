import { useState, type FormEvent } from 'react';
import { Button, PasswordInput, TextInput, Title } from '@mantine/core';
import { text } from './text.ts';
import { Outside } from './ui/Shell.tsx';
import { Hint, Notice, Stack } from './ui/ui.tsx';

const t = text.login;

// Вход в два шага: логин/пароль, затем код TOTP (без 2FA в Komodo вход не пускают).
export function Login({ expired = false, onDone }: { expired?: boolean; onDone: () => void }) {
  const [step, setStep] = useState<'password' | 'totp'>('password');
  const [message, setMessage] = useState<string | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');

  async function send(url: string, payload: object) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(() => null);
    if (!r) return { status: 0, data: {} };
    return { status: r.status, data: (await r.json().catch(() => ({}))) as Record<string, unknown> };
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setMessage(null);
    const { status, data } = step === 'password'
      ? await send('/api/auth/login', { username, password })
      : await send('/api/auth/totp', { code });
    if (data.ok) return onDone();
    if (data.totp) return setStep('totp');
    if (data.restart) {
      setStep('password');
      setPassword('');
      setCode('');
      return setMessage(t.restart);
    }
    if (status === 403 && typeof data.message === 'string') {
      // ожидающий вход уже израсходован: снова с пароля
      setStep('password');
      setCode('');
      return setMessage(data.message);
    }
    if (status === 429) {
      return setMessage(typeof data.message === 'string' ? data.message : t.tooMany(String(data.retryAfter)));
    }
    setMessage(status === 0 ? text.offline : status === 401 ? t.wrong : t.failed);
  }

  return (
    <Outside>
      <form onSubmit={(e) => void submit(e)}>
        <Title order={1}>{t.title}</Title>
        {message ? <Notice kind="fail">{message}</Notice> : expired && <Notice kind="info">{text.loginAgain}</Notice>}
        <Stack>
          {step === 'password' ? (
            <>
              <TextInput mt="md" label={t.name} autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} />
              <PasswordInput label={t.password} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </>
          ) : (
            <>
              <TextInput mt="md" label={t.code} description={t.codeHint} autoComplete="one-time-code" inputMode="numeric" autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
              <Hint>{text.loginRecovery}</Hint>
            </>
          )}
          <Button type="submit" variant="filled">{step === 'password' ? t.submit : t.confirm}</Button>
        </Stack>
      </form>
    </Outside>
  );
}
