// Прототип клиента Komodo 2.3.4 (М0). Форматы сверены со stand-results.md, фаза C.

export interface KomodoOptions {
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
}

export type KomodoGroup = 'read' | 'write' | 'execute';

const EXIT_MARKER = '__KOMODO_EXIT_CODE:';

/** Разбор потока терминала: строки вывода и код выхода из последней строки-маркера. */
export function parseTerminalStream(text: string): { lines: string[]; exitCode: number | null } {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  let exitCode: number | null = null;
  const last = lines.at(-1);
  if (last?.startsWith(EXIT_MARKER)) {
    const raw = last.slice(EXIT_MARKER.length).trim();
    // пустой или нечисловой маркер = исход неизвестен (Number("") дал бы 0, то есть ложный успех)
    exitCode = /^-?\d+$/.test(raw) ? Number(raw) : null;
    lines.pop();
  }
  // null = маркера нет: исход неизвестен, не выдаём за успех
  return { lines, exitCode };
}

export class KomodoClient {
  private readonly opts: KomodoOptions;
  constructor(opts: KomodoOptions) {
    this.opts = opts;
  }

  private async post(path: string, body: unknown): Promise<Response> {
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': this.opts.apiKey,
        'X-Api-Secret': this.opts.apiSecret,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      // Komodo на неверный токен отвечает 500, не 401
      throw new Error(`Komodo ${path}: HTTP ${res.status}: ${await res.text()}`);
    }
    return res;
  }

  async call<T = unknown>(group: KomodoGroup, type: string, params: object = {}): Promise<T> {
    const res = await this.post(`/${group}`, { type, params });
    return (await res.json()) as T;
  }

  listServers() {
    return this.call<Array<{ id: string; name: string }>>('read', 'ListServers', {});
  }

  /** Только создание, без деплоя. */
  createStack(name: string, config: object = {}) {
    return this.call('write', 'CreateStack', { name, config });
  }

  /** Команда на сервере. Нужны Server Read + специальное право Terminal. */
  async executeTerminal(server: string, command: string, terminal = 'orbit-m0') {
    const res = await this.post('/terminal/execute', {
      target: { type: 'Server', params: { server } },
      terminal,
      command,
      init: { command: 'bash', recreate: 'Always' },
    });
    // не подтверждено: потоковое чтение по мере прихода; здесь читаем тело целиком
    return parseTerminalStream(await res.text());
  }
}
