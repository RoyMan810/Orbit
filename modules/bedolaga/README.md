# Модуль bedolaga

Роли `bot` (бот Telegram Bedolaga, PostgreSQL и Redis одним стеком) и `cabinet` (веб-кабинет). Версии: бот v5.3.0, кабинет 1.83.0 (пара из заметок релизов, `compat.yaml`; панель Remnawave 3.0.0 и новее). Порядок выкатки: панель, grant токена, бот, кабинет (`provides bedolaga.bot` / `requires`).

Документация: бот `https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot` (тег v5.3.0, `docker-compose.local.yml` «на одном сервере с панелью»), кабинет `https://github.com/BEDOLAGA-DEV/bedolaga-cabinet`, docs `https://github.com/BEDOLAGA-DEV/docs`. Выжимка и проверки на стенде: `docs/m3/research-bedolaga.md`, `docs/m3/stand-results.md` (B1-B7, R1-R5), решения заказчика: `docs/adr/0004-m3-bedolaga-caddy-multiserver.md`.

| Роль | Каталог | Проект compose | Порт на хосте |
|---|---|---|---|
| bot | `/opt/bedolaga` | `bedolaga` | `127.0.0.1:<web_api_port>` (по умолчанию 8080) |
| cabinet | `/opt/bedolaga/cabinet` | `bedolaga-cabinet` | `127.0.0.1:<cabinet_port>` (по умолчанию 3020) -> 80 в контейнере |

## Параметры формы модуля

`bot_token` (writeOnly, секрет Komodo `BEDOLAGA_BOT_TOKEN`), `admin_ids` (числа через запятую), `run_mode` (`polling` по умолчанию | `webhook`), `web_api_port`, `cabinet_port`. Домены `bot` и `cabinet` задаются в разделе доменов. Порты через `expose.port: {config_key, default}`: значение по умолчанию в `config_schema.json` обязано совпадать с `default` в `module.yaml` (проверяет тест). На сервере контроллера 8080 занят Orbit: задайте боту другой порт, иначе R5.

## Секреты

| Секрет | Кто создаёт |
|---|---|
| `BOT_TOKEN` | администратор в форме (writeOnly) |
| `REMNAWAVE_API_KEY` | хук `grant` модуля remnawave (`requires[].secret`, права R4 из `module.yaml`) |
| `POSTGRES_PASSWORD`, `WEB_API_DEFAULT_TOKEN`, `CABINET_JWT_SECRET`, `WEBHOOK_SECRET_TOKEN` | хук `install` роли bot (`openssl rand -hex 32`-совместимо, символы `0-9a-f`) |

## Хуки

- `install`: генерация секретов выше (существующие не меняет).
- `health`: бот: `/health` на `127.0.0.1:<порт>` (если сервер роли и есть контроллер) или `https://<домен bot>/health`; при `webhook` дополнительно `getWebhookInfo` Bot API: `url` равен `https://<домен bot>/webhook` и нет ошибки доставки моложе 15 минут, иначе fail; Bot API недоступен: degraded. Кабинет: 200 на `/`.
- `remove` нет: данные (тома, БД) сохраняются, токен, выданный боту в панели, остаётся (отзовите в панели вручную).

## Мониторинг

Шаблоны `templates/checks/*.yaml.hbs` (поле `checks` роли), формат как в модуле remnawave. Бот: `https://<домен bot>/health`, статус 200 и `[CERTIFICATE_EXPIRATION] > 168h`, только при `run_mode: webhook` (в polling публичной службы нет). Кабинет: `https://<домен cabinet>/`, 200 и срок сертификата; роль размещена, значит кабинет включён. Хука checks нет.

## Отклонения от официальных инструкций (вынужденные)

| Отклонение | Причина |
|---|---|
| Образы по digest вместо `build: .` (бот, кабинет, postgres:18-alpine, redis:7-alpine) | безопасность по умолчанию и воспроизводимость (ТЗ 5, 9). Цифры из `docs/m3/stand-results.md` B1; `images.lock` сверяется с шаблонами тестом |
| Публикация порта на `127.0.0.1:<порт>` | R3: один ingress на сервер. У кабинета порт хоста тоже на 127.0.0.1 |
| Каталоги `logs`, `data`, `uploads` создаёт `pre_deploy` с владельцем 1000:1000 | образ запускается пользователем `app` (uid 1000, B3), в документации это ручной `chown` |
| `pg-upgrade-guard.sh` берётся из образа бота (`docker run --entrypoint cat`) в `pre_deploy`, в репозитории его нет | файл под Commons Clause: копировать нельзя (B2) |
| `locales` и `vpn_logo.png` не монтируются | есть в образе (B2) |
| В сеть панели `remnawave-network` подключён только бот, а не бот, postgres и redis | postgres и redis сети панели не нужны; меньше имён в общей сети |
| `.env` генерирует Orbit (минимальный набор, B4), `.env.example` не копируется | пустые числовые поля из `.env.example` ломают проверку настроек (M0); inline-комментарии в `.env` недопустимы |
| `DATABASE_MODE=postgresql` в `.env` (в `environment` compose остаётся `auto`) | явное значение надёжнее (research, раздел 5) |
| `polling` по умолчанию | работает без публичного адреса (CR-24) |
| `webhook` требует на домене `bot` сертификат публичного УЦ | Bedolaga не передаёт свой сертификат в `setWebhook` (self-signed не заработает, CR-24) |
| `WEB_API_ENABLED=true`, `WEB_API_BIND=127.0.0.1` | как в минимальном `.env` по docs, порт только на loopback; веб-API бота нужен кабинету (официальная схема: `/api/` домена кабинета целиком на бот) и webhook; API бота доступен из интернета через `/api/` кабинета и домен `bot`, как в официальной схеме, и защищён `WEB_API_DEFAULT_TOKEN` |
| Сеть `remnawave-network` объявлена `external: true` (в официальном compose `name:` и `driver: bridge`) | сеть создаёт стек панели; бот только подключается и не должен её создавать или удалять |
| Переменная `LOCALES_PATH` не задаётся | локали в образе по пути по умолчанию (B2) |
| `${POSTGRES_*:-default}` заменены литералами из `.env` Orbit | значения генерирует Orbit, умолчания официального compose не нужны |

## Поведение

- Панель на этом же сервере: `REMNAWAVE_API_URL=http://remnawave:3000` и external-сеть `remnawave-network`; на другом сервере: `https://<домен панели>` (R2), сети нет. Как Subscription Page в модуле remnawave.
- Кабинет: на своём домене ingress проксирует `/api/` в бот со срезанием префикса (`VITE_API_URL=/api` вшит в образ), остальное в контейнер кабинета. Роль-цель маршрута стоит на том же сервере (R4). Без роли `cabinet` в `.env` бота `CABINET_ENABLED=false`.
- Webhook: `WEBHOOK_URL=https://<домен bot>`, `WEBHOOK_PATH=/webhook`, `WEBHOOK_SECRET_TOKEN` обязателен (иначе маршрут принимает всех).
- Смена `bot_token` даёт перезапуск роли bot (опасное действие, `restart_dangerous`).

## Не проверено / открытые вопросы

- Webhook проверен на VPS 15.12.2026 за nginx и за Caddy (docs/m3/stand-results.md, раздел VPS): `getWebhookInfo` показывает `https://<домен bot>/webhook` без ошибок доставки, запрос с неверным или без `X-Telegram-Bot-Api-Secret-Token` получает 401 (заголовок проходит через ingress). При остановке бот сам снимает webhook. Доставка входящего сообщения пользователя через webhook отдельно не проверялась.
- Имя бота в кабинете (`VITE_TELEGRAM_BOT_USERNAME`) вшивается при сборке и в готовом образе не задаётся.
- Язык по умолчанию не вынесен в форму (в минимальном наборе его нет).
- `REMNAWAVE_WEBHOOK_*` (вебхук панели в бот) не настраивается.
- Отзыв токена панели при удалении роли: вручную.

## Бэкап и восстановление (ADR 0007)

Роль `bot` (раздел `backup` манифеста): `pg_dump -Fc` БД `remnawave_bot` (пользователь `remnawave_user`, контейнер `remnawave_bot_db`), каталоги `data` и `uploads` (bind-каталоги в `/opt/bedolaga`, поэтому в `files`, а не `volumes`) и `.env`. Проверка копии: таблица `users` непуста, ревизия из `alembic_version`. При восстановлении останавливается `remnawave_bot`. `migrates_on_start: true`: Alembic мигрирует БД при старте, пути отката нет. Кабинет состояния не хранит.

**Встроенный бэкап бота выключен** (отклонение от `.env.example`, где `BACKUP_AUTO_ENABLED=true` и `BACKUP_SEND_ENABLED=true`): он шлёт в Telegram архив с платёжными данными без шифрования. Включается полем формы `builtin_backup` (по умолчанию `false`), которое выставляет оба параметра. Бэкап Orbit (age) от него не зависит. Отклонение записано здесь и в `config_schema.json` (описание поля).

Что значит `migrates_on_start: true` для отката. Бот мигрирует БД (Alembic) при старте, пути отката нет. Стенд S5: откат бота v5.3.0 на v5.2.1 при ревизии `0143` в БД не стартует (`Can't locate revision identified by '0143'`, перезапуски по кругу при `State.Status = running`). Поэтому откат образа бота возможен только вместе с восстановлением БД из копии `pre_update`. Orbit при сбое выкатки не откатывает эту роль сам: окно остаётся открытым до решения администратора. Для обнаружения такого сбоя health учитывает рост `RestartCount` за минуту, а не только статус контейнера.

## Секреты на контроллере для обновления в фоне (CR-30)

Автообновление идёт от служебного пользователя Komodo, который видит секретные Variables маской. Поэтому при применении плана администратором Orbit кладёт `BOT_TOKEN` роли bot (`update_secrets`; хук health проверяет webhook через Bot API) в каталог секретов контроллера (`roles/<сервер>.bedolaga.bot.json`, права 600). Без файла автообновление отказывается до любых изменений.

## Обнаружение существующей установки (ADR 0008)

Признаки лежат в `detect` манифеста, разбор в `hooks/discover.ts`. Бот узнаётся по образу `ghcr.io/bedolaga-dev/remnawave-bedolaga-telegram-bot` или, если собран на сервере, по метке `org.opencontainers.image.source`. Читаются значения только `POSTGRES_USER`, `POSTGRES_DB`.

- «Частично»: в проекте бота нет PostgreSQL, их несколько, данные БД не на именованном томе, `/app/data` не смонтирован с хоста или в проекте несколько ролей.
- Кабинет в контейнере узнаётся только по опубликованному образу: собранный на сервере метки не имеет и остаётся «не распознано».
- Статика кабинета, раздаваемая своим nginx или Caddy (README кабинета, вариант A), показывается отдельным списком: по файлам `miniapp/redirect.html` и `fonts/TwemojiCountryFlags.woff2` в `root` сайта.
