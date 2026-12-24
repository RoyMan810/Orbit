// Тексты сообщений Notifier (ТЗ 12.2): русский, HTML; каждое подставляемое значение экранируется.
export const MAX_LEN = 4096;

export const esc = (s: unknown) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const p2 = (n: number) => String(n).padStart(2, '0');
/** UTC, дд.мм.гггг чч:мм. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${p2(d.getUTCDate())}.${p2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}

/** «1 ч 5 мин», «3 мин», «45 с». */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s} с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} ч ${m % 60} мин` : `${h} ч`;
}

export interface IncidentPayload {
  incident_id: number;
  object?: string;
  title: string;
  check_title?: string;
  location?: string;
  started_at: string;
  closed_at?: string;
  duration_s?: number;
  /** Причина закрытия не по восстановлению (например «проверка снята»). */
  reason?: string;
  cause?: { incident_id: number; object?: string; title: string };
  skipped?: { check_title: string; location?: string }[];
}

/** controllerDomain: домен Orbit из применённой топологии; без него ссылки нет. */
export function formatMessage(kind: string, payload: unknown, controllerDomain?: string): string {
  const p = payload as IncidentPayload & { summary?: string; revision_id?: number };
  const link = controllerDomain ? `\n<a href="${esc(`https://${controllerDomain}/incidents/${p.incident_id}`).replaceAll('"', '&quot;')}">Открыть в Orbit</a>` : '';
  const body = () =>
    [
      p.location ? `Где: ${esc(p.location)}` : '',
      p.check_title ? `Проверка: ${esc(p.check_title)}` : '',
    ].filter(Boolean);
  const skipped = p.skipped?.length ? [`Не проверялись из-за этой причины: ${p.skipped.map((s) => esc(s.location ? `${s.check_title} (${s.location})` : s.check_title)).join(', ')}`] : [];
  switch (kind) {
    case 'incident.open':
      return [`🔴 <b>Инцидент: ${esc(p.title)}</b>`, ...body(), `Начало: ${formatTime(p.started_at)} UTC`, ...skipped].join('\n') + link;
    case 'incident.close':
      return [
        `🟢 <b>Закрыт: ${esc(p.title)}</b>`, ...body(), `Начало: ${formatTime(p.started_at)} UTC`,
        ...(p.duration_s !== undefined ? [`Длительность: ${formatDuration(p.duration_s)}`] : []),
        ...(p.reason ? [`Причина закрытия: ${esc(p.reason)}`] : []),
      ].join('\n') + link;
    case 'incident.reopen':
      return [`🔴 <b>Снова открыт: ${esc(p.title)}</b>`, ...body(), `Начало первой неудачи: ${formatTime(p.started_at)} UTC`].join('\n') + link;
    case 'incident.absorbed':
      return `ℹ️ Причина найдена: ${esc(p.title)} входит в инцидент ${esc(p.cause?.title)}` + link;
    case 'config.applied':
      return `⚙️ Применены изменения конфигурации: ${esc(p.summary)}${p.revision_id ? ` (ревизия ${esc(p.revision_id)})` : ''}`;
    case 'backup.failed': {
      const b = payload as { server: string; level: string; error: string; unknown?: boolean };
      return [`🔴 <b>${b.unknown ? 'Исход бэкапа неизвестен' : 'Бэкап не выполнен'}</b>`, `Сервер: ${esc(b.server)}, уровень: ${esc(b.level)}`, esc(b.error)].join('\n');
    }
    case 'backup.no_external': {
      const b = payload as { server: string; level: string; file?: string; error?: string };
      return [`⚠️ <b>Нет внешней копии</b>`, `Сервер: ${esc(b.server)}, уровень: ${esc(b.level)}`, 'Копия сохранена только на сервере: отправка в Telegram не удалась.', ...(b.error ? [esc(b.error)] : [])].join('\n');
    }
    case 'backup.ok': {
      const b = payload as { server: string; level: string; file?: string; bytes?: number; seconds?: number };
      return [`🟢 Бэкап выполнен: ${esc(b.server)}, уровень ${esc(b.level)}`, ...(b.file ? [esc(b.file)] : []), ...(b.bytes !== undefined ? [`Размер: ${(b.bytes / 1048576).toFixed(1)} МиБ`] : []), ...(b.seconds !== undefined ? [`Длительность: ${formatDuration(b.seconds)}`] : [])].join('\n');
    }
    case 'backup.verify': {
      const b = payload as { server: string; file?: string; ok: boolean; unknown?: boolean; error?: string };
      const head = b.unknown ? '🔴 <b>Исход проверки копии неизвестен</b>' : b.ok ? '🟢 Проверка копии пройдена' : '🔴 <b>Проверка копии не пройдена</b>';
      return [head, `Сервер: ${esc(b.server)}`, ...(b.file ? [esc(b.file)] : []), ...(b.error ? [esc(b.error)] : [])].join('\n');
    }
    case 'backup.restore': {
      const b = payload as { server: string; file?: string; ok: boolean; unknown?: boolean; error?: string; files?: { name: string; same: boolean }[]; moved?: string[]; regrant?: string[] };
      const head = b.unknown ? '🔴 <b>Исход восстановления неизвестен</b>' : b.ok ? '🟢 Сервис восстановлен из копии' : '🔴 <b>Восстановление не выполнено</b>';
      const diff = (b.files ?? []).filter((f) => !f.same).map((f) => `Файл ${f.name} в копии отличается от текущего (не перезаписан)`);
      return [head, `Сервер: ${esc(b.server)}`, ...(b.file ? [esc(b.file)] : []), ...(b.error ? [esc(b.error)] : []), ...diff.map((x) => esc(x)), ...(b.moved?.length ? [esc(`Сменился внутренний адрес контейнеров: ${b.moved.join(', ')}. Если nginx или Caddy стоит в контейнере, перезагрузите его конфигурацию, иначе возможен ответ 502.`)] : []), ...(b.regrant?.length ? [esc(`Ключи будут перевыпущены: ${b.regrant.join(', ')}. Примените план: до этого роль может не иметь доступа к панели.`)] : [])].join('\n');
    }
    case 'update.available': {
      const b = payload as { module: string; image: string; current: string; tag: string; verified?: boolean };
      return [`⬆️ <b>Доступно обновление</b>: ${esc(b.module)}`, `${esc(b.image)}: ${esc(b.current)} → ${esc(b.tag)}`, b.verified ? 'Версия проверена.' : 'Версия не проверена: для установки нужно явное подтверждение.'].join('\n');
    }
    case 'update.refused': {
      const b = payload as { module: string; image: string; tag: string; reason: string };
      const link = controllerDomain ? `\n<a href="${esc(`https://${controllerDomain}/updates`).replaceAll('"', '&quot;')}">Открыть в Orbit</a>` : '';
      return [`⚠️ <b>Автообновление не запущено</b>: ${esc(b.module)}`, `${esc(b.image)} → ${esc(b.tag)}`, esc(b.reason)].join('\n') + link;
    }
    case 'update.result': {
      const b = payload as { module: string; image: string; from: string; to: string; result: string; error?: string; warnings?: string[]; procedure_id?: number; backup_id?: number | null };
      const head: Record<string, string> = {
        succeeded: '🟢 Обновлено', partial: '⚠️ Обновлено частично', rolled_back: '🟠 Обновление откатено на прежний digest',
        needs_restore: '🔴 Обновление не прошло: нужно восстановление', failed: '🔴 Обновление не выполнено', unknown: '🔴 Исход обновления неизвестен',
      };
      const link = controllerDomain && b.procedure_id ? `\n<a href="${esc(`https://${controllerDomain}/updates`).replaceAll('"', '&quot;')}">Открыть в Orbit</a>` : '';
      return [`<b>${head[b.result] ?? esc(b.result)}</b>: ${esc(b.module)}`, `${esc(b.image)}: ${esc(b.from)} → ${esc(b.to)}`, ...(b.error ? [esc(b.error)] : []), ...(b.result === 'needs_restore' && b.backup_id ? [`Копия pre_update: #${esc(b.backup_id)}`] : []), ...(b.warnings ?? []).map((w) => esc(w))].join('\n') + link;
    }
    case 'controller.update': {
      const b = payload as { result: string; error?: string | null; komodo?: string | null; orbit?: string | null; steps?: { step: string; ok: boolean; rolled_back?: boolean }[]; procedure_id?: number };
      const head: Record<string, string> = { ok: '🟢 Контроллер обновлён', failed: '🔴 Обновление контроллера не удалось', unknown: '🔴 Исход обновления контроллера неизвестен' };
      const what = [b.komodo ? `Komodo ${b.komodo}` : '', b.orbit ? `Orbit ${b.orbit}` : ''].filter(Boolean).join(', ');
      const steps = (b.steps ?? []).map((s) => `${s.step}: ${s.ok ? 'ок' : s.rolled_back ? 'сбой, откат выполнен' : 'сбой'}`);
      const link = controllerDomain ? `\n<a href="${esc(`https://${controllerDomain}/updates`).replaceAll('"', '&quot;')}">Открыть в Orbit</a>` : '';
      return [`<b>${head[b.result] ?? esc(b.result)}</b>`, ...(what ? [esc(what)] : []), ...steps.map((s) => esc(s)), ...(b.error ? [esc(b.error)] : [])].join('\n') + link;
    }
    case 'test':
      return '🧪 Orbit: тестовое сообщение. Если вы его видите, уведомления работают.';
    default:
      return `Orbit: ${esc(kind)}`;
  }
}

/** Режет по строкам на части не длиннее MAX_LEN; слишком длинную строку режет, не разрывая сущность &...;. */
export function splitMessage(text: string, max = MAX_LEN): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let cur = '';
  const push = () => { if (cur) parts.push(cur); cur = ''; };
  for (let line of text.split('\n')) {
    while (line.length > max) {
      let cut = max;
      const amp = line.lastIndexOf('&', cut - 1);
      if (amp >= 0 && line.indexOf(';', amp) < 0 || amp >= 0 && line.indexOf(';', amp) >= cut) cut = amp;
      if (cut === 0) cut = max;
      push();
      parts.push(line.slice(0, cut));
      line = line.slice(cut);
    }
    if (cur && cur.length + 1 + line.length > max) push();
    cur = cur ? `${cur}\n${line}` : line;
  }
  push();
  return parts;
}
