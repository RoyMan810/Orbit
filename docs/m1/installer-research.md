# M1, T0: факты для установщика контроллера

Дата: 13.12.2026. Источники читались через WebFetch (краткие пересказы инструмента, дословные цитаты ограничены). Всё, что не прочитано в источнике, помечено «не подтверждено». Файлы Komodo взяты из тега `v2.3.4` (`raw.githubusercontent.com/moghtech/komodo/v2.3.4/...`).

## Вывод

| Пункт | Статус |
| --- | --- |
| 1. compose и compose.env Komodo 2.3.4 | подтверждено (теги postgres/ferretdb в файле не указаны, их закрепляем сами) |
| 2. Первый администратор | подтверждено по коду; закрытие регистрации и путь `SignUpLocalUser` частично |
| 3. Periphery на хосте Core | подтверждено: сервис `periphery` в том же официальном compose |
| 4. Docker Engine | подтверждено |
| 5. Gatus | подтверждено |
| 6. nginx | подтверждено, кроме страницы Docker Hub про reload |
| 7. acme.sh | частично (нет `--register-account` в странице про Docker; нет wiki про nginx) |
| 8. Telegram sendMessage | подтверждено |

## 1. Komodo v2.3.4: ferretdb.compose.yaml и compose.env

Источники: https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/compose/ferretdb.compose.yaml, https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/compose/compose.env

Сервисы `ferretdb.compose.yaml`:

| Сервис | Образ | Порты | Тома | Окружение | depends_on |
| --- | --- | --- | --- | --- | --- |
| postgres | `ghcr.io/ferretdb/postgres-documentdb` (тега нет) | нет (`5432:5432` закомментирован) | `postgres-data:/var/lib/postgresql/data` | `POSTGRES_USER=${KOMODO_DATABASE_USERNAME}`, `POSTGRES_PASSWORD=${KOMODO_DATABASE_PASSWORD}`, `POSTGRES_DB=postgres` | нет |
| ferretdb | `ghcr.io/ferretdb/ferretdb` (тега нет) | нет (`27017:27017` закомментирован) | `ferretdb-state:/state` | `FERRETDB_POSTGRESQL_URL=postgres://${KOMODO_DATABASE_USERNAME}:${KOMODO_DATABASE_PASSWORD}@postgres:5432/postgres` | postgres |
| core | `ghcr.io/moghtech/komodo-core:${COMPOSE_KOMODO_IMAGE_TAG:-2}` | `9120:9120` | `keys:/config/keys`, `${COMPOSE_KOMODO_BACKUPS_PATH}:/backups` | `env_file ./compose.env`; `KOMODO_DATABASE_ADDRESS=ferretdb:27017` | ferretdb |
| periphery | `ghcr.io/moghtech/komodo-periphery:${COMPOSE_KOMODO_IMAGE_TAG:-2}` | нет | `keys:/config/keys`, `/var/run/docker.sock:/var/run/docker.sock`, `/proc:/proc`, `${PERIPHERY_ROOT_DIRECTORY:-/etc/komodo}:${PERIPHERY_ROOT_DIRECTORY:-/etc/komodo}` | `env_file ./compose.env` | core |

Прочее: тома `postgres-data`, `ferretdb-state`, `keys`; у core и periphery `init: true`; у postgres и ferretdb метка `komodo.skip`; у всех `restart: unless-stopped`; в файле комментарий «Pin to a specific version» для postgres и ferretdb, но тегов нет. Healthcheck у postgres нет (подтверждает находку M0: гонка при первом старте, ТЗ 16.1). На стенде M0 использованы `postgres-documentdb:17-0.107.0-ferretdb-2.7.0` и `ferretdb:2.7.0` (docs/m0/stand-results.md, С-П7-3).

Переменные `compose.env` (значение в файле; назначение по комментариям файла):

| Переменная | Значение в файле | Назначение |
| --- | --- | --- |
| `COMPOSE_KOMODO_IMAGE_TAG` | `"2"` | тег образов core и periphery; нам нужен `2.3.4` |
| `COMPOSE_KOMODO_BACKUPS_PATH` | `/etc/komodo/backups` | путь на хосте для бэкапов БД |
| `KOMODO_DATABASE_USERNAME` / `_PASSWORD` | `admin` / `admin` | доступ к БД; заменить случайными |
| `TZ` | `Etc/UTC` | часовой пояс расписаний |
| `KOMODO_HOST` | `https://example.komodo.com` | базовый URL Komodo; комментарий: «Used for Oauth / Webhook url suggestion.» В ТЗ 17 это же имя задаёт домен cookie `id` |
| `KOMODO_TITLE` | `Komodo` | заголовок вкладки |
| `KOMODO_PERIPHERY_PUBLIC_KEY` | `file:/config/keys/periphery.pub` | «Allow Periphery to connect via generated public key» |
| `KOMODO_LOCAL_AUTH` | `true` | вход по логину и паролю |
| `KOMODO_INIT_ADMIN_USERNAME` | `admin` | первый админ при первом запуске; комментарий: закомментировать, чтобы создавать первого пользователя кнопкой регистрации |
| `KOMODO_INIT_ADMIN_PASSWORD` | `changeme` | пароль первого админа |
| `KOMODO_FIRST_SERVER_NAME` | `Local` | имя первого сервера, «Usually the system hostname is good.» |
| `KOMODO_DISABLE_CONFIRM_DIALOG` | `false` | |
| `KOMODO_DISABLE_INIT_RESOURCES` | `false` | не создавать процедуры по умолчанию |
| `KOMODO_WEBHOOK_SECRET` | `a_random_secret` | секрет вебхуков (есть вариант `_FILE`) |
| `KOMODO_JWT_SECRET` | `a_random_jwt_secret` | «Used to generate jwt. Alt: KOMODO_JWT_SECRET_FILE». Если не задан, при каждом старте генерируется случайный (core.config.toml: «Optionally provide a specific jwt secret», пусто = случайный). M0 С-П2-5: при заданном секрете JWT переживает перезапуск |
| `KOMODO_JWT_TTL` | `"1-day"` | срок жизни JWT: 1-hr, 12-hr, 1-day, 3-day, 1-wk, 2-wk (core.config.toml: `jwt_ttl`, по умолчанию 1-day) |
| `KOMODO_MONITORING_INTERVAL` | `"15-sec"` | опрос серверов |
| `KOMODO_RESOURCE_POLL_INTERVAL` | `"1-hr"` | опрос ресурсов |
| `KOMODO_DISABLE_USER_REGISTRATION` | `false` | «disables new user signups» |
| `KOMODO_ENABLE_NEW_USERS` | `false` | новые пользователи включаются автоматически (иначе их включает админ) |
| `KOMODO_DISABLE_NON_ADMIN_CREATE` | `false` | не-админы не создают ресурсы |
| `KOMODO_TRANSPARENT_MODE` | `false` | все читают все ресурсы |
| `KOMODO_OIDC_*`, `KOMODO_GITHUB_OAUTH_*`, `KOMODO_GOOGLE_OAUTH_*`, `KOMODO_AWS_*` | выключено/пусто | внешние входы и AWS, не нужны |
| `KOMODO_LOGGING_PRETTY`, `KOMODO_PRETTY_STARTUP_CONFIG` | `false` | |
| `PERIPHERY_CORE_ADDRESS` | `ws://core:9120` | «Point Periphery to Core for connection» |
| `PERIPHERY_CONNECT_AS` | `${KOMODO_FIRST_SERVER_NAME}` | «Use the same name as KOMODO_FIRST_SERVER_NAME to connect» |
| `PERIPHERY_CORE_PUBLIC_KEYS` | `file:/config/keys/core.pub` | публичный ключ Core |
| `PERIPHERY_ROOT_DIRECTORY` | `/etc/komodo` | корень Periphery; стеки и репозитории обязаны лежать внутри (путь внутри и снаружи контейнера совпадает) |
| `PERIPHERY_DISABLE_TERMINALS`, `PERIPHERY_DISABLE_CONTAINER_TERMINALS` | `false` | терминалы и exec включены по умолчанию (решение по безопасности: ТЗ) |
| `PERIPHERY_INCLUDE_DISK_MOUNTS` | `/etc/hostname` | учёт дисков |

Отдельно по запрошенным переменным:
- `KOMODO_HOST`: URL в браузере, обязателен (core.config.toml: «This should be the url used to access Komodo in browser, potentially behind DNS.»).
- `KOMODO_JWT_SECRET`, `KOMODO_JWT_TTL`: см. таблицу.
- Локальная аутентификация: `KOMODO_LOCAL_AUTH=true` (в `core.config.toml` по умолчанию `false`, в `compose.env` `true`).
- Отключение регистрации: `KOMODO_DISABLE_USER_REGISTRATION=true`.

Установка по документации (https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/docsite/docs/setup/ferretdb.mdx): скачать оба файла в каталог `komodo`, править `compose.env`, затем `docker compose -p komodo -f komodo/ferretdb.compose.yaml --env-file komodo/compose.env up -d`. Внимание: в документации URL ведут на ветку `main`, для воспроизводимости брать из тега `v2.3.4` (так сделано на стенде M0).

Отклонения Orbit (вынужденные, записать): теги postgres/ferretdb по digest; healthcheck у postgres и `depends_on: condition: service_healthy`; `127.0.0.1:9120:9120` вместо `9120:9120` (R3, M0 строка 367); случайные секреты; `KOMODO_HOST`; имя первого сервера.

Не подтверждено: актуальный Core. На странице релизов (https://github.com/moghtech/komodo/releases) последний релиз v2.4.0 от 11 декабря, следующий v2.3.4 от 22 октября. Чем 2.4.0 отличается, не проверялось (ADR 0002 закрепляет 2.3.4).

## 2. Первый администратор Komodo 2.3.4

Подтверждено по коду `bin/core/src/startup.rs` (тег v2.3.4; https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/bin/core/src/startup.rs):
- Есть переменные инициализации `KOMODO_INIT_ADMIN_USERNAME` и `KOMODO_INIT_ADMIN_PASSWORD` (в `core.config.toml`: `init_admin_username`: «Initialize the first admin user when starting up Komodo for the first time.», `init_admin_password`: «Set password for first admin user», по умолчанию `changeme`). Источник: https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/config/core.config.toml.
- Функция `ensure_init_user_and_resources()` срабатывает только если коллекция пользователей пуста (`let Ok((None, procedures, tags)) = tokio::try_join!(...)`). Если пользователь `init_admin_username` задан, вызывается `sign_up_local_user(&KomodoAuthImpl, username, &config.init_admin_password)`. Если пользователи уже есть, ничего не делается: пароль существующего не меняется. При ошибке регистрации Core логирует её и выходит, не создавая процедуры и теги.
- Первый пользователь становится админом: `bin/core/src/auth/mod.rs`, `sign_up_local_user`: «The first user becomes admin and super admin», `enabled: no_users_exist || core_config().enable_new_users`. Источник: https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/bin/core/src/auth/mod.rs. Значит, и при ручной регистрации первый зарегистрировавшийся становится админом.
- Пароль после создания не читается (в БД bcrypt, M0 С-П7-5).

Способ для установщика: записать в `compose.env` случайные `KOMODO_INIT_ADMIN_USERNAME` и `KOMODO_INIT_ADMIN_PASSWORD` (служебная учётная запись). Orbit входит ею через `POST /auth/login/LoginLocalUser` (путь подтверждён на стенде, С-П7-3). Но по ТЗ 16.1 мастер создаёт учётную запись администратора с 2FA: тогда либо мастер создаёт второго админа, либо первым админом остаётся запись установщика. Решение за заказчиком (см. «Что это меняет»).

Создание пользователя через API от имени админа:
- `CreateLocalUser`: «Admin only. Creates a local user. Returns a `User`.» Поля `username`, `password`. Источник: https://docs.rs/komodo_client/2.3.4/komodo_client/api/write/struct.CreateLocalUser.html. Вызов по схеме `/write/<Request>` с телом `{"type":"CreateLocalUser","params":{"username":...,"password":...}}`: форма пути и тела подтверждена на стенде для `/write/CreateStack` (С-П7-3), для `CreateLocalUser` не проверялась.
- `UpdateUserAdmin` (Super Admin; «Sets whether a user is an admin», выдача админа по токену входа требует недавнего входа, `reauthentication_window_seconds`), `UpdateUserBasePermissions` (поля `user_id`, `enabled`, `create_servers`, `create_builds`), `CreateServiceUser`, `CreateApiKeyForServiceUser`, `CreateOnboardingKey`. Источник: https://docs.rs/komodo_client/2.3.4/komodo_client/api/write/index.html. Состояние `enabled` у пользователя, созданного через `CreateLocalUser`, и его админство по умолчанию не подтверждены, нужна проверка на стенде.

Самостоятельная регистрация: запрос `SignUpLocalUser {username, password}` («Sign up a new local user account.»), находится в модуле `login` (https://docs.rs/komodo_client/2.3.4/komodo_client/api/auth/login/index.html), ответ `JwtResponse`. Точный HTTP-путь на странице не указан; по аналогии с `LoginLocalUser` это `/auth/login/SignUpLocalUser`, но это вывод, не цитата: не подтверждено. (На странице `CreateLocalUser` упомянут `/auth/SignUpLocalUser`, то есть источники расходятся.)

Закрыть регистрацию: `KOMODO_DISABLE_USER_REGISTRATION=true` («disables new user signups»). Что регистрация закрывается и после создания первого админа, а `KOMODO_INIT_ADMIN_*` при этом всё равно работает (код startup.rs вызывает `sign_up_local_user` напрямую и не упоминает флаг; сама функция в крейте `mogh_auth_server`, который не читался): не подтверждено, проверять на стенде. Без этого флага новые регистрации создаются отключёнными (`KOMODO_ENABLE_NEW_USERS=false`), но запись в БД появляется; поэтому ставим `KOMODO_DISABLE_USER_REGISTRATION=true` сразу в первоначальный `compose.env`, если проверка на стенде покажет, что init-админ создаётся и так.

Лимит входа: 5 неудачных за ~15 с по IP (ТЗ 17, проверено M0).

## 3. Periphery на хосте самого Core

Официальный способ в 2.3.4: сервис `periphery` в том же `ferretdb.compose.yaml` (см. п. 1: образ `ghcr.io/moghtech/komodo-periphery:${COMPOSE_KOMODO_IMAGE_TAG:-2}`, `depends_on: core`, Docker-сокет, `/proc`, том `keys`, корень `/etc/komodo` с тем же путём внутри и снаружи). Подключение: `PERIPHERY_CORE_ADDRESS=ws://core:9120`, `PERIPHERY_CONNECT_AS=${KOMODO_FIRST_SERVER_NAME}`, `PERIPHERY_CORE_PUBLIC_KEYS=file:/config/keys/core.pub`; со стороны Core `KOMODO_PERIPHERY_PUBLIC_KEY=file:/config/keys/periphery.pub`. Сервер в Core при первом старте создаётся из `KOMODO_FIRST_SERVER_NAME` (startup.rs, `ensure_first_server_and_builder()`: только если задан `first_server_name` или `first_server_address` и серверов ещё нет; имя иначе `"Local"`; `enabled: Some(true)`, `public_key: None`; также создаётся Builder). Источники: https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/compose/compose.env, https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/bin/core/src/startup.rs. На стенде M0 именно так работал сервер `ctl` (`Ok`, С-П7-3).

Альтернатива для остальных серверов: `scripts/setup-periphery.py` (systemd). Опции из тега v2.3.4 (https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/scripts/setup-periphery.py): `--version`, `--user`, `--root-directory`, `--core-address`, `--connect-as`, `--onboarding-key`, `--force-service-file`, `--config-url`, `--binary-url`, `--core-public-keys`; юнит `/etc/systemd/system/periphery.service`, бинарник `/usr/local/bin/periphery`, конфиг `/etc/komodo/periphery.config.toml`; после запуска только печатает подсказку про `systemctl enable periphery`. Для самого контроллера не требуется: достаточно сервиса compose.

Следствие: на контроллере Periphery в контейнере с Docker-сокетом и root-доступом к `/proc`. Это то, что делает официальный compose; отклонений нет. Ссылка на docsite: страница `setup/connect-servers.mdx` описывает Periphery в контейнере через `periphery.compose.yaml`, но без сценария «на хосте Core» (не подтверждено, что есть отдельный документ).

## 4. Docker Engine

Ubuntu 24.04 (https://docs.docker.com/engine/install/ubuntu/), поддерживаются 24.04 LTS (Noble), 22.04, 26.04, 26.10, только 64-bit. Конфликтующие пакеты:

```bash
sudo apt remove $(dpkg --get-selections docker.io docker-compose docker-compose-v2 docker-doc docker-buildx podman-docker containerd runc | cut -f1)
```

Репозиторий:

```bash
sudo apt update
sudo apt install ca-certificates curl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF
sudo apt update
sudo apt install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

Debian 13 (https://docs.docker.com/engine/install/debian/): Trixie 13 (stable) и Bookworm 12 в списке. Те же команды, но `URIs: https://download.docker.com/linux/debian`, ключ `https://download.docker.com/linux/debian/gpg`, `Suites: $(. /etc/os-release && echo "$VERSION_CODENAME")`.

Закрепление версии: `apt list --all-versions docker-ce`, `VERSION_STRING=5:29.10.2-1~ubuntu.24.04~noble`, `apt install docker-ce=$VERSION_STRING docker-ce-cli=$VERSION_STRING containerd.io docker-buildx-plugin docker-compose-plugin` (пример из документации). Проверка: `sudo docker run hello-world`.

`get.docker.com` (https://github.com/docker/docker-install): `curl -fsSL https://get.docker.com -o get-docker.sh; sh get-docker.sh`. Цитата: «It is not recommended to depend on this script for deployment to production systems.» Для установщика брать apt-репозиторий.

На стенде M0 стояло Docker 28.5.2 и Compose 5.8.1, пакеты `docker-ce`/`docker-ce-cli` под `apt-mark hold` (stand-results, «Подготовка»). Документация требует отдельного решения: держать hold или нет, в ней его нет.

## 5. Gatus

Источники: https://raw.githubusercontent.com/TwiN/gatus/master/README.md, https://raw.githubusercontent.com/TwiN/gatus/master/Dockerfile (ветка master, не тег: версия не закреплена, не подтверждено для конкретного релиза).
- Образы: `ghcr.io/twin/gatus:stable` и `twinproduction/gatus:stable` (Docker Hub). README: `docker run -p 8080:8080 --name gatus ghcr.io/twin/gatus:stable`.
- Конфиг в контейнере: `/config/config.yaml` (README: `--mount type=bind,source="$(pwd)"/config.yaml,target=/config/config.yaml`; Dockerfile копирует конфиг по умолчанию в `./config/config.yaml`).
- Переменная пути: `GATUS_CONFIG_PATH` (Dockerfile: `GATUS_CONFIG_PATH=""`). README: файл ожидается в `config/config.yaml`; если путь указывает на каталог, объединяются все `*.yaml`/`*.yml` в нём и подкаталогах.
- Порт по умолчанию 8080 (`web.port`; Dockerfile `ENV PORT="8080"`, `EXPOSE ${PORT}`). Остальные ENV: `GATUS_LOG_LEVEL="INFO"`.
- Образ на `scratch`, без `USER` (root), `ENTRYPOINT ["/gatus"]`.
- R3: публикация `127.0.0.1:8080:8080` (на стенде так, stand-results 362).
- Не подтверждено: пример compose из `examples/`, полный фрагмент README про хранилище (SQLite) и номер конкретного релиза для закрепления по digest.

## 6. nginx

Источники: https://hub.docker.com/_/nginx, https://nginx.org/en/docs/control.html, https://nginx.org/en/docs/switches.html, https://nginx.org/en/download.html.
- Каталоги: основной конфиг `/etc/nginx/nginx.conf`; страница Docker Hub: bind-mount `-v /host/path/nginx.conf:/etc/nginx/nginx.conf:ro`; шаблоны из `/etc/nginx/templates` рендерятся в `/etc/nginx/conf.d`. Что `nginx.conf` образа подключает `conf.d/*.conf`: на прочитанной странице не сказано (известно по содержимому образа; проверить на стенде: `docker run --rm nginx:stable cat /etc/nginx/nginx.conf`).
- Проверка: `nginx -t`: «nginx checks the configuration for correct syntax, and then tries to open files referred in the configuration.» (https://nginx.org/en/docs/switches.html). В контейнере: `docker exec <name> nginx -t`.
- Перезагрузка: `nginx -s reload`: «reload configuration, start the new worker process with a new configuration, gracefully shut down old worker processes.» (switches). Описание процесса: главный процесс проверяет синтаксис, при ошибке откатывается и продолжает со старой конфигурацией; старые рабочие процессы обслуживают прежних клиентов до конца (https://nginx.org/en/docs/control.html). В контейнере: `docker exec <name> nginx -s reload` (это та же команда; страница Docker Hub про reload не говорит).
- Старые рабочие процессы держат WebSocket агентов (M0, С-N-3), в шаблоне задать `worker_shutdown_timeout`.
- Версия: stable nginx 1.30.9, mainline 1.31.11 (https://nginx.org/en/download.html); теги Docker Hub: `stable`, `1.30.9`, `1.30` (также `trixie`, alpine), mainline `1.31.11`, `latest`. На стенде `nginx:stable` = nginx/1.30.9 (stand-results 55). Закрепить по digest.
- Host-сеть: `network_mode: host` (M0, R3 на main и ctl).

## 7. acme.sh в контейнере

Источники: https://github.com/acmesh-official/acme.sh/wiki/Run-acme.sh-in-docker, https://raw.githubusercontent.com/acmesh-official/acme.sh/master/README.md, https://github.com/acmesh-official/acme.sh/wiki/Server, https://github.com/acmesh-official/acme.sh/wiki/Using-pre-hook-post-hook-renew-hook-reloadcmd.
- Образ: `ghcr.io/acmesh-official/acme.sh`.
- Демон: `docker run --rm -itd -v "$(pwd)/out":/acme.sh --net=host --name=acme.sh ghcr.io/acmesh-official/acme.sh daemon`; в compose: `command: daemon` и том `./out:/acme.sh`. Вики: демон «handles renewal cron automatically» (по пересказу), crontab создаётся в томе, если его нет.
- Состояние: том `/acme.sh` (вики: «LE_CONFIG_HOME (/acme.sh) is used as home for this Docker image»). Туда же ложатся ключи аккаунта и сертификаты.
- Команды во время работы демона: `docker exec acme.sh --issue -d example.com --standalone` (пример вики; формат «docker exec <имя> acme.sh ...» с именем бинарника в примере вики не показан, как именно образ принимает аргументы при `exec`, проверить на стенде).
- Webroot HTTP-01: `acme.sh --issue -d example.com -w /home/wwwroot/example.com`; README: webroot нужно писать, «You MUST have write access to this folder». Для Orbit webroot общий с nginx (ADR 0002): смонтировать каталог и в nginx (`location /.well-known/acme-challenge/`), и в acme.sh (путь в контейнере, не хостовый).
- Установка сертификата (README):

```bash
acme.sh --install-cert -d example.com \
--key-file       /path/to/keyfile/in/nginx/key.pem  \
--fullchain-file /path/to/fullchain/nginx/cert.pem \
--reloadcmd     "service nginx force-reload"
```

  README: «DO NOT use the certs files in ~/.acme.sh/ folder — they are for internal use only.» Для контейнера `--reloadcmd` должен быть другим (nginx в другом контейнере): это открытый вопрос ADR 0002 («Не решено»), в M1 не нужен.
- CA и регистрация: «For now, the default CA is `zerossl`» (вики Server). Let's Encrypt: `acme.sh --register-account --server letsencrypt -m myemail@example.com`, `acme.sh --issue --server letsencrypt -d example.com ...`; сменить по умолчанию: `acme.sh --set-default-ca --server letsencrypt`. Установщик обязан передавать `--server letsencrypt` явно (иначе ZeroSSL, которому нужен аккаунт с email).
- `reloadcmd` выполняется после установки и после автообновления из cron (вики hooks); что параметры `--install-cert` сохраняются для продления, прямо не сказано (по пересказу, не подтверждено; проверить на стенде, запустив `--renew --force`).
- Не подтверждено: точная форма вызова через `docker exec` с `--register-account`/`--install-cert` (страница Docker их не содержит); wiki «Deploy ssl certs to nginx» содержит «TODO»; закрепление по digest конкретного тега; наличие healthcheck.

## 8. Telegram Bot API, sendMessage

Источник: https://core.telegram.org/bots/api (раздел sendMessage).
- URL: `https://api.telegram.org/bot<token>/sendMessage` (общий формат `https://api.telegram.org/bot<token>/METHOD_NAME`), методы GET и POST; параметры в query string, `application/x-www-form-urlencoded`, `application/json` или `multipart/form-data`.
- Обязательные: `text` («Text of the message to be sent, 1-4096 characters after entities parsing»). `chat_id` в таблице отмечен «Optional» с пояснением «required unless the message is sent as an ephemeral reply to a callback query»: для тестового сообщения передавать всегда.
- Результат: `{"ok":true,"result":<Message>}`; «On success, the sent Message is returned.»
- Минимальный вызов: `POST https://api.telegram.org/bot<token>/sendMessage` с JSON `{"chat_id":<id>,"text":"Orbit: тест"}`.
- Не проверялось: лимиты частоты, коды ошибок (`401` неверный токен, `400` неверный чат): не читал.

## Что это меняет в ТЗ

1. 16.1: в compose добавляются healthcheck postgres и `condition: service_healthy` (уже записано), а также закрепление образов postgres/ferretdb (в официальном файле тегов нет) и `127.0.0.1:9120:9120`.
2. 16.1: первый админ создаётся переменными `KOMODO_INIT_ADMIN_*` при первом старте (в официальном compose.env они есть), отдельный вызов `SignUpLocalUser` не нужен. Нужен вопрос заказчику: учётная запись из мастера (с 2FA) создаётся как второй админ через `CreateLocalUser`+`UpdateUserAdmin` (последний требует Super Admin и недавнего входа) или первым админом остаётся запись установщика с 2FA. Это неоднозначность, самостоятельно не решаю.
3. Periphery контроллера: сервис compose, а не `setup-periphery.py`; значит, в ТЗ про «официальный скрипт» (16.1) оговорить, что скрипт только для удалённых серверов.
4. Версия: на 13.12.2026 вышел Komodo v2.4.0, установщик закрепляет 2.3.4; фиксировать в ADR как открытый вопрос.
5. acme.sh: явный `--server letsencrypt` (по умолчанию ZeroSSL) и регистрация аккаунта с email администратора.

## Запасной вариант (таблица 21.1 ТЗ)

Таблицу 21.1 в рамках задачи не читал (в задаче названы только разделы 5 и 16.1). Запасные пути по пунктам ниже сформулированы мной, не взяты из 21.1:
- если `KOMODO_INIT_ADMIN_*` не сработает: первая регистрация через `SignUpLocalUser` (первый становится админом по коду `sign_up_local_user`), затем `KOMODO_DISABLE_USER_REGISTRATION=true` и перезапуск Core;
- если Periphery в compose не подключится: `setup-periphery.py` с `--version v2.3.4 --config-url <тег> --core-address ... --connect-as ...` и `systemctl enable periphery` (путь проверен на стенде M0);
- get.docker.com вместо apt-репозитория только как аварийный вариант.

## Что проверить на стенде

1. Чистая VM Ubuntu 24.04 и Debian 13: apt-установка Docker по командам п. 4 (особенно `UBUNTU_CODENAME`/`VERSION_CODENAME` на Debian 13).
2. Core 2.3.4 с `KOMODO_INIT_ADMIN_*` и `KOMODO_DISABLE_USER_REGISTRATION=true` с самого начала: создаётся ли админ, `enabled`, `admin`, `super_admin`; работает ли вход `LoginLocalUser`.
3. Путь HTTP для `SignUpLocalUser` и тело/путь `CreateLocalUser` (`/write/CreateLocalUser`), состояние созданного пользователя (`enabled`/admin по умолчанию), `UpdateUserAdmin`.
4. Periphery в compose подключается к Core с `KOMODO_FIRST_SERVER_NAME` и ключами из тома `keys` (на стенде M0 так и было, но с именами `ctl` и заменёнными тегами).
5. Образ nginx: `nginx.conf` подключает `conf.d/*.conf`; `docker exec nginx nginx -t` и `-s reload` в host-сети.
6. acme.sh: форма вызова `docker exec` с `--register-account`, `--issue -w`, `--install-cert`; сохраняются ли параметры `--install-cert` для демона; где лежат файлы в томе. Для выпуска нужен публичный домен и порт 80 (ТЗ 10, приёмка A3, M2).
7. Gatus: образ `ghcr.io/twin/gatus` закрепить по digest, проверить чтение каталога через `GATUS_CONFIG_PATH`.
8. Telegram: реальный токен тестового бота (в репозиторий не класть), вызов `sendMessage`.
