// Минимальный cron из 5 полей (минуты, часы, день месяца, месяц, день недели): `*`, `*/n`, `a`, `a-b`, `a-b/n`, списки через запятую.
// Если ограничены и день месяца, и день недели, срабатывает любое из двух (как в обычном cron). Время локальное (контроллера).
export const DEFAULT_SCHEDULE = '0 3 * * *';

type Field = { set: Set<number>; star: boolean };
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(text: string, [min, max]: [number, number]): Field {
  const set = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`неверное поле cron "${text}"`);
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === '*' ? min : Number(m[2]);
    const to = m[1] === '*' ? max : m[3] ? Number(m[3]) : m[4] ? max : from;
    if (step < 1 || from < min || to > max || from > to) throw new Error(`значение вне диапазона в поле cron "${text}"`);
    for (let i = from; i <= to; i += step) set.add(i);
  }
  return { set, star: text === '*' || text.startsWith('*/') };
}

export function parseCron(expr: string): (d: Date) => boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron должен состоять из 5 полей');
  const [mi, h, dom, mon, dow] = parts.map((p, i) => field(p, RANGES[i]));
  return (d) => {
    const domOk = dom.set.has(d.getDate());
    const dowOk = dow.set.has(d.getDay()) || (d.getDay() === 0 && dow.set.has(7));
    const dayOk = dom.star || dow.star ? domOk && dowOk : domOk || dowOk;
    return mi.set.has(d.getMinutes()) && h.set.has(d.getHours()) && mon.set.has(d.getMonth() + 1) && dayOk;
  };
}

/** Ближайший запуск строго после `from` (до года вперёд); null: не найден. */
export function nextRun(expr: string, from: Date): Date | null {
  const match = parseCron(expr);
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  for (let i = 0; i < 366 * 1440; i++) {
    d.setMinutes(d.getMinutes() + 1);
    if (match(d)) return d;
  }
  return null;
}
