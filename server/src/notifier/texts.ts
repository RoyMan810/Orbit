// Тексты сообщений Notifier: русский, HTML Bot API; каждое подставляемое значение экранируется.
// Вид один для всех: «[СОСТОЯНИЕ] значок что случилось», таблица «подпись: значение» (подписи моноширинные, поэтому столбец ровный),
// подробности цитатой, хештеги для поиска по серверу и виду события.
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

/** Названия модулей и ролей из манифестов: 'remnawave' и 'remnawave.panel'; без названия показывается идентификатор. */
export type Names = Record<string, string>;

const RESOURCES: Record<string, string> = { cpu: 'перегружен процессор', mem: 'мало памяти', disk: 'заканчивается место на диске' };

/** Объект инцидента: что написать в заголовке при сбое и после него, строки таблицы, хештеги. */
function describe(object: string, title: string, names: Names): { fail: string; ok: string; name: string; rows: Row[]; tags: string[] } {
  const [kind, id = '', what = ''] = object.split(':');
  const as = (name: string, fail: string, ok: string, rows: Row[], ...tags: string[]) => ({ name, fail: `${name} ${fail}`, ok: `${name} ${ok}`, rows, tags });
  switch (kind) {
    case 'server': return as(`Сервер ${id}`, 'недоступен', 'снова доступен', [], id);
    case 'service': {
      const name = names[what] ?? what;
      return as(name, 'не работает', 'снова работает', [server(id), field('Сервис', name)], id, what.split('.')[0]);
    }
    case 'link': return as(`Каскад ${id}`, 'не работает', 'снова работает', [field('Каскад', id)], id);
    case 'monitoring': return as(`Точка наблюдения ${id}`, 'не отвечает', 'снова отвечает', [server(id)], id);
    case 'resource': return { ...as(`Сервер ${id}`, '', '', [server(id)], id), fail: `Сервер ${id}: ${RESOURCES[what] ?? title}`, ok: `Сервер ${id}: ресурсы снова в норме` };
    default: return as(title, 'не работает', 'снова работает', []);
  }
}

const LEVELS: Record<string, string> = {
  daily: 'ежедневный', weekly: 'еженедельный', monthly: 'ежемесячный', manual: 'ручной', pre_update: 'перед обновлением', pre_restore: 'перед восстановлением',
};

type Line = string | false | undefined;
/** Строка таблицы: подпись и готовый HTML значения. */
type Row = readonly [label: string, value: string] | false | undefined;
const field = (label: string, value: unknown): Row => value !== undefined && value !== null && value !== '' && [label, clip(value)];
const code = (label: string, value: unknown): Row => !!value && [label, `<code>${clip(value)}</code>`];
const server = (id: unknown): Row => !!id && ['Сервер', `<b>${clip(id)}</b>`];
const quote = (value: unknown): Line => !!value && `<blockquote${String(value).length > 300 ? ' expandable' : ''}>${clip(value, ERROR_MAX)}</blockquote>`;
/** Длинный список свёрнут: сообщение остаётся коротким. */
const list = (label: string, items: string[]): Line => {
  if (!items.length) return false;
  const shown = [...items.slice(0, LIST_MAX).map((x) => `• ${clip(x)}`), ...(items.length > LIST_MAX ? [`• и ещё ${items.length - LIST_MAX}`] : [])];
  return `<b>${label}</b>\n<blockquote${shown.length > 4 ? ' expandable' : ''}>${shown.join('\n')}</blockquote>`;
};
const table = (rows: Row[]): string => {
  const filled = rows.filter((r) => !!r);
  const width = Math.max(...filled.map(([label]) => label.length));
  return filled.map(([label, value]) => `<code>${`${label}:`.padEnd(width + 1)}</code> ${value}`).join('\n');
};
/** Хештег: буквы, цифры и подчёркивание (у Telegram дефис и точка обрывают тег). */
const tag = (s: unknown) => `#${String(s).slice(0, 40).replace(/[^\p{L}\p{N}_]/gu, '_')}`;

/** head: простой текст; остальное собрано помощниками выше. */
const card = (state: string, icon: string, head: string, rows: Row[], blocks: Line[], tags: unknown[]): string =>
  [`<b>[${state}] ${icon} ${clip(head)}</b>`, table(rows), ...blocks].filter(Boolean).join('\n\n') + (tags.length ? `\n${[...new Set(tags.filter(Boolean).map(tag))].join(' ')}` : '');

export interface IncidentPayload {
  incident_id: number;
  object?: string;
  title: string;
  /** Почему проверка не прошла (сигналы Orbit); у Gatus и Komodo текста причины нет. */
  message?: string;
  /** Уровень тревоги о нагрузке; у остальных инцидентов нет. */
  level?: 'warning' | 'critical';
  /** Точки наблюдения проверок Gatus. */
  location?: string;
  started_at: string;
  closed_at?: string;
  duration_s?: number;
  /** Причина закрытия не по восстановлению (например «проверка снята»). */
  reason?: string;
  /** Который это инцидент объекта за 7 дней. */
  count_7d?: number;
  cause?: { incident_id: number; object?: string; title: string };
  skipped?: { check_title: string }[];
}

type State = readonly [state: string, icon: string];
const DONE: State = ['ГОТОВО', '✅'];
const FAILED: State = ['ОШИБКА', '🔴'];
const UNKNOWN: State = ['НЕИЗВЕСТНО', '🔴'];
const WARN: State = ['ВНИМАНИЕ', '⚠️'];

/** controllerDomain: домен Orbit из применённой топологии; без него ссылок нет. */
export function formatMessage(kind: string, payload: unknown, controllerDomain?: string, names: Names = {}): string {
  const links = (...items: [path: string, label: string][]): Row =>
    !!controllerDomain && ['Ссылки', items.map(([path, label]) => `<a href="${esc(`https://${controllerDomain}${path}`)}">${label}</a>`).join(' · ')];
  const time = (label: string, iso?: string): Row => !!iso && [label, formatTime(iso)];
  if (kind.startsWith('incident.')) {
    const p = payload as IncidentPayload;
    const o = describe(String(p.object ?? ''), p.title, names);
    const path = `/incidents/${p.incident_id}`;
    const number: Row = ['Сбой', controllerDomain ? `<a href="${esc(`https://${controllerDomain}${path}`)}">#${p.incident_id}</a>` : `#${p.incident_id}`];
    const common: Row[] = [number, ...o.rows, field('Проверка', p.title)];
    const seen = field('Видно с', p.location);
    const nav = links([path, 'сбой'], ['/journal', 'журнал']);
    const skipped = [...new Set((p.skipped ?? []).map((s) => s.check_title))];
    const tags = ['сбой', ...o.tags];
    // у нагрузки процент входит в заголовок; это «внимание», а не отказ, пока не «Срочно»
    const fail = p.level && p.message ? `${o.fail}, ${p.message}` : o.fail;
    switch (kind) {
      case 'incident.critical':
      case 'incident.open':
      case 'incident.reopen':
        return card(p.level === 'critical' ? 'СРОЧНО' : kind === 'incident.open' ? 'ОТКРЫТ' : 'ОТКРЫТ СНОВА', p.level === 'warning' ? '⚠️' : '🔴', fail, [
          ...common, !p.level && field('Причина', p.message), seen, time('Начало', p.started_at),
          p.count_7d !== undefined && field('Частота', p.count_7d > 1 ? `${p.count_7d}-й раз за 7 дней` : 'первый раз за 7 дней'), nav,
        ], [list('Не проверяется из-за этого сбоя', skipped)], tags);
      case 'incident.close':
        // закрытие без восстановления (например, проверка снята) не выдаётся за «снова работает»
        return card('ЗАКРЫТ', p.reason ? '⚪' : '✅', p.reason ? `${o.name}: сбой закрыт` : o.ok, [
          ...common, field('Почему', p.reason), seen, time('Начало', p.started_at), time('Конец', p.closed_at),
          p.duration_s !== undefined && ['Длилось', `<b>${formatDuration(p.duration_s)}</b>`], nav,
        ], [list('Не проверялось из-за этого сбоя', skipped)], tags);
      case 'incident.absorbed':
        return card('ОБЪЕДИНЁН', '🔗', `${o.name}: найдена причина`, [
          ...common, field('Причина', p.cause && `сбой #${p.cause.incident_id}, ${describe(p.cause.object ?? '', p.cause.title, names).fail}`), nav,
        ], [!!p.cause && `Отдельного сообщения о закрытии не будет: сбой закроется вместе с #${p.cause.incident_id}.`], tags);
    }
  }
  const level = (l: string) => field('Тип', LEVELS[l] ?? l);
  const backups = links(['/backups', 'бэкапы']);
  const updates = links(['/updates', 'обновления']);
  switch (kind) {
    case 'config.applied': {
      const c = payload as { steps: { server: string; stack: string; summary: string; file?: string }[] };
      // по стеку одна строка: файлы перечислены вместе, остальные шаги своими словами без повтора имени стека
      const items = [...new Set(c.steps.map((x) => x.stack))].map((stack) => {
        const steps = c.steps.filter((x) => x.stack === stack);
        const files = steps.flatMap((x) => x.file ?? []);
        const rest = steps.filter((x) => !x.file).map((x) => x.summary);
        return `${stack}: ${[files.length ? `файлы ${files.join(', ')}` : '', ...rest].filter(Boolean).join('; ')}`;
      });
      const servers = [...new Set(c.steps.map((x) => x.server).filter(Boolean))];
      return card('ПРИМЕНЕНО', '⚙️', 'Изменения конфигурации', [
        field('Шагов', c.steps.length), field(servers.length > 1 ? 'Серверы' : 'Сервер', servers.join(', ')), links(['/journal', 'журнал']),
      ], [list('Что изменено', items)], ['конфигурация', ...servers.slice(0, LIST_MAX)]);
    }
    case 'backup.failed': {
      const b = payload as { server: string; level: string; error: string; unknown?: boolean };
      return card(...(b.unknown ? UNKNOWN : FAILED), b.unknown ? 'Исход бэкапа неизвестен' : 'Бэкап не выполнен', [server(b.server), level(b.level), backups], [quote(b.error)], ['бэкап', b.server]);
    }
    case 'backup.no_external': {
      const b = payload as { server: string; level: string; file?: string; error?: string };
      return card(...WARN, 'Нет внешней копии бэкапа', [server(b.server), level(b.level), code('Файл', b.file), backups],
        ['Копия есть только на самом сервере: отправить её в Telegram не удалось.', quote(b.error)], ['бэкап', b.server]);
    }
    case 'backup.ok': {
      const b = payload as { server: string; level: string; file?: string; bytes?: number; seconds?: number };
      return card(...DONE, 'Бэкап выполнен', [
        server(b.server), level(b.level), b.bytes !== undefined && field('Размер', `${(b.bytes / 1048576).toFixed(1)} МиБ`),
        b.seconds !== undefined && field('Длилось', formatDuration(b.seconds)), code('Файл', b.file), backups,
      ], [], ['бэкап', b.server]);
    }
    case 'backup.verify': {
      const b = payload as { server: string; file?: string; ok: boolean; unknown?: boolean; error?: string };
      const [state, head] = b.unknown ? [UNKNOWN, 'Исход проверки копии неизвестен'] as const : b.ok ? [DONE, 'Проверка копии пройдена'] as const : [FAILED, 'Проверка копии не пройдена'] as const;
      return card(...state, head, [server(b.server), code('Файл', b.file), backups], [b.ok && !b.unknown && 'Копия пробно восстановлена, все проверки прошли.', quote(b.error)], ['бэкап', b.server]);
    }
    case 'backup.restore': {
      const b = payload as { server: string; file?: string; ok: boolean; unknown?: boolean; error?: string; files?: { name: string; same: boolean }[]; moved?: string[]; regrant?: string[] };
      const [state, head] = b.unknown ? [UNKNOWN, 'Исход восстановления неизвестен'] as const : b.ok ? [DONE, 'Сервис восстановлен из копии'] as const : [FAILED, 'Восстановление не выполнено'] as const;
      return card(...state, head, [server(b.server), code('Файл', b.file), backups], [
        quote(b.error),
        list('Отличаются от копии и не перезаписаны', (b.files ?? []).filter((f) => !f.same).map((f) => f.name)),
        list('Сменился внутренний адрес контейнеров', b.moved?.length ? [b.moved.join(', ')] : []),
        !!b.moved?.length && 'Если nginx или Caddy стоит в контейнере, перезагрузите его конфигурацию, иначе возможен ответ 502.',
        list('Ключи будут перевыпущены', b.regrant?.length ? [b.regrant.join(', ')] : []),
        !!b.regrant?.length && 'Примените план: до этого роль может не иметь доступа к панели.',
      ], ['бэкап', b.server]);
    }
    case 'update.available': {
      const b = payload as { module: string; image: string; current: string; tag: string; verified?: boolean; prerelease?: boolean };
      // сам Orbit: подпись релиза уже проверена, образ и «проверена с Orbit» не показываются
      if (b.module === 'orbit') {
        return card('НОВАЯ ВЕРСИЯ', '⬆️', 'Orbit', [
          code('Сейчас', b.current), ['Доступна', `<b>${clip(b.tag)}</b>${b.prerelease ? ' (предварительная)' : ''}`], updates,
        ], [], ['обновление', b.module]);
      }
      return card('НОВАЯ ВЕРСИЯ', '⬆️', names[b.module] ?? b.module, [
        code('Сейчас', b.current), ['Доступна', `<b>${clip(b.tag)}</b>`], code('Образ', b.image),
        field('Проверка', b.verified ? '✅ проверена с Orbit' : '⚠️ не проверена с Orbit, нужно явное подтверждение'), updates,
      ], [], ['обновление', b.module]);
    }
    case 'update.refused': {
      const b = payload as { module: string; image: string; tag: string; reason: string };
      return card(...WARN, `Автообновление не запущено: ${names[b.module] ?? b.module}`, [code('Версия', b.tag), code('Образ', b.image), updates], [quote(b.reason)], ['обновление', b.module]);
    }
    case 'update.result': {
      const b = payload as { module: string; image: string; from: string; to: string; result: string; error?: string; warnings?: string[]; backup_id?: number | null };
      const HEAD: Record<string, readonly [string, string, string]> = {
        succeeded: [...DONE, 'обновление установлено'], partial: [...WARN, 'обновлено частично'], rolled_back: ['ОТМЕНЕНО', '🟠', 'возвращена прежняя версия'],
        needs_restore: [...FAILED, 'нужно восстановление из копии'], failed: [...FAILED, 'обновление не выполнено'], unknown: [...UNKNOWN, 'исход обновления неизвестен'],
      };
      const [state, icon, head] = HEAD[b.result] ?? [...FAILED, b.result];
      return card(state, icon, `${names[b.module] ?? b.module}: ${head}`, [
        field('Версия', `${b.from} → ${b.to}`), code('Образ', b.image), b.result === 'needs_restore' && !!b.backup_id && field('Копия', `#${b.backup_id}`), updates,
      ], [quote(b.error), list('Предупреждения', b.warnings ?? [])], ['обновление', b.module]);
    }
    case 'controller.update': {
      const b = payload as { result: string; error?: string | null; komodo?: string | null; orbit?: string | null; steps?: { step: string; ok: boolean; rolled_back?: boolean; note?: string }[] };
      const HEAD: Record<string, readonly [string, string, string]> = { ok: [...DONE, 'Контроллер обновлён'], failed: [...FAILED, 'Обновление контроллера не удалось'], unknown: [...UNKNOWN, 'Исход обновления контроллера неизвестен'] };
      const [state, icon, head] = HEAD[b.result] ?? [...FAILED, b.result];
      const STEPS: Record<string, string> = { komodo: 'Komodo', orbit: 'Orbit', version: 'проверка версии Komodo' };
      const steps = (b.steps ?? []).map((s) => `${STEPS[s.step] ?? s.step}: ${s.note ?? (s.ok ? 'готово' : s.rolled_back ? 'сбой, откат выполнен' : 'сбой')}`);
      return card(state, icon, head, [field('Komodo', b.komodo), field('Orbit', b.orbit), updates], [list('Шаги', steps), quote(b.error)], ['обновление', 'контроллер']);
    }
    case 'export.failed': {
      const b = payload as { error: string; unknown?: boolean; since?: string };
      return card(...(b.unknown ? UNKNOWN : FAILED), b.unknown ? 'Исход отправки экспорта в Git неизвестен' : 'Экспорт в Git не отправляется', [
        time('Сбой с', b.since), links(['/settings', 'настройки']),
      ], [quote(b.error)], ['экспорт']);
    }
    case 'export.ok':
      return card(...DONE, 'Экспорт в Git снова отправляется', [field('Ревизия', (payload as { revision?: number }).revision), links(['/journal', 'журнал'])], [], ['экспорт']);
    case 'test':
      return card('ПРОВЕРКА', '🧪', 'Тестовое сообщение Orbit', [field('Тема', (payload as { topic?: string }).topic)], ['Если вы его видите, уведомления работают.'], []);
    default:
      return card('СОБЫТИЕ', 'ℹ️', `Orbit: ${kind}`, [], [], []);
  }
}
