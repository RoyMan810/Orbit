/** Текст ошибки любого типа. */
export const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Кавычки для shell: значение остаётся одним словом, что бы в нём ни было. Единственная копия: команды выполняются на серверах от root. */
export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
