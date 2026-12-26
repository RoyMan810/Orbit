import { useState, type FormEvent } from 'react';
import { text } from './text.ts';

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
      return setMessage('Код не принят или время вышло. Введите пароль заново и дождитесь следующего кода: один код дважды не принимается.');
    }
    if (status === 403 && typeof data.message === 'string') {
      // ожидающий вход уже израсходован: снова с пароля
      setStep('password');
      setCode('');
      return setMessage(data.message);
    }
    if (status === 429) {
      return setMessage(typeof data.message === 'string' ? data.message : `Слишком много попыток, повторите через ${String(data.retryAfter)} с.`);
    }
    setMessage(status === 0 ? text.offline : status === 401 ? 'Неверное имя или пароль.' : 'Не удалось войти, попробуйте позже.');
  }

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>Вход</h2>
      {message ? <p role="alert">{message}</p> : expired && <p role="status">{text.loginAgain}</p>}
      {step === 'password' ? (
        <>
          <p><input placeholder="Имя" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} /></p>
          <p><input type="password" placeholder="Пароль" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></p>
        </>
      ) : (
        <>
          <p><input placeholder="Код TOTP" autoComplete="one-time-code" inputMode="numeric" autoFocus value={code} onChange={(e) => setCode(e.target.value)} /></p>
          <p><small>{text.loginRecovery}</small></p>
        </>
      )}
      <button type="submit">{step === 'password' ? 'Войти' : 'Подтвердить'}</button>
    </form>
  );
}
