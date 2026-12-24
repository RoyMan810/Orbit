// Тексты сообщений Notifier (ТЗ 12.2): русский, HTML Bot API; каждое подставляемое значение экранируется.
// Вид один для всех: итог жирным, поля «подпись: значение», текст ошибки цитатой, ссылка на экран Orbit.
// Поля обрезаются так, что сообщение всегда короче лимита Telegram (4096 знаков после разбора HTML); полный текст есть в Orbit.
const ERROR_MAX = 1000;
const VALUE_MAX = 200;
const LIST_MAX = 8;

export const esc = (s: unknown) => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
/** Обрезка до экранирования: сущность не рвётся; половина суррогатной пары в конце убирается. */
const clip = (s: unknown, max = VALUE_MAX) => {
  const x = String(s ?? '').trim();
  return esc(x.length <= max ? x : `${x.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`);
};

const p2 = (n: number) => String(n).padStart(2, '0');
/** Дата и время в поясе читателя (tg-time); клиент без поддержки покажет UTC. */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return clip(iso);
  const utc = `${p2(d.getUTCDate())}.${p2(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`;
  return `<tg-time unix="${Math.floor(d.getTime() / 1000)}" format="dt">${utc}</tg-time>`;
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

/** Объект инцидента словами: "service:ru1:remnawave.node" → «remnawave.node на сервере ru1». */
function objectName(object: string): string {
  const [kind, id, what] = object.split(':');
  switch (kind) {
    case 'server': return `сервер ${id}`;
    case 'service': return `${what} на сервере ${id}`;
    case 'link': return `каскад ${id}`;
    case 'monitoring': return `точка наблюдения ${id}`;
    case 'resource': return `ресурсы сервера ${id}`;
    default: return object;
  }
}

const LEVELS: Record<string, string> = {
  daily: 'ежедневный', weekly: 'еженедельный', monthly: 'ежемесячный', manual: 'ручной', pre_update: 'перед обновлением', pre_restore: 'перед восстановлением',
};

type Line = string | false | undefined;
const field = (label: string, value: unknown): Line => value !== undefined && value !== null && value !== '' && `<b>${label}:</b> ${clip(value)}`;
const code = (label: string, value: unknown): Line => !!value && `<b>${label}:</b> <code>${clip(value)}</code>`;
/** Готовый HTML (время), без экранирования. */
const html = (label: string, value: string): Line => `<b>${label}:</b> ${value}`;
const quote = (value: unknown): Line => !!value && `<blockquote${String(value).length > 300 ? ' expandable' : ''}>${clip(value, ERROR_MAX)}</blockquote>`;
const list = (label: string, items: string[]): Line =>
  items.length > 0 && [`<b>${label}:</b>`, ...items.slice(0, LIST_MAX).map((x) => `• ${clip(x)}`), ...(items.length > LIST_MAX ? [`• и ещё ${items.length - LIST_MAX}`] : [])].join('\n');

/** head: простой текст; остальное собрано помощниками выше. Блоки отделяются пустой строкой. */
const message = (icon: string, head: string, ...blocks: Line[][]): string =>
  [`${icon} <b>${clip(head)}</b>`, ...blocks.map((b) => b.filter(Boolean).join('\n')).filter(Boolean)].join('\n\n');

export interface IncidentPayload {
  incident_id: number;
  object?: string;
  title: string;
  /** Почему проверка не прошла (сигналы Orbit); у Gatus и Komodo текста причины нет. */
  message?: string;
  /** Точки наблюдения проверок Gatus. */
  location?: string;
  started_at: string;
  closed_at?: string;
  duration_s?: number;
  /** Причина закрытия не по восстановлению (например «проверка снята»). */
  reason?: string;
  cause?: { incident_id: number; object?: string; title: string };
  skipped?: { check_title: string }[];
}

/** controllerDomain: домен Orbit из применённой топологии; без него ссылки нет. */
export function formatMessage(kind: string, payload: unknown, controllerDomain?: string): string {
  const link = (path: string, label: string): Line[] => [!!controllerDomain && `<a href="${esc(`https://${controllerDomain}${path}`)}">${label}</a>`];
  if (kind.startsWith('incident.')) {
    const p = payload as IncidentPayload;
    const name = objectName(String(p.object ?? p.title));
    const open = link(`/incidents/${p.incident_id}`, 'Открыть инцидент в Orbit');
    const what = field('Что сломалось', p.title);
    const start = html('Начало', formatTime(p.started_at));
    const seen = field('Точки наблюдения', p.location);
    const skipped = [...new Set((p.skipped ?? []).map((s) => s.check_title))];
    switch (kind) {
      case 'incident.open':
        return message('🔴', `Инцидент #${p.incident_id}: ${name}`, [what, field('Причина', p.message), seen, start], [list('Не проверяется из-за этого инцидента', skipped)], open);
      case 'incident.reopen':
        return message('🔴', `Инцидент #${p.incident_id} снова открыт: ${name}`, [what, field('Причина', p.message), seen, start], open);
      case 'incident.close':
        return message(p.reason ? '⚪' : '🟢', `Инцидент #${p.incident_id} закрыт: ${name}`, [
          what, p.duration_s !== undefined && field('Длительность', formatDuration(p.duration_s)), start, !!p.closed_at && html('Конец', formatTime(p.closed_at)),
          field('Почему закрыт', p.reason), seen,
        ], [list('Не проверялось из-за этого инцидента', skipped)], open);
      case 'incident.absorbed':
        return message('🔗', `Инцидент #${p.incident_id}: найдена причина`, [
          field('Объект', name), what, field('Причина', p.cause && `инцидент #${p.cause.incident_id}, ${objectName(p.cause.object ?? '')}: ${p.cause.title}`),
        ], [!!p.cause && `Отдельного сообщения о закрытии не будет: инцидент закроется вместе с #${p.cause.incident_id}.`], open);
    }
  }
  switch (kind) {
    case 'config.applied': {
      const c = payload as { steps?: string[]; summary?: string };
      const steps = c.steps ?? [c.summary ?? ''];
      return message('⚙️', 'Изменения конфигурации применены', [list(`Шаги (${steps.length})`, steps)], link('/journal', 'Открыть журнал'));
    }
    case 'backup.failed': {
      const b = payload as { server: string; level: string; error: string; unknown?: boolean };
      return message('🔴', b.unknown ? 'Исход бэкапа неизвестен' : 'Бэкап не выполнен', [code('Сервер', b.server), field('Тип', LEVELS[b.level] ?? b.level)], [quote(b.error)], link('/backups', 'Открыть бэкапы'));
    }
    case 'backup.no_external': {
      const b = payload as { server: string; level: string; file?: string; error?: string };
      return message('⚠️', 'Нет внешней копии бэкапа', [code('Сервер', b.server), field('Тип', LEVELS[b.level] ?? b.level), code('Файл', b.file)],
        ['Копия есть только на самом сервере: отправить её в Telegram не удалось.', quote(b.error)], link('/backups', 'Открыть бэкапы'));
    }
    case 'backup.ok': {
      const b = payload as { server: string; level: string; file?: string; bytes?: number; seconds?: number };
      return message('🟢', 'Бэкап выполнен', [
        code('Сервер', b.server), field('Тип', LEVELS[b.level] ?? b.level), b.bytes !== undefined && field('Размер', `${(b.bytes / 1048576).toFixed(1)} МиБ`),
        b.seconds !== undefined && field('Длительность', formatDuration(b.seconds)), code('Файл', b.file),
      ], link('/backups', 'Открыть бэкапы'));
    }
    case 'backup.verify': {
      const b = payload as { server: string; file?: string; ok: boolean; unknown?: boolean; error?: string };
      const [icon, head] = b.unknown ? ['🔴', 'Исход проверки копии неизвестен'] : b.ok ? ['🟢', 'Проверка копии пройдена'] : ['🔴', 'Проверка копии не пройдена'];
      return message(icon, head, [code('Сервер', b.server), code('Файл', b.file)], [b.ok && !b.unknown && 'Копия пробно восстановлена, все проверки прошли.', quote(b.error)], link('/backups', 'Открыть бэкапы'));
    }
    case 'backup.restore': {
      const b = payload as { server: string; file?: string; ok: boolean; unknown?: boolean; error?: string; files?: { name: string; same: boolean }[]; moved?: string[]; regrant?: string[] };
      const [icon, head] = b.unknown ? ['🔴', 'Исход восстановления неизвестен'] : b.ok ? ['🟢', 'Сервис восстановлен из копии'] : ['🔴', 'Восстановление не выполнено'];
      return message(icon, head, [code('Сервер', b.server), code('Файл', b.file)], [quote(b.error)],
        [list('Отличаются от копии и не перезаписаны', (b.files ?? []).filter((f) => !f.same).map((f) => f.name))],
        b.moved?.length ? [field('Сменился внутренний адрес контейнеров', b.moved.join(', ')), 'Если nginx или Caddy стоит в контейнере, перезагрузите его конфигурацию, иначе возможен ответ 502.'] : [],
        b.regrant?.length ? [field('Ключи будут перевыпущены', b.regrant.join(', ')), 'Примените план: до этого роль может не иметь доступа к панели.'] : [],
        link('/backups', 'Открыть бэкапы'));
    }
    case 'update.available': {
      const b = payload as { module: string; image: string; current: string; tag: string; verified?: boolean };
      return message('⬆️', `Доступно обновление: ${b.module}`, [field('Версия', `${b.current} → ${b.tag}`), code('Образ', b.image)],
        [b.verified ? '✅ Версия проверена с Orbit.' : '⚠️ Версия не проверена с Orbit: для установки нужно явное подтверждение.'], link('/updates', 'Открыть обновления'));
    }
    case 'update.refused': {
      const b = payload as { module: string; image: string; tag: string; reason: string };
      return message('⚠️', `Автообновление не запущено: ${b.module}`, [field('Новая версия', b.tag), code('Образ', b.image)], [quote(b.reason)], link('/updates', 'Открыть обновления'));
    }
    case 'update.result': {
      const b = payload as { module: string; image: string; from: string; to: string; result: string; error?: string; warnings?: string[]; backup_id?: number | null };
      const HEAD: Record<string, [string, string]> = {
        succeeded: ['🟢', 'Модуль обновлён'], partial: ['⚠️', 'Модуль обновлён частично'], rolled_back: ['🟠', 'Обновление отменено, возвращена прежняя версия'],
        needs_restore: ['🔴', 'Обновление не прошло, нужно восстановление'], failed: ['🔴', 'Обновление не выполнено'], unknown: ['🔴', 'Исход обновления неизвестен'],
      };
      const [icon, head] = HEAD[b.result] ?? ['🔴', b.result];
      return message(icon, `${head}: ${b.module}`, [field('Версия', `${b.from} → ${b.to}`), code('Образ', b.image), b.result === 'needs_restore' && !!b.backup_id && field('Копия для восстановления', `#${b.backup_id}`)],
        [quote(b.error)], [list('Предупреждения', b.warnings ?? [])], link('/updates', 'Открыть обновления'));
    }
    case 'controller.update': {
      const b = payload as { result: string; error?: string | null; komodo?: string | null; orbit?: string | null; steps?: { step: string; ok: boolean; rolled_back?: boolean; note?: string }[] };
      const HEAD: Record<string, [string, string]> = { ok: ['🟢', 'Контроллер обновлён'], failed: ['🔴', 'Обновление контроллера не удалось'], unknown: ['🔴', 'Исход обновления контроллера неизвестен'] };
      const [icon, head] = HEAD[b.result] ?? ['🔴', b.result];
      const STEPS: Record<string, string> = { komodo: 'Komodo', orbit: 'Orbit', version: 'проверка версии Komodo' };
      const steps = (b.steps ?? []).map((s) => `${STEPS[s.step] ?? s.step}: ${s.note ?? (s.ok ? 'готово' : s.rolled_back ? 'сбой, откат выполнен' : 'сбой')}`);
      return message(icon, head, [field('Komodo', b.komodo), field('Orbit', b.orbit)], [list('Шаги', steps)], [quote(b.error)], link('/updates', 'Открыть обновления'));
    }
    case 'test':
      return message('🧪', 'Тестовое сообщение Orbit', ['Если вы его видите, уведомления работают.', field('Тема', (payload as { topic?: string }).topic)]);
    default:
      return message('ℹ️', `Orbit: ${kind}`);
  }
}
