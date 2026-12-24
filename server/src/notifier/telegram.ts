// Клиент Telegram Bot API (ТЗ 12.2). Токен в URL: он вырезается из любого текста ошибки и никогда не логируется.
export interface TelegramFetch {
  (url: string, init: RequestInit): Promise<Response>;
}

export class TelegramError extends Error {
  /** network: ответа нет (сеть, тайм-аут); api: Telegram ответил ошибкой. */
  readonly kind: 'network' | 'api';
  readonly httpStatus: number;
  readonly retryAfter?: number;
  readonly migrateTo?: number;
  constructor(kind: 'network' | 'api', message: string, httpStatus = 0, retryAfter?: number, migrateTo?: number) {
    super(message);
    this.name = 'TelegramError';
    this.kind = kind;
    this.httpStatus = httpStatus;
    this.retryAfter = retryAfter;
    this.migrateTo = migrateTo;
  }
}

/** Убирает токен и фрагменты `bot<токен>` из текста. */
export function scrubToken(text: string, token: string): string {
  const t = token ? text.replaceAll(token, '***') : text;
  return t.replace(/bot\d{3,20}:[A-Za-z0-9_-]+/g, 'bot***');
}

interface ApiResponse {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export interface SendOptions {
  chatId: string;
  topicId?: number | null;
  text: string;
  /** Сообщение того же чата и темы, на которое это отвечает; если его удалили, придёт обычное сообщение. */
  replyTo?: number;
}

export function createTelegram(token: string, fetchFn: TelegramFetch = (u, i) => fetch(u, i)) {
  async function call(method: string, body: object): Promise<unknown> {
    let res: Response;
    try {
      res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // текст сетевой ошибки может содержать URL с токеном: не пересказываем
      throw new TelegramError('network', 'Не удалось связаться с Telegram');
    }
    const d = (await res.json().catch(() => ({}))) as ApiResponse;
    if (res.ok && d.ok !== false) return d.result;
    const status = d.error_code ?? res.status;
    throw new TelegramError('api', scrubToken(d.description ?? `HTTP ${status}`, token), status, d.parameters?.retry_after, d.parameters?.migrate_to_chat_id);
  }
  return {
    getMe: () => call('getMe', {}) as Promise<{ username?: string }>,
    /** Возвращает message_id отправленного сообщения. */
    sendMessage: async (o: SendOptions) =>
      ((await call('sendMessage', {
        chat_id: o.chatId,
        text: o.text,
        parse_mode: 'HTML',
        ...(o.topicId ? { message_thread_id: o.topicId } : {}),
        ...(o.replyTo ? { reply_parameters: { message_id: o.replyTo, allow_sending_without_reply: true } } : {}),
        link_preview_options: { is_disabled: true },
      })) as { message_id?: number } | undefined)?.message_id,
  };
}
