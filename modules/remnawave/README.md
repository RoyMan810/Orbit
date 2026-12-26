# Модуль remnawave

Роли `panel`, `node`, `subscription-page` (необязательная). Всё установлено по официальной документации проекта на закреплённых версиях: панель 3.4.11, нода 3.4.6, Subscription Page 8.0.1 (пара проверена на стенде M0, `compat.yaml`). Источники и цитаты: `docs/m2/remnawave-official.md`. Файлы и переменные сверены 14.12.2026 с первоисточником (`docker-compose-prod.yml` и `.env.sample` тега 3.4.11 backend, `docker-compose-prod.yml` тега 3.4.6 node, `docker-compose-prod.yml` и `.env.sample` тега 8.0.1 subscription-page): расхождений с цитатами в документе нет, кроме перечисленных ниже.

| Роль | Каталог на сервере | Проект compose | Документация |
|---|---|---|---|
| panel | `/opt/remnawave` | `remnawave` | docs.rw `install/remnawave-panel` |
| node | `/opt/remnanode` | `remnanode` | docs.rw `install/remnawave-node` |
| subscription-page | `/opt/remnawave/subscription` | `remnawave-subscription` | docs.rw `install/subscription-page/bundled` и `separate-server` |

Файлы стека: `docker-compose.yml` (шаблон = официальный файл, образы по digest) и `.env`. Komodo пишет `.env` из `environment` стека; его содержимое рендерит `templates/*.env.hbs` (`stack.env_template`), секреты там только как `[[REMNAWAVE_…]]`.

## Параметры

- Модуль (`config_schema.json`): `admin_username` (`orbit-admin`), `panel_notifications` (`false`), `token_days` (`3650`), `subscription_prefix` (CUSTOM_SUB_PREFIX, пусто).
- Нода, свой у каждого сервера (`servers[].role_config.node`, `node.config_schema.json`): `config_profile` (UUID профиля, список даёт хук `options`), `node_port` (`2222`), `name` (по умолчанию id сервера).
- Subscription Page (`servers[].role_config.subscription-page`): `trust_proxy` (`1`).

## Секреты

Имя Variable Komodo: `REMNAWAVE_<ИМЯ>` (общая на модуль).

| Секрет | Где | Кто создаёт |
|---|---|---|
| `APP_SECRET`, `METRICS_PASS`, `POSTGRES_PASSWORD`, `WEBHOOK_SECRET_HEADER` | `.env` панели (`DATABASE_URL` и `POSTGRES_PASSWORD` из одного значения) | хук `install` панели |
| `ADMIN_PASSWORD` | только хуки (`hook_secrets`), в `.env` нет | `install` панели |
| `API_TOKEN` (токен Orbit) | только хуки | `wire` панели, ядро сохраняет Variable сразу (`hook_secrets`) |
| `SECRET_KEY` | `.env` ноды | `install` ноды (`GET /api/keygen`) |
| `SUB_API_TOKEN` | `.env` страницы как `REMNAWAVE_API_TOKEN` | `install` страницы |

## Отклонения от официальной инструкции (вынужденные)

| Отклонение | Причина |
|---|---|
| Образы по digest (`backend:3.4.11@sha256…`, `postgres:18.4@…`, `valkey/valkey:9-alpine@…`, `node:3.4.6@…`, `subscription-page:8.0.1@…`) вместо `:3`, `latest` | безопасность по умолчанию (ТЗ 5). Digest из поля `digest` Docker Hub API 14.12.2026 (вероятно индекс multi-arch, не сверено запросом manifests), `images.lock`; тест сверяет шаблоны с `images.lock` |
| Файлы из тега 3.4.11, а не из `refs/heads/main` | воспроизводимость; расхождений `.env.sample` main и тега не искали |
| `.env` генерирует Orbit (`sed`-команды инструкции заменены хуком `install`) | генерация секретов и `.env` (ТЗ 5). Алгоритмы как в инструкции: `-hex 64` для `APP_SECRET` и `METRICS_PASS`, `-hex 24` для пароля БД |
| `WEBHOOK_SECRET_HEADER` 64 знака (`-hex 32`), а не 128 (`-hex 64` из инструкции) | `.env.sample`: «must be exact 64 characters». Исходник `config.schema.ts` 3.4.11 проверяет значение только при `WEBHOOK_ENABLED=true`: от 32 знаков, `[a-zA-Z0-9]`. 128 тоже прошло бы, но 64 по sample безопаснее |
| `DATABASE_URL` без кавычек; в `.env` нет Telegram-переменных `change_me` | значения содержат только безопасные знаки; вместо placeholder оставлены значения по умолчанию панели. Переменные уведомлений BANDWIDTH/NOT_CONNECTED/EXPIRATION заданы `false` как в sample |
| `FRONT_END_DOMAIN` и `PANEL_DOMAIN` = домен панели, `SUB_PUBLIC_DOMAIN` по топологии | инструкция велит задать вручную (ТЗ 8.1: домены из топологии). Со страницей: `<домен subscription>[/<префикс>]` (bundled, шаг 1), без неё: `<домен панели>/api/sub` |
| Контейнер `remnawave-nginx` не ставится; сертификаты не выпускаются (acme.sh и nginx из docs.rw не используются) | ТЗ 8.1, 10: единый ingress-nginx в host-сети (R3, R4), его `server`-блоки строит ingress-nginx по `expose` |
| Порт Postgres `127.0.0.1:6767` оставлен | он в официальном compose и уже на loopback (R3 выполняется самим файлом) |
| Нода: compose из репозитория node тега 3.4.6 (с `cap_add: NET_ADMIN` и `ulimits`), а не пример docs.rw без них | это файл `docker-compose-prod.yml` самого проекта на закреплённом теге; пример docs из ветки main и не версионирован. В M0 нода работала по примеру без `NET_ADMIN`. Нужен ли `NET_ADMIN`, не найдено: открытый вопрос |
| Нода: `NODE_PORT` и `SECRET_KEY` в compose как `${…}` из `.env`, а не литералы | секрет не должен попадать в compose-файл и в различия плана; `.env` пишет Komodo |
| Нода: без тома логов и logrotate из docs | в официальном compose репозитория тома нет, файлы логов не создаются; логи Docker |
| Subscription Page: вариант bundled в `/opt/remnawave/subscription`, один шаблон для двух случаев | см. ниже |
| Токены для Orbit и страницы создаёт Orbit через API, а не вручную в интерфейсе; `SECRET_KEY` через `GET /api/keygen`, а не кнопкой «Copy docker-compose.yml» | ТЗ 8.2, 8.3 |

### Subscription Page: сеть

Официальный compose bundled подключает страницу к сети `remnawave-network` (`external: true`, создаёт панель) и обращается к панели по `http://remnawave:3000`; для отдельного сервера тот же compose с `external: false` и публичным адресом панели. Шаблон один: признак «панель на этом же сервере» (`local_roles.panel`, поле контекста ядра) выбирает `external: true` и `REMNAWAVE_PANEL_URL=http://remnawave:3000` либо собственную сеть и `endpoints["remnawave.api"]` (`https://<домен панели>`). `network_mode: host` не нужен: 127.0.0.1 из контейнера в bridge-сети был бы самим контейнером, а страница слушает 3010 без привязки к loopback (порт 3010 опубликован как `127.0.0.1:3010:3010`, R3). Общую сеть `orbit` из R2 ядро пока не создаёт; используется официальная `remnawave-network`, поэтому порядок «панель, затем страница» обязателен (ядро упорядочивает по `requires: remnawave.api`).

Сайты панели (`expose: 3000`) и страницы (`expose: 3010`) отдаются ingress-nginx как общие сайты `kind: http` с заголовками `X-Forwarded-*` (общий набор ingress-nginx покрывает `X-Forwarded-For`, `-Proto`, `-Host`, `-Port`, `Upgrade`, `Connection`). Открытое: `http2 on`, OCSP stapling и `reuseport` из docs.rw в ingress-nginx пока не включены (см. его README), `proxy_send_timeout`/`proxy_read_timeout 60s` для страницы не заданы отдельно.

## Хуки

Один исполняемый файл на хук, роль берётся из входа; `node <файл>`, JSON на stdin и stdout. Общий клиент: `hooks/lib/panel.ts`, логика: `hooks/lib/handlers.ts`.

- Адрес панели: кандидаты по порядку, первый ответивший на `GET /api/auth/status`: адрес по R2 из контекста (на том же сервере `http://127.0.0.1:3000`, Orbit в host-сети) и `https://<домен панели>` (TLS: `NODE_EXTRA_CA_CERTS` окружения Orbit, оно передаётся хукам).
- Все запросы идут с `X-Forwarded-For: 127.0.0.1` и `X-Forwarded-Proto: https`. JWT администратора: с `x-remnawave-client-type: browser`. Секреты в stderr и сообщения не попадают; профили конфигурации читаются без тела (`config` содержит ключи Reality), для inbound берутся только uuid; `redactInbound` оставлена для любого вывода сырого inbound.
- Сетевой сбой, таймаут или 502/503/504 после запроса на запись: код выхода 10. Определённый отказ панели: `status: fail`, код 0.

| Хук / роль | Что делает |
|---|---|
| install / panel | выдаёт недостающие `APP_SECRET`, `METRICS_PASS`, `WEBHOOK_SECRET_HEADER`, `POSTGRES_PASSWORD`, `ADMIN_PASSWORD`; существующие не трогает |
| wire / panel | ждёт панель (до 45 с); если токен Orbit действителен, ничего не делает; иначе `POST /api/auth/register` (пока нет администраторов) или `POST /api/auth/login`, затем `POST /api/tokens` с явными `scopes` и `expiresInDays` (`token_days`) |
| grant / panel | CR-22: выдаёт токен потребителю возможности `remnawave.api`: вход администратора по `ADMIN_PASSWORD`, `POST /api/tokens` с `scopes` из `requires[].scopes` потребителя (пустой список: fail) и `expiresInDays` (`token_days`); имя `orbit-<модуль>-<роль>`, при длине больше 30 знаков обрезается с хешем-хвостом (лимит панели). Перевыпуск (CR-48, `grant_rotation`): к имени всегда добавляется id выпуска; прежние удаляются только по uuid из `grant.revoke`. Значение возвращается ядру в `secret` и сохраняется в Variable потребителя |
| health / panel | панель отвечает, токен действителен (`GET /api/system/metadata`) |
| install / node | `GET /api/keygen` → `SECRET_KEY` (если ещё нет) |
| wire / node | поиск ноды по имени, затем по адресу; нет: `POST /api/nodes` с `port`, профилем и inbound профиля; есть: `PATCH /api/nodes` только изменённых полей |
| health / node | ждёт `isConnected` до 45 с; нет в панели: fail; отключена в панели: degraded |
| remove / node | `DELETE /api/nodes/<uuid>`; панель недоступна: degraded с просьбой удалить вручную; данные сервера не трогает |
| options / node | профили панели → `{config_profile: [{const: uuid, title: name}]}` (формат `oneOf` JSON Schema; консоль пока его не использует) |
| install / subscription-page | токен страницы от имени администратора, scopes `subscriptions:read`, `subscription-page-configs:read`, `system:read` |
| wire / subscription-page | пользователь `monitor` (`expireAt` 2999-12-31, `hwidDeviceLimit: 0`); если в панели есть сквад `orbit-monitor`, пользователь добавляется в него, иначе degraded с инструкцией |
| health / subscription-page | `monitor` ACTIVE; подписка `/<префикс>/<shortUuid>/json` с User-Agent `Xray-core/26.11.9`: сначала `http://127.0.0.1:3010`, затем публичный адрес; 200 мало: нужен хотя бы один адрес не `0.0.0.0` (заглушка стенда). Заглушки без единой подключённой ноды в панели: degraded (CR-53). Не удалось получить: degraded |

| checks / panel | CR-28 п. 5, 6; только чтение API панели, вызывается один раз на панель (другие роли: пустой результат). `probe_targets`: по связи подписка monitor `https://<домен подписки>/<префикс>/<shortUuid>/json`, адрес сервера `from`, `expected_exit_ip`. Сигналы: `panel.api`; `node.<сервер>` (подключена ли нода; отключена администратором: ok с пометкой); `c3.<связь>.monitor` и `c3.<связь>.service-user` (ACTIVE, срок `expireAt`, лимит трафика); `c3.<связь>.credentials` (vlessUuid служебного пользователя равен id в vless outbound профиля ноды-входа, плоская форма и `vnext`; для hysteria2 равен `streamSettings.hysteriaSettings.auth` в hysteria outbound: панель кладёт vlessUuid в auth inbound, проверено на стенде M5 по подписке `/json` служебного пользователя; без `service_user` не выдаётся). Панель недоступна или токен отклонён: один сигнал `panel.api` fail, целей пробы нет |
| options / panel | дополнительно `service_user`: имена пользователей панели для поля `links[].service_user` |

Не реализовано: хуки `upgrade_pre`, `upgrade_post` в манифесте нет. Обновление панели, ноды и страницы выполняет ядро обычной процедурой (копия, выкатка, health, откат), см. ТЗ, раздел 13.

## Мониторинг

Файлы `templates/checks/*.yaml.hbs` (поле `checks` роли) рендерит ядро в тех же данных, что и шаблоны стека, плюс `firewall_ports` (порты `from: any` из хука firewall и статических правил роли). Результат: YAML-список `{id, object, depends, title, endpoint}` без `alerts` (пороги добавляет ядро).

- panel: HTTPS домена панели, `[STATUS] < 500` и `[CERTIFICATE_EXPIRATION] > 168h`; subscription-page: `tls://` домена подписки, `[CONNECTED] == true` и `[CERTIFICATE_EXPIRATION] > 168h`. HTTP-проверки без секрета нет: subscription-page 8.0.1 рвёт соединение на любом пути без действующего shortUuid, а `/internal/health` отвечает только изнутри контейнера (стенд M5). Проверка `tls://` видит ingress и сертификат; падение контейнера подписки ловит Komodo (StackStateChange стека), содержимое подписки проверяет C2. Healthcheck в compose-шаблоне подписки нет.
- node: TCP на публичные tcp-порты inbound (UDP не проверяется).
- Хук checks и сигналы: таблица хуков выше. Формы `GET /api/users?start&size` и `userTraffic` в ответе by-username подтверждены на стенде (M5, R4). Не проверено: код ответа корня панели и домена подписки через nginx, подписка без Subscription Page (цели пробы не строятся).
- Цели пробы `probe_targets[]` несут `depends`: объект панели (C2 берёт подписку из панели) и стеки нод входа и выхода, ядро добавляет их к проверкам связи. Сверка `vlessUuid` идёт для vless и hysteria2 (см. строку `checks / panel`); IP сравниваются нормализованно, а если адрес с одной стороны задан доменом, сверка не выполняется (сигнал ok с пояснением). Если панель не вернула `userTraffic`, лимит трафика не проверяется, об этом сказано в сообщении C3. Сбой списка пользователей даёт в options `degraded` с пустым `service_user`, `config_profile` остаётся.
- Ядру нужен адрес сервера `from` и выхода связи: он берётся из `context.server_addresses`.

## Вызовы API панели и что не проверено на стенде

Проверено на стенде M0 (фаза D) или принято по контракту; «не проверено» значит, что форма взята из исходников и контракта 3.4.21 и не прогонялась именно этим кодом.

| Метод и путь | Заголовки | Статус |
|---|---|---|
| `GET /api/auth/status` | X-Forwarded-* | поле `isRegisterAllowed` подтверждено; остальная форма ответа не проверена |
| `POST /api/auth/register`, `POST /api/auth/login` `{username, password}` | X-Forwarded-* | эндпоинты и `accessToken` подтверждены (С-П3-1); имена полей тела не зафиксированы: не проверено |
| `POST /api/tokens` `{name, scopes, expiresInDays}` | + `x-remnawave-client-type: browser`, Bearer JWT | подтверждено (С-П3-1, С-П3-2) |
| `GET /api/system/metadata` | Bearer токен | путь и scope `system:read` подтверждены косвенно (падение страницы без scope, С-П3-10); как проверка токена не проверено |
| `GET /api/keygen` | Bearer токен | подтверждено (С-П3-5) |
| `GET /api/config-profiles`, `GET /api/config-profiles/inbounds` | Bearer токен | inbounds подтверждено (С-П3-4); `GET /api/config-profiles` и поля `configProfiles[].name`: не проверено (контракт 3.4.21) |
| `GET /api/nodes`, `POST /api/nodes` `{name, address, port, configProfile}` | Bearer токен | создание подтверждено (С-П3-6); форма списка и поля `isConnected`, `port`, `configProfile.activeConfigProfileUuid` в списке: не проверено |
| `PATCH /api/nodes` `{uuid, port}` | Bearer токен | подтверждено для `port` (С-П3-6); для `name`, `address`, `configProfile`: не проверено |
| `DELETE /api/nodes/<uuid>` | Bearer токен | не проверено |
| `GET /api/users/by-username/<имя>`, `POST /api/users` | Bearer токен | подтверждено (С-П3-7, С-П3-8) |
| `PATCH /api/users` `{username, activeInternalSquads}` | Bearer токен | токеном Orbit не проверено; тем же запросом администратора подтверждено |
| `GET /api/internal-squads` | Bearer токен | не проверено (scope `internal-squads:read` в наборе стенда) |
| подписка `/<префикс>/<shortUuid>/json` страницы | User-Agent клиента | подтверждено (С-П3-9, С-П3-10); структура Xray JSON разбирается обходом любых вложенных `address`: не проверено на живом ответе |

Scopes токена Orbit: `nodes:*`, `keygen:read`, `config-profiles:read`, `users:*`, `subscriptions:read`, `system:read`, `internal-squads:read`, `hosts:read` (набор стенда, С-П3-2).

## Открытые вопросы

1. **Порядок ingress и хуки на удалённом сервере панели.** Ядро ставит ingress после ролей с `expose`; `wire` и `health` панели на первом применении ходят на loopback (контроллер на одном сервере с панелью) либо на публичный домен, а сайта в ingress ещё нет. Если панель на отдельном от контроллера сервере, первое применение не сможет к ней обратиться. Нужно решение ядра (ingress раньше хуков или общий сетевой путь к панели).
2. **Таймаут хука.** Закрыт: манифест задаёт `hooks_timeout_s: 300` (по умолчанию ядра 60 с); ожидания 45 с хуков укладываются.
3. **Уведомления панели.** `panel_notifications: true` выставляет `IS_TELEGRAM_NOTIFICATIONS_ENABLED=true` и `TELEGRAM_BOT_TOKEN=[[REMNAWAVE_TELEGRAM_BOT_TOKEN]]` (собственный секрет модуля: поле `telegram_bot_token` схемы с `writeOnly`, обязательно при `panel_notifications`; ядро кладёт значение в Variable при сохранении формы, install её не создаёт; секрет ядра `ORBIT_TELEGRAM_BOT_TOKEN` модуль не использует). Чаты (`TELEGRAM_NOTIFY_NODES`) в топологии не хранятся для модулей, значит сообщений не будет. Не проверено: нужны ли чаты и поведение при отсутствии Variable. Отдельной настройки через API в 3.4.11 не найдено.
4. **Сквад `orbit-monitor`.** Orbit не создаёт сквад: токен без `internal-squads:write`, а выбор inbound за администратором. Если сквад создан позже пользователя `monitor`, ближайшее применение, в котором есть `wire` страницы подписки, добавит `monitor` в него; прочие сквады пользователя остаются. До создания сквада `wire` страницы отвечает degraded при создании `monitor` (для уже существующего: ok), а health: подписка с заглушками.
5. **Токены Orbit.** Старые токены (`GET`/`DELETE /api/tokens`) не отзываются; новый получает имя с временной меткой. Политика пароля администратора панели не найдена (генерируется 32 знака трёх классов).
6. **Повторная сверка на стенде:** запуск 3.4.11 с `.env` из шаблона (в том числе без `JWT_*`, `[[…]]` внутри `DATABASE_URL`), проверка `PATCH /api/nodes` по `name`/`address`/`configProfile`, переход страницы на `remnawave-network` (`external: true`), `NET_ADMIN` на ноде, digest-ссылка по индексу multi-arch на ВМ без AVX.
7. **ingress-nginx:** специфичных для Remnawave заголовков помимо общего набора не потребовалось; `http2 on`, OCSP stapling и таймауты 60 с страницы из docs.rw перенести в ingress, когда они будут проверены (его модуль не менялся).
8. **Защита панели** (TinyAuth, Caddy security, `CADDY_AUTH_API_TOKEN`) не входит в M2.

## Бэкап и восстановление (ADR 0007)

Официальной инструкции бэкапа у Remnawave нет, это решение Orbit (манифест, роль `panel`, раздел `backup`):
- БД: `pg_dump -Fc` из контейнера `remnawave-db` (БД и пользователь `postgres`), восстановление заменяет базу целиком (`modules/backup/README.md`). Проверка копии: таблицы `users` и `nodes` непусты, последняя ревизия из `_prisma_migrations`.
- Файл `.env` (в нём `APP_SECRET`, которым подписываются токены API; без него токены и подписки после переноса недействительны).
- Valkey (`remnawave-redis`) не бэкапится: данные на диск не сохраняются.
- `migrates_on_start: true`: Prisma мигрирует БД при старте панели, пути отката нет; откат образа возможен только с восстановлением БД из копии `pre_update`.
- `node` и `subscription-page` состояния не хранят.

Отклонения (записаны здесь, как требует ТЗ 5): официальной инструкции бэкапа у Remnawave нет, поэтому БД снимается своим `pg_dump -Fc` (не `pg_dumpall`: лишние роли и базы), а не по инструкции проекта. Valkey не бэкапится: данные на диск не сохраняются.

Что значит `migrates_on_start: true` для отката. Панель мигрирует БД (Prisma) при старте, пути отката нет (ADR 0007). На стенде S5 миграции версий 3.4.10 и 3.4.11 совпали, поэтому поведение старого образа панели на новой схеме не наблюдалось и не подтверждено. Откат образа панели считается возможным только с восстановлением БД. При сбое обновления панели Orbit не откатывает роль сам: окно обслуживания остаётся открытым, предлагается одно опасное действие «прежний digest и восстановление копии pre_update» с подтверждением.

## Секреты на контроллере для обновления в фоне (CR-30)

Автообновление идёт от служебного пользователя Komodo, который видит секретные Variables маской. Поэтому при применении плана администратором Orbit кладёт в каталог секретов контроллера (`roles/<сервер>.<модуль>.<роль>.json`, права 600) секреты из `update_secrets` роли, нужные хукам wire и health: panel: `ADMIN_PASSWORD` (вход при перевыпуске токена Orbit) и `API_TOKEN`; node и subscription-page: `API_TOKEN` (запросы к панели). Без файла автообновление отказывается до любых изменений.

## Обнаружение существующей установки (ADR 0008)

Признаки лежат в `detect` манифеста, разбор в `hooks/discover.ts`. Роль узнаётся по образу главного контейнера (панель ещё по метке `org.opencontainers.image.source`), а не по каталогу, имени проекта или контейнера. Читаются значения только `__RW_METADATA_VERSION`, `POSTGRES_USER`, `POSTGRES_DB`, `NODE_PORT`.

- Версия: переменная образа панели, метка, тег, совпадение digest с `images.lock`; иначе «неизвестно».
- «Частично»: в проекте панели нет PostgreSQL (внешняя БД), их несколько, данные БД не на именованном томе или в проекте несколько ролей.
- Нода и Subscription Page распознаются на любом сервере, панель рядом не нужна.

Хук `adopt` только читает API панели. Роль panel: проверяет токен и права `system:read`, `nodes:read`, `config-profiles:read`, `users:read`, недостающие называет, сопоставляет ноды панели с серверами Orbit по адресу и перечисляет профили и хосты (хосты только при праве `hosts:read`). Токен администратор вводит в мастере принятия (`detect.secret`). Роль node: ищет свою ноду в панели, не нашла: degraded, принятие продолжается.

## Принятие существующей установки (ADR 0008)

Распознавание (признаки и исходы «распознано / частично / не распознано»: см. «Обнаружение» выше). Проект с панелью, у которой внешняя БД или несколько баз, доступен только на «Наблюдении». Ноду и Subscription Page можно принять без панели рядом.

**Что нужно для принятия панели.** API-токен, который администратор создаёт в панели (раздел API-токены) с правами `system:read`, `nodes:read`, `config-profiles:read`, `users:read`; для списка хостов добавляется `hosts:read`. Хук `adopt` проверяет права до создания ресурсов и называет недостающие; без `hosts:read` хосты не показываются, принятие идёт дальше. Токен вводится в мастере, Orbit его не показывает и кладёт в Variable Komodo `REMNAWAVE_API_TOKEN`. Хук `adopt` в панель ничего не пишет.

**«Наблюдение».** Orbit не меняет ни файлы, ни контейнеры: план не содержит записи файлов, деплоя, `install`, `grant` и `wire`. В панели Orbit ничего не создаёт, в том числе пользователя `monitor` (часть проверок показывается как «не проверяется»). Видны обнаружение, версия, риски (плавающие теги, порты Docker в обход UFW) и «доступно обновление».

**«Управление».** Доступно закрепление версии, параметры `.env`, обновление, откат и восстановление из копии. Уровень переводится только на полностью распознанный проект.

**Закрепление версии.** Закрепляется уже работающий digest: Orbit пишет `docker-compose.override.yml` с `image: <образ>:<тег>@<digest>` и `build: !reset null`, файл добавляется в `file_paths` стека. Исходные compose-файлы не меняются. Если файл `docker-compose.override.yml` (или любой другой override, который compose подхватывает сам) создан не Orbit, закрепление недоступно: Orbit показывает фрагмент для своего файла. Свой файл Orbit узнаёт по содержимому, кроме версии. Перед закреплением делается копия; пересоздаётся контейнер роли (стенд M7: панель, нода, подписка).

**Параметры `.env`** (только объявленные в `module.yaml`, `detect.roles.<роль>.env`):

| Роль | Параметр | Примечание |
|---|---|---|
| panel | `IS_TELEGRAM_NOTIFICATIONS_ENABLED` | `true` или `false` |
| panel | `TELEGRAM_BOT_TOKEN` | секрет: в Variable, в плане только имя |
| subscription-page | `TRUST_PROXY` | |
| node | нет | параметров для правки нет |

Домены, `BOT_TOKEN` и `BOT_RUN_MODE` не меняются: их смена затрагивает ingress и webhook. `CUSTOM_SUB_PREFIX` тоже не меняется (тот же путь должен стоять в `SUB_PUBLIC_DOMAIN`). Правка делается на сервере построчно, остальные строки и комментарии сохраняются. Затем проект деплоится и контейнер проверяется на новые значения. Изменение `.env` пересоздаёт контейнеры, которые его читают: в официальном compose панели это и `remnawave-db`, план их называет. Версия образа при этом не меняется. Отказ, если параметр задан дважды, значение в несколько строк, кавычка не закрыта, `.env` это ссылка, или версия на сервере расходится с закреплением (сначала закрепите её заново).

**Адреса контейнеров.** Docker после пересоздания может выдать контейнерам другие внутренние адреса. Orbit запускает сменившие адрес контейнеры по порядку прежних адресов; если адрес всё же изменился, итог советует перезагрузить nginx или Caddy, если они стоят в контейнере (стенд M7: после правки `.env` панель отвечала 200 без перезагрузки nginx).

**Снятие с управления.** Стек сначала отвязывается от сервера, и только затем удаляется в Komodo, иначе Komodo остановил бы контейнеры. Удаляются стек Komodo, записи и секреты Orbit этого проекта (секреты модуля, если его ролей в топологии больше нет). Остаются контейнеры, данные, файлы, `docker-compose.override.yml`, правила UFW и копии бэкапов. Токен панели Orbit не отзывает: отзовите его в панели сами. Панель не снимается, пока от неё зависят ноды или страница подписки (стенд M7).

**Мониторинг.** Для панели: HTTPS домена, статус ниже 500 и срок сертификата; для страницы подписки: `tls://` домена и срок сертификата; для ноды: TCP на её порты. Сигналы C2 и C3 панели требуют пользователя `monitor`. Без него сигнал «не проверяется» с причиной, инцидента нет. Подробности в [мониторинге](../monitoring-gatus/README.md#принятые-установки-adr-0008).

**Не проверено.** Зелёные HTTPS-проверки с публичным сертификатом (на стенде сертификаты подписаны своим УЦ), внешняя БД, Docker с бэкендом nftables.
