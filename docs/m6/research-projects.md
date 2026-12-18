# M6. Бэкап, восстановление и обновление Remnawave и Bedolaga: что говорят официальные источники

Дата: 2026-12-17. Исполнитель: researcher. Ничего не запускалось, всё через чтение исходников и документации (WebFetch пересказывает через малую модель: дословные цитаты ограничены, при переносе в шаблоны сверять с оригиналом).

Метки: **[подтверждено]** найдено в первоисточнике; **[пересказ]** смысл, не текст; **[не подтверждено]** искал, не нашёл (это не опровержение).

Имена в наших шаблонах (`modules/remnawave/templates/panel.compose.yaml.hbs`, `modules/bedolaga/templates/bot.compose.yaml.hbs`):
- Remnawave: контейнеры `remnawave`, `remnawave-db`, `remnawave-redis`; тома `remnawave-db-data` (`/var/lib/postgresql`), `valkey-socket`; сеть `remnawave-network`; БД и пользователь из `.env` (`POSTGRES_USER`, `POSTGRES_DB`, по умолчанию `postgres`/`postgres`).
- Bedolaga: контейнеры `remnawave_bot_db` (postgres:18-alpine), `remnawave_bot_redis`, `remnawave_bot`; БД `remnawave_bot`, пользователь `remnawave_user`; тома `postgres18_data`, `postgres_data` (легаси, ro), `redis_data`; bind-каталоги `./logs`, `./data`, `./uploads`; кабинет `cabinet_frontend`.

## Вывод

| # | Подпункт | Итог |
|---|---|---|
| 1 | Официальная инструкция бэкапа/восстановления Remnawave | **Не подтверждено: официальной нет.** В docs.rw (`docs/install/*`, `guides/useful-commands.md`, `environment-variables.md`) страниц про backup/restore нет. Есть только страница сообщества `awesome-remnawave/_install-guides/remnawave-backup-restore.md` (скрипт distillium, не официальный). Состав данных выводится из схемы и compose (ниже). |
| 1a | Что бэкапить | Подтверждено по исходникам: **БД Postgres + `.env` (`APP_SECRET`)**. Valkey не нужен (в compose `--save "" --appendonly no`, т.е. разработчики сами не хранят его на диске). Ключи/сертификаты нод лежат **в БД** (таблица `keygen`). |
| 1b | pg_dump/pg_restore формат | Официальных команд нет. Рекомендация Orbit основана на практике бота (`scripts/pg-upgrade.sh`: `pg_dump -Fc`, проверка `pg_restore -l`). Для панели не подтверждено, но схема стандартная Prisma+Postgres. |
| 2 | Обновление Remnawave | **Подтверждено** (docs.rw upgrading). Миграции при старте подтверждены. Откат образа после миграции: **в документации нет**, Prisma `migrate deploy` не откатывает; единственный безопасный откат = восстановление БД из дампа до обновления (вывод, не цитата). Порядок «сначала панель, потом ноды» подтверждён. Таблицы совместимости версий нет. |
| 3 | Бот: бэкап/восстановление/перенос | Встроенный бэкап есть (подтверждено по коду `app/services/backup_service.py`, `app/handlers/admin/backup.py`, `.env.example`). Официальной страницы про перенос на другой сервер **нет** (в `BEDOLAGA-DEV/docs` нет файлов backup/restore/migrate). |
| 3a | Критично | В `Dockerfile` v5.3.0 **не установлен `postgresql-client`** [пересказ]: встроенный бэкап в образе, вероятно, идёт по запасному пути «ORM-дамп JSON», а не `pg_dump`. Проверить на стенде. |
| 3b | Обновление бота | Для образов: официальной процедуры «pull образа» в DOCS нет (docs описывают `git pull` + `docker compose up -d --build`). Alembic `upgrade head` при старте подтверждён. Откат (downgrade) в боте **не предусмотрен кодом запуска**, хотя в ревизиях `downgrade()` написаны. |
| 4 | Кабинет | Своего состояния нет (nginx со статикой, без `VOLUME`). Обновление = смена образа. |
| 5 | Проверка восстановления | Достаточно временного **postgres той же версии + pg_restore + SQL-запросы**, backend целиком не нужен. Таблицы и запросы ниже. |
| 6 | Формы команд обновления | Приведены в разделе 6. |

## Доказательства

### 1. Remnawave: бэкап и восстановление

**Официальной инструкции нет.**
- Дерево `remnawave/panel/docs`: `install/` содержит только `environment-variables.md`, `remnawave-node.md`, `remnawave-panel.md`, `requirements.md`, `upgrading.md`, `panel-security/`, `reverse-proxies/`, `subscription-page/`; `migrate/` содержит только `marzban.md`; `guides/` содержит `common-errors.md`, `useful-commands.md`, `templates/`. Источник: https://api.github.com/repos/remnawave/panel/git/trees/main?recursive=1 (список пересказан загрузчиком, хвост из 14 тыс. символов не прочитан). Поиск по слову backup дал только `docs/awesome-remnawave/_install-guides/remnawave-backup-restore.md`.
- `useful-commands.md` содержит только restart панели/ноды и `docker exec remnanode xlogs` (https://raw.githubusercontent.com/remnawave/panel/main/docs/guides/useful-commands.md). Команд БД нет.
- `environment-variables.md`: «The page doesn't mention backups»; про смену `APP_SECRET` и судьбу токенов/сессий не сказано; сказано: «To change environment variables, you must recreate the Remnawave containers.» (https://docs.rw/docs/install/environment-variables).
- Страница сообщества (не официальная): скрипт https://github.com/distillium/remnawave-backup-restore, «The script backs up only the Remnawave directory and database»; «Restore on the same panel version the backup was made from.» Формат у скрипта: `docker exec "remnawave-db" pg_dumpall -c -U "$DB_USER"` (gzip, plain SQL), восстановление `docker exec -i remnawave-db psql -q -U ... -d ...` (https://raw.githubusercontent.com/distillium/remnawave-backup-restore/main/backup-restore.sh, прочитано только 100 тыс. из 254 тыс. символов). Это образец, а не норма.

**Что хранит панель, подтверждено исходниками тега 3.4.11:**
- Все данные в Postgres через Prisma: `prisma/schema.prisma` содержит модели `users`, `nodes`, `hosts`, `config_profiles`, `internal_squads`, `external_squads`, `api_tokens`, `admin`, `passkeys`, `keygen`, `subscription_templates`, `subscription_page_config`, `hwid_user_devices`, `remnawave_settings`, `user_traffic` и др. (35 моделей) (https://raw.githubusercontent.com/remnawave/backend/3.4.11/prisma/schema.prisma).
- Модель `Keygen`: `privKey`, `pubKey`, `caCert`, `caKey`, `clientCert`, `clientKey` хранятся в БД обычными строками. Значит, ключи и сертификаты для связи с нодами переезжают вместе с дампом, отдельных файлов-ключей нет. (Заметка M2: `SECRET_KEY` ноды в M0 был base64 JSON с сертификатами; то есть это те же данные, что в `keygen`.)
- `ApiTokens`: поля `uuid, name, expireAt, scopes, createdAt, updatedAt`, поля со значением токена нет. Значит, токен выдаётся как подписанная строка (вероятно JWT), а не хранится. Подпись: `JwtModule.registerAsync(getJWTConfig())`, секрет `configService.getOrThrow('APP_SECRET')` (https://raw.githubusercontent.com/remnawave/backend/3.4.11/src/common/config/jwt/jwt.config.ts). Что токены API именно подписываются этим же JwtModule, **не подтверждено** (читал только `auth.module.ts` и `jwt.config.ts`); вывод: при смене `APP_SECRET` вход админов (JWT) гарантированно ломается, токены API (в т.ч. Subscription Page и Bedolaga) вероятно тоже. Проверить на стенде.
- `APP_SECRET`: «Defined … with no default value. Validation rejects the placeholder» `change_me` (https://raw.githubusercontent.com/remnawave/backend/3.4.11/src/common/config/app-config/config.schema.ts). `JWT_AUTH_SECRET`/`JWT_API_TOKENS_SECRET` в 3.4.11 нет (подтверждает `docs/m2/remnawave-official.md`).
- Valkey: compose запускает `valkey-server --save "" --appendonly no ... --unixsocket ... --port 0`: без сохранения на диск. Том `valkey-socket` содержит только сокет. Для чего используется Valkey (очереди/кэш), в документации **не подтверждено**; по конфигурации сами авторы не рассчитывают на его сохранность. Бэкапить не нужно.
- Что нужно перенести для работоспособности токенов и подписок: БД (`users` с `vlessUuid`, `shortUuid`, `trojanPassword`, `ssPassword`, `subRevokedAt`; `keygen`; `api_tokens`; `admin`) **и** `APP_SECRET`. `SUB_PUBLIC_DOMAIN`, `FRONT_END_DOMAIN`, `PANEL_DOMAIN`, `METRICS_PASS`, `WEBHOOK_SECRET_HEADER` в `.env` влияют на ссылки/подписи, их тоже брать из `.env` (Orbit хранит их в стеке Komodo; в бэкап класть зашифрованный `.env`).
- `POSTGRES_PASSWORD` в `.env`: нужен только контейнеру БД при инициализации тома; при восстановлении в новый том можно сгенерировать новый, если `DATABASE_URL` согласован. Подтверждено комментарием sample: «NOT USED BY THE APP ITSELF» (`docs/m2/remnawave-official.md`).
- Часовой пояс БД: в compose `TZ=UTC # DO NOT CHANGE DATABASE TIMEZONE. IT MUST BE UTC.` Для временного контейнера проверки восстановления тоже ставить `TZ=UTC`.

**Формат дампа.** Официальных команд нет. Для Remnawave Orbit может выбрать свой: `pg_dump -Fc` из контейнера `remnawave-db`, `pg_restore --clean --if-exists --no-owner` в пустую БД; это решение Orbit, его надо проверить на стенде (Prisma хранит служебную таблицу `_prisma_migrations`, она попадёт в дамп). Образец -Fc и проверки `pg_restore -l` берётся из официального скрипта бота, см. п.3.

**Порядок восстановления в новый стек** (вывод, не цитата): создать том и поднять только `remnawave-db` (healthcheck), `pg_restore` дампа, затем `remnawave-redis` и `remnawave` с тем же `APP_SECRET`. При старте backend выполнит `prisma migrate deploy` (см. п.2): если дамп с той же версией, миграций нет. Версия образа backend должна быть той, с которой сделан дамп (скрипт сообщества: «Restore on the same panel version»; в официальной документации этого требования нет).

### 2. Remnawave: обновление

- Страница `upgrading`: «It is recommended to update the **Remnawave Panel** first, then the **Remnawave Nodes**.»; панель: `cd /opt/remnawave && docker compose pull && docker compose down && docker compose up -d && docker compose logs -f`, затем `docker image prune`; нода: `cd /opt/remnanode && docker compose pull && docker compose down && docker compose up -d && docker compose logs -f`; subscription page: `cd /opt/remnawave/subscription && docker compose pull && docker compose down`, затем `docker compose up -d && docker compose logs -f`. Предупреждений о бэкапе, откате и миграциях на странице **нет** (https://docs.rw/docs/install/upgrading, источник `remnawave/panel/docs/install/upgrading.md`, ветка main, не версионирована).
- Миграции при старте: `docker-entrypoint.sh` (тег 3.4.11) выполняет `/opt/app/node_modules/.bin/prisma migrate deploy`, затем `prisma db seed`, затем `exec "$@"`; при ошибке «Database migration failed! Exiting container...» (https://raw.githubusercontent.com/remnawave/backend/3.4.11/docker-entrypoint.sh, команды пересказаны загрузчиком). `Dockerfile`: `ENTRYPOINT [ "/bin/sh", "docker-entrypoint.sh" ]`, `CMD [ "pm2-runtime", "start", "ecosystem.config.js", "--env", "production" ]`, `VOLUME` нет, `USER` нет.
- Откат: в документации про downgrade ничего нет (страница upgrading: «no backup warnings, downgrade instructions, or migration steps»). Prisma `migrate deploy` применяет только вперёд; в репозитории `prisma/` лежат `migrations/`, `schema.prisma`, `seed` (https://api.github.com/repos/remnawave/backend/contents/prisma?ref=3.4.11), каталога down-миграций нет. Что Prisma не умеет откатывать сама, в извлечённом тексте docs.prisma.io явно не сказано (страница troubleshooting только упоминает отдельное руководство «Generating down migrations»): утверждение «откат невозможен без дампа» это вывод, не цитата.
- Breaking changes 3.x: списки релизов не помечают «BREAKING». В 3.0.0 по заголовкам: «Drop user uuid, rename user id column in database», «Block startup without breaking-changes acknowledgement env.» (имя переменной не названо; для 3.4.11 не актуально, т.к. стенд работает без неё), «Remove deprecated configurations» (https://github.com/remnawave/backend/releases/tag/3.0.0). В 3.3.0: «Derive and send SNI when connecting to nodes» (https://github.com/remnawave/backend/releases/tag/3.3.0). Релизы 3.4.2-3.4.11 и 3.1.0-3.4.1 по заголовкам без таких пометок; 3.0.0-3.1.0 полностью не просмотрены. Для обновлений внутри 3.4.x (3.4.10 -> 3.4.11 и т.п.) breaking changes **не найдено**; перед скачком между минорными (3.4 -> 3.5) Orbit должен показывать заметки релиза и требовать бэкап.
- Совместимость panel/node: официальной таблицы нет (см. `docs/m2/remnawave-official.md`, п.1: форум f.docs.rw/t/topic/639, флаг `SERVICE_SNI_VERIFICATION`). Остаётся пара в `compat.yaml`.

### 3. Bedolaga: бэкап, восстановление, обновление

**Встроенный бэкап** (бот v5.3.0):
- `.env.example` (https://raw.githubusercontent.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/v5.3.0/.env.example), раздел «СИСТЕМА БЕКАПОВ», дословно: `BACKUP_AUTO_ENABLED=true`, `BACKUP_INTERVAL_HOURS=24`, `BACKUP_TIME=03:00`, `BACKUP_MAX_KEEP=7`, `BACKUP_COMPRESSION=true`, `BACKUP_INCLUDE_LOGS=false`, `BACKUP_LOCATION=/app/data/backups`, `BACKUP_SEND_ENABLED=true`, `BACKUP_SEND_CHAT_ID=-100123456789`, `BACKUP_SEND_TOPIC_ID=123`, `BACKUP_ARCHIVE_PASSWORD=` («Если задан - бекап отправляется в зашифрованном ZIP с AES»).
- Код `app/services/backup_service.py` [пересказ]: архив `backup_<timestamp>.tar.gz` (или `.tar`), внутри дамп БД, `metadata.json` (формат 2.0), каталоги `files/` и `data/`. Дамп: для PostgreSQL при наличии `pg_dump` (путь из `PG_DUMP_PATH` или `shutil.which`) **plain SQL**; без него запасной «ORM-дамп в формате JSON» (лог «pg_dump не найден в PATH. Используется ORM-дамп в формате JSON»). Архивируются фиксированный список моделей (пользователи, подписки, тарифы, платежи, тикеты, новости, опросы, RBAC админов) и три ассоциативные таблицы; `MonitoringLog` только при `BACKUP_INCLUDE_LOGS`. Каталог `data` целиком: копируется родитель каталога бэкапов (`/app/data`, кроме `backups`); `uploads/` в архив не попадает, т.к. лежит вне `/app/data` (по пересказу «Uploads … included only if they live under that parent»); `.env` в архив не входит. Параметр `BACKUP_COMPRESSION` в `create_backup` не читается (баг/особенность: планировщик всегда сжимает). Хранение: `BACKUP_LOCATION`, ротация по `BACKUP_MAX_KEEP`; отправка в Telegram при `BACKUP_SEND_ENABLED` и заданном чате.
- Восстановление (код): из админ-меню бота (`app/handlers/admin/backup.py`): «merge» или «clear and restore», загрузка файла `.json/.json.gz/.tar.gz/.tar` до 50 МБ. SQL-восстановление требует `psql` (`PSQL_PATH`); при `clear_existing` выполняется `DROP SCHEMA public CASCADE`; JSON-путь использует `TRUNCATE ... CASCADE`.
- `Dockerfile` v5.3.0: в финальном образе apt-get только `upgrade`, `postgresql-client` не ставится (https://raw.githubusercontent.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/v5.3.0/Dockerfile, пересказ). Следствие: в штатном образе бэкап бота, вероятно, идёт через JSON, а SQL-восстановление без `psql` невозможно. **Не подтверждено, проверить на стенде** (`docker exec remnawave_bot which pg_dump psql`).
- Официальная страница про бэкап/восстановление/перенос в `BEDOLAGA-DEV/docs`: файлы `backup`, `restore`, `migrate`, `update` отсутствуют (дерево https://api.github.com/repos/BEDOLAGA-DEV/docs/git/trees/main?recursive=1; найдены только `getting-started/docker-deployment.mdx`, `postgresql-18-upgrade.mdx`, `troubleshooting.mdx`). `docker-deployment.mdx`: «The page does not cover backups / restoring» (https://raw.githubusercontent.com/BEDOLAGA-DEV/docs/main/getting-started/docker-deployment.mdx).

**Официальный образец дампа БД бота** (`scripts/pg-upgrade.sh`, v5.3.0; пересказ команд):
- `docker exec "$SRC" pg_dumpall -U "$POSTGRES_USER" --globals-only >globals.sql`
- `docker exec "$SRC" pg_dump -U "$POSTGRES_USER" -d "$db" -Fc >"$file.dump"`
- проверка: `docker exec -i "$SRC" pg_restore -l <"$file.dump" >/dev/null`
- восстановление: `docker exec -i "$DST" pg_restore -U "$POSTGRES_USER" -d "$db" --exit-on-error --single-transaction <"$file.dump"`; затем `vacuumdb --all --analyze-only`; сверка числа строк по всем таблицам и `last_value` sequence до и после (`diff -u`); при расхождении новый том удаляется.
(https://raw.githubusercontent.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/v5.3.0/scripts/pg-upgrade.sh). Это единственный официальный образец формата и сверки: формат `-Fc`, проверка `pg_restore -l`, сравнение счётчиков строк. Рекомендуется взять как основу ADR 0007.

**Что вне PostgreSQL у бота:** `./data` (в т.ч. `data/backups`, `data/referral_qr`), `./logs`, `./uploads` (compose бота: тома `./logs:/app/logs`, `./data:/app/data`, `./uploads:/app/uploads`), `.env` (токен бота, секреты). DOCS: «Переключение ветки не затрагивает базу данных, `.env`, директории `data/` и `logs/`». Redis: `redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy allkeys-lru` (том `redis_data`): `allkeys-lru` означает кэш с вытеснением; что бот хранит в Redis (сессии FSM, кэш), в проверенных источниках **не подтверждено**; официального требования бэкапить Redis нет. Рекомендация: не бэкапить Redis; последствие потери (сброс состояний диалогов) проверить на стенде. Для PostgreSQL-режима важно: `DATABASE_MODE=postgresql`.

**Обновление бота.**
- Миграции Alembic при старте: `main.py` вызывает `await run_alembic_upgrade()` на этапе «Миграция базы данных (Alembic)»; пропуск при `SKIP_MIGRATION=true`; при ошибке падает, если не `ALLOW_MIGRATION_FAILURE=true` (https://raw.githubusercontent.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/v5.3.0/main.py, пересказ). `run_alembic_upgrade` (`app/database/migrations.py`): для БД с `alembic_version` выполняет `command.upgrade(cfg, 'head')`; пустая БД создаётся через `Base.metadata.create_all` и штампуется head; «There is no downgrade path»; блокировки миграции нет, старт может зависнуть за чужой транзакцией (пересказ).
- Downgrade: в ревизиях `downgrade()` реализованы (пример `0079_add_email_verification_source.py`: `op.drop_column`), всего в v5.3.0 не меньше 79 ревизий, но `Makefile` содержит цели `migrate` (`uv run alembic upgrade head`), `migration`, `migrate-stamp`, `migrate-history`, и **целей downgrade/backup/restore/update нет** (https://raw.githubusercontent.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/v5.3.0/Makefile). Официальной документации по откату `alembic downgrade` не найдено; откат образа без отката схемы может дать несовместимость. Безопасный откат = восстановление дампа до обновления (вывод).
- Рекомендация «сделать бэкап»: единственная официальная — скрипт `pg-upgrade.sh` (делает сам) и предупреждения в админ-меню бэкапа («Admins are advised to create a backup before restoring»). На странице обновления с 15 до 18 откат описан так: `docker compose down`, `git checkout <прошлая версия бота> -- docker-compose.yml`, `docker compose up -d`, с предупреждением «changes made after the migration, such as new users and payments, will not be kept» (https://raw.githubusercontent.com/BEDOLAGA-DEV/docs/main/getting-started/postgresql-18-upgrade.mdx). Общей процедуры обновления образа бота в DOCS нет; есть `git pull` + `docker compose up -d --build` и «После изменения `.env` перезапустите сервис: `docker compose up -d remnawave_bot`». В Orbit образ по digest, поэтому форма обновления = смена тега/digest в шаблоне и `docker compose up -d` (форма Orbit, не официальная).
- Совместимость: пара бот-кабинет в заметках релиза кабинета (`v1.83.0 «Requires Bot v5.3.0+»`, `docs/m3/research-bedolaga.md`, п.1): обновлять бот раньше или вместе с кабинетом.

### 4. Кабинет

- `Dockerfile` кабинета (тег v1.83.0): два этапа, `COPY --from=builder /app/dist /usr/share/nginx/html`, `VOLUME` нет, runtime-состояния и записываемых каталогов нет (https://raw.githubusercontent.com/BEDOLAGA-DEV/bedolaga-cabinet/v1.83.0/Dockerfile, пересказ). Данные кабинета (пользователи, JWT) живут в БД и `.env` бота (`CABINET_*`).
- Обновление: смена образа (`ghcr.io/bedolaga-dev/bedolaga-cabinet:1.83.0@sha256:...`) и `docker compose up -d`, без бэкапа; `VITE_*` вшиты в сборку (`docs/m3/research-bedolaga.md`, п.3). Совместимый минимум бота указан в заметках релиза.

### 5. Проверка восстановления (ТЗ 14.2)

Достаточно временного контейнера Postgres той же версии, что в стеке, без backend/бота: проверка подтверждает целостность дампа и наличие данных, но не работоспособность приложения. Полноценный запуск backend/бота во временном стеке потребует отдельной сети, портов и всех секретов: избыточно для рутинной проверки и в случае бота опасно (временный бот с тем же `BOT_TOKEN` начнёт принимать обновления/сбросит webhook, а `delete_webhook` и `set_webhook` вызываются при старте: `main.py`). Не запускать бота и панель с боевыми токенами во временном стеке.

Remnawave (минимум):
1. `docker run -d --name orbit-verify-rw -e POSTGRES_PASSWORD=<случайный> -e TZ=UTC postgres:18.4@sha256:<digest из шаблона>` без публикации портов и без сети Orbit (отдельная сеть `none`/пустая bridge).
2. `pg_restore` дампа в пустую БД (при `-Fc`).
3. Запросы (имена таблиц из `schema.prisma`, `@@map`): `SELECT count(*) FROM users;`, `... FROM nodes;`, `... FROM config_profiles;`, `... FROM admin;`, `... FROM keygen;`, `... FROM api_tokens;`; `SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL;` (ожидается 0; таблица служебная Prisma, в схеме `schema.prisma` её нет, наличие подтвердить на стенде) и `SELECT max(finished_at) FROM _prisma_migrations;`. Сверка с живой БД: те же `count(*)` на момент дампа (допуск, т.к. БД меняется после дампа: сравнивать с метаданными, записанными при создании дампа; Orbit должен записывать счётчики в манифест бэкапа).
4. Подтверждение, что `keygen` содержит ровно одну строку с `privKey` не пустым (если панель была установлена) и `admin` не пуст.

Bedolaga (минимум), по образцу `pg-upgrade.sh`:
1. временный `postgres:18-alpine` (digest из шаблона), `pg_restore --exit-on-error --single-transaction -d remnawave_bot` для `-Fc`;
2. запросы: `SELECT count(*) FROM users;`, `... FROM subscriptions;`, `... FROM transactions;` (имена из `app/database/models.py` v5.3.0: `users`, `subscriptions`, `transactions`, `tariffs`, `promo_groups`); `SELECT version_num FROM alembic_version;` (стандартная таблица Alembic, имя подтвердить на стенде) должна равняться ревизии в образе бота (`0079` в v5.3.0 и выше).
3. сравнить количество строк по всем таблицам и `last_value` sequence с «до» (как делает `pg-upgrade.sh`: `psql ... -X -A -t -F '|'`, подсчёт строк и `pg_sequences`).

Удаление: `docker rm -f` временного контейнера; безымянные тома не создавать (`--rm`, без `-v`), чтобы не оставлять мусор.

### 6. Формы команд обновления (для этапа 0 на стенде)

| Что | Официальная форма | Источник | Форма Orbit (digest) |
|---|---|---|---|
| Панель | `cd /opt/remnawave && docker compose pull && docker compose down && docker compose up -d && docker compose logs -f` | docs.rw upgrading | сменить `image: ...@sha256:` в стеке Komodo, redeploy; перед этим дамп БД |
| Нода | `cd /opt/remnanode && docker compose pull && docker compose down && docker compose up -d && docker compose logs -f` | docs.rw upgrading | то же; порядок: панель, потом ноды |
| Subscription Page | `cd /opt/remnawave/subscription && docker compose pull && docker compose down` затем `docker compose up -d && docker compose logs -f` | docs.rw upgrading | то же |
| Бот | `git pull` + `docker compose up -d --build`; после правки `.env`: `docker compose up -d remnawave_bot` (для образа готовой формы нет) | `docker-deployment.mdx` | сменить тег/digest, `docker compose up -d`, миграции Alembic при старте; дамп до |
| Кабинет | готовой процедуры нет (образ `ghcr.io/bedolaga-dev/bedolaga-cabinet`) | README/DOCS | сменить тег/digest, `docker compose up -d` |

Заметка: официальные формы идут с `down` перед `up`; для Orbit/Komodo важно, что `down` останавливает панель целиком (простой подписок на время старта и миграций); решение, обязательно ли `down`, за ADR.

## Что это меняет в ТЗ

1. **ТЗ 14 (бэкапы):** для Remnawave нет официальной процедуры, значит это собственное решение Orbit, и в ТЗ должно быть названо отклонением по ТЗ 5 (источник: схема и compose, а не документация). Состав бэкапа Remnawave: дамп БД `remnawave-db` (`-Fc`), `.env` (с `APP_SECRET`), зашифрованный; Valkey не включать. Для бота: дамп БД `remnawave_bot_db` (`-Fc`), `.env`, `./data` (без `backups`), `./uploads` (встроенный бэкап бота `uploads` не включает), Redis не включать.
2. **`APP_SECRET`** и `.env` обязательны в бэкапе; без них восстановленная панель не примет прежние токены и сессии (вероятно). В ТЗ вместо `JWT_AUTH_SECRET`/`JWT_API_TOKENS_SECRET` (их в 3.4.11 нет) нужен `APP_SECRET` (уже открытый вопрос M2).
3. **Встроенный бэкап бота** (`BACKUP_*`) не заменяет бэкап Orbit: формат plain SQL/JSON зависит от наличия `pg_dump` в образе, `uploads` не входят, `.env` нет. Orbit должен либо отключать встроенный автобэкап (`BACKUP_AUTO_ENABLED=false`, чтобы не получить бэкап в Telegram с токенами/платежами без ведома админа), либо явно показывать его в настройках. Решение за заказчиком: в шаблоне `bot.env.hbs` сейчас стоит проверить, что задано (`BACKUP_SEND_ENABLED=true` в `.env.example` отправляет архив в чат). Пометка «безопасность по умолчанию».
4. **Откат после обновления:** в ТЗ 13/14 нельзя обещать «откат образа». Откат = восстановление БД из дампа, снятого перед обновлением (для обоих проектов); автоматический дамп перед обновлением обязателен («план перед действием»), а миграции необратимы без него.
5. **Проверка восстановления (ТЗ 14.2)** сводится к временному `postgres` + `pg_restore` + счётчики; полный запуск панели/бота во временном стеке не делать (риски для бота: общий `BOT_TOKEN`, webhook).
6. **ТЗ 5:** официальные формы обновления идут с `docker compose down`; Orbit/Komodo делает redeploy: записать как отклонение вместе с образами по digest.

## Запасной вариант (ТЗ 21.1)

«Шаблоны по документации проекта с ручными параметрами» и ручной режим: если `pg_restore` проверка не проходит, Orbit показывает «бэкап не проверен» и предлагает ручное восстановление по скрипту сообщества (distillium) как справочному образцу; для бота запасной путь — встроенный бэкап (JSON-формат работает без клиента PostgreSQL). Если откат после миграции окажется непредсказуемым, обновление выполняется только после проверенного дампа и с подтверждением «опасное действие».

## Что проверить на стенде

1. `pg_dump -Fc` из `remnawave-db` и `pg_restore` в чистый временный `postgres:18.4`: размер, время, ошибки владельца (`--no-owner`), наличие `_prisma_migrations`.
2. Восстановление панели в новый стек с тем же `APP_SECRET`: вход админа, действуют ли старые API-токены (Subscription Page, Bedolaga), ноды подключаются без перевыпуска `SECRET_KEY` (подтвердить, что ключи только в `keygen`).
3. То же с **другим** `APP_SECRET`: что ломается (админ-сессии, API-токены).
4. Нужен ли Valkey: перезапуск `remnawave-redis` при работающей панели, симптомы (очереди, задачи).
5. Обновление панели 3.4.10 -> 3.4.11 на копии: автоматическая миграция, время простоя; попытка вернуть образ 3.4.10 после миграции на БД 3.4.11 (ожидается ошибка или работа, не подтверждено; миграции внутри патч-версий могут отсутствовать, тогда проверить на минорном скачке, если доступен).
6. В образе бота: `which pg_dump psql`; запуск встроенного бэкапа из админ-меню (формат внутри архива: SQL или JSON), размер, есть ли `uploads`; восстановление в пустую БД.
7. Бот: `pg_dump -Fc` из `remnawave_bot_db` (пользователь `remnawave_user`, БД `remnawave_bot`), `pg_restore` во временный `postgres:18-alpine`, запросы `users/subscriptions/transactions`, `alembic_version`.
8. Потеря `redis_data` у бота: что пропадает.
9. Откат бота: старый образ на БД новой ревизии Alembic: поведение (подтвердить, что без downgrade схема остаётся новой).
10. Влияние `docker compose up -d` без `down` (форма Orbit) на панель: проходит ли миграция, нет ли двойного запуска.
11. Временный контейнер проверки: подтвердить отсутствие побочных эффектов (порты, сеть, том), удаление.

## Вывод для ADR 0007

- Бэкап по умолчанию логический: `pg_dump -Fc` из контейнера БД (`remnawave-db` для панели, `remnawave_bot_db` для бота) плюс шифрованная копия `.env` (в т.ч. `APP_SECRET`) и каталогов бота (`data`, `uploads`). Valkey/Redis не бэкапятся. Формат и сверку взять у официального `scripts/pg-upgrade.sh` бота (`-Fc`, `pg_restore -l`, сравнение счётчиков строк и sequences).
- Официальной документации по бэкапу Remnawave нет: решение собственное, записать отклонением; Remnawave хранит ключи нод в БД (`keygen`), токены API подписываются секретом `APP_SECRET`.
- Перед любым обновлением (панель, нода-нет БД, бот, Subscription Page) автоматический дамп; откат образа после миграции не обещать: откат = восстановление дампа (Prisma `migrate deploy` и Alembic `upgrade head` идут при старте контейнеров, у бота явного пути downgrade нет).
- Порядок обновления: Postgres не обновлять без отдельной процедуры (между мажорами нужен дамп/restore, как у бота `pg-upgrade`); панель, затем ноды; кабинет вместе с ботом.
- Проверка восстановления: временный postgres той же версии и digest без сети Orbit, `pg_restore`, счётчики строк `users/nodes/...` и `users/subscriptions/...`, ревизия `_prisma_migrations`/`alembic_version`; бот и панель во временный стек не запускать.
- Встроенный бэкап бота (`BACKUP_*`) в шаблоне не включать по умолчанию (отправка архива с платёжными данными в Telegram), решение вынести заказчику.
- Открыто: назначение Valkey, подписывание токенов API `APP_SECRET`, наличие `pg_dump`/`psql` в образе бота, таблицы `_prisma_migrations` и `alembic_version` в живых БД.
