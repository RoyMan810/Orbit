import { useEffect, useState } from 'react';

interface Plan { file: string; komodoVersion: string; hasKeys: boolean; replaced: string[]; warnings: string[]; dangerous: string }
interface Step { step: string; ok: boolean; error?: string }
interface Result { state: 'running' | 'ok' | 'failed' | 'unknown'; steps: Step[]; error: string | null; warnings?: string[]; recovery?: 'installer_restored' | 'installer_broken' | null }
type Json = Record<string, unknown>;

const STEP_TITLES: Record<string, string> = {
  down: '1. Удаление БД установщика', env: '2. Окружение и секреты Komodo', db: '3. Запуск БД', km: '4. Восстановление БД Komodo (km)', keys: '5. Ключи Komodo',
  up: '6. Запуск Core и periphery', orbit: '7. Хранилище и секреты Orbit', ingress: '8. Ingress', gatus: '9. Gatus',
};
const msg = (d: Json) => (typeof d.message === 'string' ? d.message : typeof d.error === 'string' ? d.error : 'Ошибка');

// Мастер, путь «Восстановить из бэкапа» (ТЗ 14.2, A12): файл копии контроллера, ключ age, проверка, план, подтверждение, ход.
export function SetupRestore({ onBack }: { onBack: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState('');
  const [uploaded, setUploaded] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [started, setStarted] = useState(false);
  const [done, setDone] = useState(false);
  const [reopened, setReopened] = useState(false);
  const [lost, setLost] = useState(0);

  async function check() {
    if (!file) return;
    setBusy(true); setMessage(null);
    try {
      if (uploaded !== file.name) {
        // тело запроса = сам файл: браузер читает его потоком, в память целиком файл не попадает
        const up = await fetch(`/api/setup/restore/upload?name=${encodeURIComponent(file.name)}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
        const d = (await up.json().catch(() => ({}))) as Json;
        if (up.status !== 201) return setMessage(msg(d));
        setUploaded(file.name);
      }
      const r = await fetch('/api/setup/restore/inspect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: file.name, key: key.trim() }) });
      const d = (await r.json().catch(() => ({}))) as Json;
      if (r.status !== 200) {
        if (d.error !== 'wrong_key' && d.error !== 'bad_key') setUploaded(null); // файл на сервере убран: повтор загрузит его снова
        return setMessage(msg(d));
      }
      setKey(''); // ключ больше не нужен: расшифровка выполнена
      setPlan(d as unknown as Plan);
    } catch {
      setMessage('Связь с Orbit прервана при загрузке. Повторите.');
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    setBusy(true); setMessage(null);
    try {
      const r = await fetch('/api/setup/restore/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm_dangerous: true }) });
      const d = (await r.json().catch(() => ({}))) as Json;
      if (r.status !== 202) return setMessage(msg(d));
      setStarted(true);
    } catch {
      setMessage('Связь с Orbit прервана, исход запуска неизвестен. Подождите минуту и нажмите кнопку снова: если восстановление уже идёт, Orbit ответит об этом.');
    } finally {
      setBusy(false);
    }
  }

  // Ход: юнит на хосте работает независимо от Orbit. Пока Orbit и ingress перезапускаются, ответов нет: ждём.
  // 410 = мастер завершён в восстановленной базе: Orbit перезапущен с восстановленными данными; итог шагов 8-9 покажет RestoreNotice после входа.
  useEffect(() => {
    if (!started || done) return;
    const t = setInterval(() => {
      void fetch('/api/setup/restore/status').then(async (r) => {
        if (r.status === 410) { setReopened(true); return setDone(true); }
        if (r.status === 401) return setLost((n) => n + 1);
        setLost(0);
        if (r.status !== 200) return;
        const d = (await r.json()) as { result: Result | null; last: Result | null };
        const res = d.result ?? d.last;
        if (res) setResult(res);
        if (res?.state === 'ok') setDone(true);
      }, () => undefined);
    }, 3000);
    return () => clearInterval(t);
  }, [started, done]);

  if (done && result?.state !== 'failed') {
    return (
      <main>
        <h1>{reopened ? 'Orbit перезапущен с восстановленными данными' : 'Восстановление завершено'}</h1>
        <p>{reopened ? 'Итог восстановления (в том числе ingress и Gatus) покажет главный экран после входа.' : 'Orbit перезапущен с восстановленным хранилищем.'} Войдите прежней учётной записью: итог процедуры и команды переподключения серверов (если нужны) будут на главном экране.</p>
        <p><button onClick={() => { location.href = '/login'; }}>Перейти ко входу</button></p>
      </main>
    );
  }

  return (
    <main>
      <h1>Восстановление контроллера из бэкапа</h1>
      {message && <p role="alert">{message}</p>}
      {!started && (
        <>
          <p><button onClick={onBack}>Назад к выбору</button></p>
          {!plan && (
            <section>
              <p>Нужен файл копии контроллера <code>&lt;сервер&gt;-ctl-&lt;уровень&gt;-&lt;UTC&gt;.tar.gz.age</code> и главный ключ шифрования (<code>AGE-SECRET-KEY-1…</code>), действовавший, когда делалась копия.</p>
              <p><small>Копия пришла в Telegram частями? Скачайте все части и склейте на своём компьютере: <code>cat файл.part.000 файл.part.001 … &gt; файл.tar.gz.age</code> (части названы <code>…part.000</code>, <code>.001</code> и т. д., порядок по номеру). Проверьте sha256 из подписи последней части.</small></p>
              <p><input type="file" accept=".age" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setUploaded(null); }} /></p>
              <p><input type="password" placeholder="Главный ключ шифрования" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} size={70} /></p>
              <p><small>Ключ используется только для расшифровки сейчас: он не записывается на диск и не показывается повторно.</small></p>
              <p><button disabled={!file || !key.trim() || busy} onClick={() => void check()}>{busy ? 'Загрузка и проверка…' : 'Загрузить и проверить'}</button></p>
            </section>
          )}
          {plan && (
            <section>
              <h2>План</h2>
              <p>Копия: <code>{plan.file}</code>, Komodo {plan.komodoVersion}.</p>
              <p>Будет заменено:</p>
              <ul>{plan.replaced.map((r) => <li key={r}>{r}</li>)}</ul>
              {plan.warnings.map((w) => <p key={w} role="alert">Внимание: {w}</p>)}
              <p>После восстановления серверы переподключатся сами в течение двух минут (если ключи в копии есть). UFW хоста в копию не входит: его вернёт обычный план.</p>
              <p><b>{plan.dangerous}</b></p>
              <label><input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> Я понимаю, что текущая установка будет заменена</label>
              <p><button disabled={!confirm || busy} onClick={() => void apply()}>Заменить установку и восстановить</button></p>
            </section>
          )}
        </>
      )}
      {started && (
        <section>
          <h2>Ход восстановления</h2>
          <p>Процедура выполняется на хосте отдельным заданием и переживает перезапуск Orbit. Страница обновляется сама. Обычно 1-2 минуты.</p>
          <ul>
            {Object.entries(STEP_TITLES).map(([id, title]) => {
              const s = result?.steps.find((x) => x.step === id);
              return <li key={id}>{title}: {s ? (s.ok ? 'готово' : `ошибка: ${s.error ?? ''}`) : (result?.state === 'failed' || result?.state === 'unknown') ? 'не выполнялся' : '…'}</li>;
            })}
          </ul>
          {result?.state === 'unknown' && <p role="alert">Исход восстановления неизвестен: {result.error}</p>}
          {result?.warnings?.map((w) => <p key={w} role="alert">Внимание: {w}</p>)}
          {result?.state === 'failed' && (
            <>
              <p role="alert">Восстановление остановилось: {result.error}</p>
              {result.recovery === 'installer_restored' && (
                <>
                  <p>Контроллер возвращён в состояние после установки, данные копии не применены. Распакованные данные удалены. Исправьте причину и повторите: загрузите файл и введите ключ заново.</p>
                  <p><button onClick={() => { setStarted(false); setPlan(null); setResult(null); setUploaded(null); setConfirm(false); setFile(null); }}>Начать заново</button></p>
                </>
              )}
              {result.recovery === 'installer_broken' && <p>Вернуть состояние установщика не удалось: из мастера повторить нельзя. Выполните шаги из раздела «Если восстановление прервалось» в installer/README.md (down -v и повторный install.sh).</p>}
              {!result.recovery && <p>Данные Komodo уже заменены на данные копии, возврата к состоянию установщика нет и из мастера повторить нельзя. Распакованные данные удалены. Состояние хоста и порядок ручного завершения: installer/README.md, раздел «Если восстановление прервалось».</p>}
            </>
          )}
          {lost >= 5 && <p role="alert">Сессия мастера потеряна (Orbit перезапущен). Если ход не обновляется, откройте адрес мастера с кодом установщика снова.</p>}
        </section>
      )}
    </main>
  );
}
