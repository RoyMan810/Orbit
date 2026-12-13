# Прогон прототипа API (M0)

Дата: 13.12.2026. Код: `prototypes/m0/` (клиенты Komodo и Remnawave, тесты Vitest с подменой fetch, 10 тестов).

## Как запускалось

- Хост заказчика (Windows, Node 26), `node --experimental-strip-types prototypes/m0/run.ts`.
- Komodo 2.3.4 на ctl: `http://192.168.56.10:9120`, ключ API пользователя admin, выпущенный через `POST /auth/manage/CreateApiKey` (путь auth-клиента `mogh_auth_client`, а не `/user`: `/user/CreateApiKey` отвечает 405).
- Remnawave 3.4.11 на main: SSH-туннель к `127.0.0.1:3000`, токен API `orbit-m0`, заголовки `X-Forwarded-For` и `X-Forwarded-Proto: https`.
- Ключи только в переменных окружения во временном файле вне репозитория.

## Вывод (сокращён, без секретов)

```
Komodo: серверов 5: ctl, main, mon, node1, node2
Terminal: код 0, вывод:  | Linux main 6.8.0-155-generic #155-Ubuntu SMP PREEMPT_DYNAMIC ... x86_64 GNU/Linux |
Remnawave: inbound 5
[...inbound с rawInbound; "privateKey":"[redacted]" для Reality, "certificates":[{"key":"[redacted]",...}] для Hysteria 2; 4 замены, PEM-ключей в выводе 0]
Подписка json: 3377 байт
```

## Что выяснилось при прогоне

- `GET /api/config-profiles/inbounds` возвращает `{ total, inbounds }`, а не массив: клиент исправлен.
- Режим `--experimental-strip-types` не поддерживает parameter properties в конструкторе TypeScript (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`): в M1 либо сборка через tsc, либо писать код без этой конструкции (`erasableSyntaxOnly` в tsconfig).
- Вывод терминала начинается и заканчивается пустой строкой (служебные строки потока), разбор их оставляет: учесть при отображении.
- Порт 9120 Komodo Core на ctl опубликован на `0.0.0.0` (так в официальном compose). За nginx его нужно закрыть файрволом или привязать к `127.0.0.1`: вопрос шаблона контроллера в M1 и проверок UFW (фаза G).
