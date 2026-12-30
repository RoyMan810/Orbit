/** Текст ошибки любого типа. */
export const msg = (e: unknown) => (e instanceof Error ? (e.name === 'TimeoutError' ? 'нет ответа вовремя' : e.message) : String(e));

/** Версия без ведущей v: v2.4.0 и 2.4.0 это одно и то же. */
export const stripV = (t: string) => t.replace(/^v/, '');

/** Кавычки для shell: значение остаётся одним словом, что бы в нём ни было. Единственная копия: команды выполняются на серверах от root. */
export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Скачать образ, если его ещё нет: 5 попыток. Пустая строка раз в минуту: молчащий ответ терминала fetch обрывает через 300 с. */
export const pullLines = (image: string) => [
  '( while sleep 60 </dev/null >/dev/null 2>&1; do echo; done ) & H=$!',
  `RC=0; if ! docker image inspect ${shellQuote(image)} >/dev/null 2>&1; then RC=1; for n in 1 2 3 4 5; do docker pull -q ${shellQuote(image)} && { RC=0; break; }; sleep $((n * 5)); done; fi`,
  'kill $H; [ $RC = 0 ] || exit 1',
];

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
/** Строка терминала без цветов и управляющих последовательностей. */
export const plain = (line: string) => line.replace(ANSI, '').trim();
