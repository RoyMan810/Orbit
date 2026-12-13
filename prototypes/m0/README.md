# Прототип API M0

Клиенты Komodo 2.3.4 и Remnawave 3.4.11 на TypeScript (встроенный fetch, без зависимостей).
Форматы взяты из `docs/m0/П1-П3.md` и `docs/m0/stand-results.md` (фазы C и D).

## Запуск

Только чтение (live-стенд, ключи не коммитить):

```
KOMODO_URL=... KOMODO_API_KEY=... KOMODO_API_SECRET=... KOMODO_SERVER=<имя сервера> \
RW_URL=... RW_TOKEN=... RW_MONITOR_SHORT_UUID=... \
node --experimental-strip-types prototypes/m0/run.ts
```

Флаг `--write` зарезервирован для создающих вызовов (createStack, createNode, createUser); сейчас они не подключены к run.ts, нужны параметры стенда.

Тесты (с подменой fetch): `npm test`.

## Не подтверждено

- Имена полей TLS в `rawInbound` для `redactInbound` (список консервативный).
- Путь `/api/sub/<id>/<format>` с форматом `json` через панель (на стенде json проверен через Subscription Page).
- Потоковое чтение терминала: тело читается целиком после завершения.
- Адрес в `X-Forwarded-For` (фиксированный `127.0.0.1`).
