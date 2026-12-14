# M2 / T1. Официальная установка Remnawave для modules/remnawave и ingress-nginx

Дата проверки: 14.12.2026. Исполнитель: researcher.

Метки: **[дословно]** текст получен загрузчиком как блок кода из первоисточника (загрузчик WebFetch пропускает файл через малую модель, поэтому перед переносом в шаблон сверить с оригиналом по diff). **[пересказ]** смысл, не текст. **[не найдено]** искал и не нашёл (это не опровержение).

Источники (все проверены 14.12.2026):
- docs.rw рендерится из `github.com/remnawave/panel/tree/main/docs/install/` (ветка main, **не версионирована** вместе с backend: документация относится к main, а не к тегу 3.4.11).
- `github.com/remnawave/backend` тег 3.4.11, `github.com/remnawave/node` тег 3.4.6, `github.com/remnawave/subscription-page` тег 8.0.1.
- Docker Hub API `https://hub.docker.com/v2/repositories/<repo>/tags?ordering=last_updated`.

## 1. Версии и digest

Новее закреплённых версий **нет** (GitHub releases/tags и Docker Hub на 14.12.2026):

| Компонент | В M0 | Последний стабильный | Digest (поле `digest` Docker Hub tags API, как в П12) | Дата образа |
|---|---|---|---|---|
| remnawave/backend | 3.4.11 | 3.4.11 (= `3` = `latest`) | `sha256:a5b9f81fe2cfacec1c41bd2bb43fa1a5980228b81aa2e744be4adffa3a00135b` | 2026-11-14 |
| remnawave/node | 3.4.6 | 3.4.6 (= `latest`) | `sha256:3d5fde656a36920f53c5c080f2dc821df8318f453803b07c4e5242752a549d69` | 2026-11-14 |
| remnawave/subscription-page | 8.0.1 | 8.0.1 (= `latest`) | `sha256:ba8445b1e0d1c170cf314686ef638b73cabf42a0c6217d027e6cb958ca161ca6` | 2026-10-22 |

Дополнительно (теги `dev` не использовать): backend `dev` `sha256:6579495c…` (2026-11-28), node `dev` `sha256:b2b7dd29…` (2026-12-06), subpage `dev` `sha256:01c7229f…` (2026-11-16).
Соседние: backend 3.4.10 `sha256:19efa782…`, node 3.4.5 `sha256:8f5a4170…`, subpage 8.0.0 `sha256:04e8d479…`.
Релизы GitHub: backend 3.4.11 от 2026-11-14T00:50:20Z («Fixes: Prevent pre-auth request body DoS»), node 3.4.6 от 2026-11-14T00:44:34Z. У subscription-page на GitHub релизов нет (API `releases` пуст), только теги: 8.0.1 = commit `9045728e6e197a2581c6da40f4f92b170a8bad53`.
Вспомогательные образы из compose 3.4.11: `postgres:18.4`, `valkey/valkey:9-alpine`; их digest в этом документе **не** собирался (не проверено).
Digest выше, вероятно, digest индекса (multi-arch), а не манифеста платформы: для `image: repo:tag@sha256:` это допустимо, но не проверено запросом `manifests` (`Docker-Content-Digest`, как в С-П12-2).

### Совместимость панели и ноды

- Документация (requirements.md, upgrading.md) совместимость версий **не описывает** [не найдено]; upgrading.md советует «сначала панель, потом ноды» [пересказ] и не говорит о закреплении версий. Команды обновления там без тега (`docker compose pull`).
- Форум (анонс «Remnawave Node v3.4.x», https://f.docs.rw/t/topic/639, первоисточник проекта): «Проще говоря, без включенной проверки разницы между 3.2.x и 3.4.x нет»; SNI-проверка mTLS (появилась в 3.3.x) в 3.4.x «по умолчанию отключена», включается `SNI_VERIFICATION=true # Default: false` на ноде. По пересказу поиска: матрица из релиза панели 3.3.0 (панель ≤3.2.3 с нодой 3.3.0 не работает; панель ≤3.2.3 с нодой ≤3.2.2 работает), а в панели 3.4.5 добавлен флаг `SERVICE_SNI_VERIFICATION` (в `.env.sample` 3.4.11: `SERVICE_SNI_VERIFICATION=true`). Панель 3.4.11 + нода 3.4.6 совпадают с работавшей на стенде парой. Явной таблицы «панель X требует ноду Y» не найдено. Дата поста в загрузчике разошлась (28.08 в теме, 14.11 в списке): датой не пользоваться.
- Subscription Page 8.0.x и панель: минимальная версия панели **не найдена** (искал в README, install-доке, форуме). В M0 пара 3.4.11 + 8.0.1 работает; хранить пару в compat.yaml.

## 2. Панель

Каталог установки: `/opt/remnawave` (docs.rw/docs/install/remnawave-panel). Источник: `docs/install/remnawave-panel.md` (main).

Команды из инструкции [дословно, docs.rw]:

<!-- secretlint-disable -- команда генерации пароля из инструкции, не секрет -->
```bash
sudo curl -fsSL https://get.docker.com | sh
mkdir /opt/remnawave && cd /opt/remnawave
curl -o docker-compose.yml https://raw.githubusercontent.com/remnawave/backend/refs/heads/main/docker-compose-prod.yml && curl -o .env https://raw.githubusercontent.com/remnawave/backend/refs/heads/main/.env.sample
sed -i "s/^APP_SECRET=.*/APP_SECRET=$(openssl rand -hex 64)/" .env && sed -i "s/^METRICS_PASS=.*/METRICS_PASS=$(openssl rand -hex 64)/" .env && sed -i "s/^WEBHOOK_SECRET_HEADER=.*/WEBHOOK_SECRET_HEADER=$(openssl rand -hex 64)/" .env
pw=$(openssl rand -hex 24) && sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$pw/" .env && sed -i "s|^\(DATABASE_URL=\"postgresql://postgres:\)[^\@]*\(@.*\)|\1$pw\2|" .env
docker compose up -d && docker compose logs -f -t
```
<!-- secretlint-enable -->

Затем руками `FRONT_END_DOMAIN` (домен панели, напр. `panel.yourdomain.com`) и `SUB_PUBLIC_DOMAIN` (`panel.yourdomain.com/api/sub`) [пересказ]. Предупреждения [дословно]: «A reverse proxy is required to run Remnawave Panel properly.»; «Do not expose the services to the public internet. Use only `127.0.0.1` for Remnawave services.»

**Важно для ТЗ: в 3.4.11 нет переменных `JWT_AUTH_SECRET` и `JWT_API_TOKENS_SECRET`.** В `.env.sample` тега 3.4.11 один секрет `APP_SECRET`; в docs.rw environment-variables: «`APP_SECRET`… required, default `change_me`» [пересказ], отдельных JWT-секретов нет, есть `JWT_AUTH_LIFETIME` (часы, 12–168, по умолчанию 12). `PANEL_DOMAIN` в sample есть, в docs помечен необязательным (прямые ссылки в Telegram).

### docker-compose-prod.yml, тег 3.4.11 [дословно, https://raw.githubusercontent.com/remnawave/backend/3.4.11/docker-compose-prod.yml]

```yaml
x-common: &common
  ulimits:
    nofile:
      soft: 1048576
      hard: 1048576
  restart: always
  networks:
    - remnawave-network

x-logging: &logging
  logging:
    driver: json-file
    options:
      max-size: 100m
      max-file: 5

x-env: &env
  env_file: .env

services:
  remnawave:
    image: remnawave/backend:3
    container_name: remnawave
    hostname: remnawave
    <<: [*common, *logging, *env]
    volumes:
      - valkey-socket:/var/run/valkey
    ports:
      - 127.0.0.1:3000:${APP_PORT:-3000}
      - 127.0.0.1:3001:${METRICS_PORT:-3001}
    healthcheck:
      test: ['CMD-SHELL', 'curl -f http://localhost:${METRICS_PORT:-3001}/health']
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s
    depends_on:
      remnawave-db:
        condition: service_healthy
      remnawave-redis:
        condition: service_healthy

  remnawave-db:
    image: postgres:18.4
    container_name: remnawave-db
    hostname: remnawave-db
    shm_size: 512mb
    <<: [*common, *logging, *env]
    environment:
      - POSTGRES_USER=${POSTGRES_USER}
      - POSTGRES_PASSWORD=${POSTGRES_PASSWORD}
      - POSTGRES_DB=${POSTGRES_DB}
      - TZ=UTC # DO NOT CHANGE DATABASE TIMEZONE. IT MUST BE UTC.
    ports:
      - 127.0.0.1:6767:5432
    volumes:
      - remnawave-db-data:/var/lib/postgresql
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}']
      interval: 3s
      timeout: 10s
      retries: 3

  remnawave-redis:
    image: valkey/valkey:9-alpine
    container_name: remnawave-redis
    hostname: remnawave-redis
    <<: [*common, *logging]
    volumes:
      - valkey-socket:/var/run/valkey
    command: >
      valkey-server
      --save ""
      --appendonly no
      --maxmemory-policy noeviction
      --loglevel warning
      --unixsocket /var/run/valkey/valkey.sock
      --unixsocketperm 777
      --port 0
    healthcheck:
      test: ['CMD', 'valkey-cli', '-s', '/var/run/valkey/valkey.sock', 'ping']
      interval: 3s
      timeout: 3s
      retries: 3

networks:
  remnawave-network:
    name: remnawave-network
    driver: bridge
    external: false

volumes:
  remnawave-db-data:
    name: remnawave-db-data
    driver: local
    external: false
  valkey-socket:
    name: valkey-socket
    driver: local
    external: false
```

Сводка: сервисы `remnawave` (3000 и 3001 на `127.0.0.1`), `remnawave-db` (`127.0.0.1:6767`->5432), `remnawave-redis` (только unix-сокет, `--port 0`, TCP нет). Тома `remnawave-db-data`, `valkey-socket`. Сеть `remnawave-network` (bridge, имя фиксировано, `external: false`): к ней подключаются nginx, Subscription Page, Bedolaga. Все порты уже на `127.0.0.1`: R3 для панели выполняется самим официальным compose. Образ в теге `remnawave/backend:3` (плавающий).

### .env.sample, тег 3.4.11 [дословно, часть; https://raw.githubusercontent.com/remnawave/backend/3.4.11/.env.sample]

Получено дословно три куска; середина (уведомления BANDWIDTH/NOT_CONNECTED/EXPIRATION, EXPORT_TO_STREAM, начало SHORT_UUID_*) получена только пересказом:

```
### APP ###
APP_PORT=3000
METRICS_PORT=3001

### API ###
# Possible values: max (start instances on all cores), number (start instances on number of cores), -1 (start instances on all cores - 1)
# !!! Do not set this value more than physical cores count in your machine !!!
# Review documentation: https://docs.rw/docs/install/environment-variables#scaling-api
API_INSTANCES=1

### DATABASE ###
# FORMAT: postgresql://{user}:{password}@{host}:{port}/{database}
DATABASE_URL="postgresql://postgres:postgres@remnawave-db:5432/postgres"

### REDIS ###
REDIS_SOCKET=/var/run/valkey/valkey.sock
# Alternative to REDIS_SOCKET
#REDIS_HOST=
#REDIS_PORT=

### Secrets ###
APP_SECRET=change_me

### TELEGRAM NOTIFICATIONS ###
IS_TELEGRAM_NOTIFICATIONS_ENABLED=false
TELEGRAM_BOT_TOKEN=change_me
# is optional, only if you want to use proxy
# FORMAT: protocol://user:password@host:port, example: socks5://proxy:1080
# TELEGRAM_BOT_PROXY=change_me

### TELEGRAM CHAT IDs in format: "chat_id:thread_id"
# thread_id is optional, only if you want to use topics
# example: "-100123:80" - -100123 is chat_id, 80 is thread_id
# example: "-100123" - -100123 is chat_id, thread_id is not used
TELEGRAM_NOTIFY_USERS=change_me
TELEGRAM_NOTIFY_NODES=change_me
TELEGRAM_NOTIFY_CRM=change_me
TELEGRAM_NOTIFY_SERVICE=change_me
TELEGRAM_NOTIFY_TBLOCKER=change_me


### PANEL DOMAIN ###
PANEL_DOMAIN=panel.domain.com

### FRONT_END ###
# Used by CORS, you can leave it as * or place your domain there
FRONT_END_DOMAIN=*

### SUBSCRIPTION PUBLIC DOMAIN ###
### DOMAIN, WITHOUT HTTP/HTTPS, DO NOT ADD / AT THE END ###
### Used in "profile-web-page-url" response header and in UI/API ###
### Review documentation: https://docs.rw/docs/install/environment-variables#domains
SUB_PUBLIC_DOMAIN=panel.domain.com/api/sub

### If CUSTOM_SUB_PREFIX is set in @remnawave/subscription-page, append the same path to SUB_PUBLIC_DOMAIN. Example: SUB_PUBLIC_DOMAIN=sub-page.example.com/sub

### PROMETHEUS ###
### Metrics are available at http://127.0.0.1:METRICS_PORT/metrics
METRICS_USER=admin
METRICS_PASS=admin

# Webhook configuration
# Enable webhook notifications (true/false, defaults to false if not set or empty)
WEBHOOK_ENABLED=false
# Webhook URL to send notifications to (can specify multiple URLs separated by commas if needed)
# Only http:// or https:// are allowed.
WEBHOOK_URL=https://your-webhook-url.com/endpoint
### This secret is used to sign the webhook payload, must be exact 64 characters. Only a-z, 0-9, A-Z are allowed.
WEBHOOK_SECRET_HEADER=vsmu67Kmg6R8FjIOF1WUY8LWBHie4scdEqrfsKmyf4IAf8dY3nFS0wwYHkhh6ZvQ

[... не получено дословно: BANDWIDTH_USAGE_NOTIFICATIONS_ENABLED / _THRESHOLD, NOT_CONNECTED_USERS_NOTIFICATIONS_ENABLED / _AFTER_HOURS, EXPIRATION_NOTIFICATIONS_ENABLED / EXPIRATION_NOTIFICATIONS, EXPORT_TO_STREAM_ENABLED / EXPORT_TO_STREAM_MAXLEN (по умолчанию 3000), SHORT_UUID_METHOD (nanoid|uuid|custom) ...]

SHORT_UUID_METHOD=nanoid
# Only used when SHORT_UUID_METHOD=nanoid. Must be between 16 and 64.
SHORT_UUID_LENGTH=16
# (комментарии про SHORT_UUID_CUSTOM_PATTERN опущены здесь, см. оригинал)
# SHORT_UUID_CUSTOM_PATTERN=

# SNI Verification
SERVICE_SNI_VERIFICATION=true

### Database ###
### For Postgres Docker container ###
# NOT USED BY THE APP ITSELF
POSTGRES_USER=postgres
POSTGRES_PASSWORD=postgres
POSTGRES_DB=postgres
```

### Обязательные переменные и секреты

| Переменная | Что | Как генерировать (инструкция) |
|---|---|---|
| `APP_SECRET` | единственный секрет приложения (JWT и пр.) | `openssl rand -hex 64` |
| `METRICS_USER`, `METRICS_PASS` | basic auth для `127.0.0.1:3001/metrics` | пароль `openssl rand -hex 64`; user `admin` по умолчанию |
| `WEBHOOK_SECRET_HEADER` | подпись вебхуков | команда доки `openssl rand -hex 64` (128 символов) |
| `POSTGRES_PASSWORD` + пароль в `DATABASE_URL` | БД | `openssl rand -hex 24`, подстановка sed в оба места |
| `FRONT_END_DOMAIN` | CORS, домен панели | вручную; `*` по умолчанию |
| `SUB_PUBLIC_DOMAIN` | домен и путь публичной подписки без схемы | вручную |
| `PANEL_DOMAIN` | прямые ссылки в уведомлениях | необязателен |
| `DATABASE_URL`, `POSTGRES_USER`, `POSTGRES_DB` | БД | по умолчанию `postgres`; `POSTGRES_*` читает только контейнер БД |

Расхождение: sample говорит «must be exact 64 characters», docs environment-variables говорит «at least 32 characters» [пересказ], а команда инструкции даёт 128 символов. Принимает ли панель 128, не проверено (на стенде M0 установка по инструкции с `-hex 64` прошла, панель запустилась; валидацию значения отдельно не проверяли). Безопаснее генерировать ровно 64 `[A-Za-z0-9]` (`openssl rand -hex 32`): это отклонение от команды доки, фиксировать в списке отклонений.

## 3. Нода

Каталог: `/opt/remnanode` (docs.rw/docs/install/remnawave-node, `mkdir /opt/remnanode && cd /opt/remnanode`). По инструкции compose копируется кнопкой «Copy docker-compose.yml» в панели (Nodes -> Management -> `+`, шаг задаёт `Node Port`) [пересказ]; `SECRET_KEY` подставляет панель.

`docker-compose-prod.yml` из тега node 3.4.6 [дословно, https://raw.githubusercontent.com/remnawave/node/3.4.6/docker-compose-prod.yml]:

```yaml
---
services:
  remnanode:
    image: remnawave/node:latest
    container_name: remnanode
    hostname: remnanode
    network_mode: host
    restart: always
    cap_add:
      - NET_ADMIN
    ulimits:
      nofile:
        soft: 1048576
        hard: 1048576
    environment:
      - NODE_PORT=2222
      - SECRET_KEY=""

---
```

Пример в docs (main) отличается: нет `cap_add`, нет `ulimits`; `SECRET_KEY="supersecretkey"`, `network_mode: host`, `restart: always`, volumes для geo-файлов `./geo-zapret.dat:/usr/local/share/xray/geo-zapret.dat` и для логов `/var/log/remnanode:/var/log/remnanode` [дословно]. Какой из двух compose «официальный» для шаблона: **вопрос** (см. открытые). В M0 нода собрана по примеру docs, без `cap_add`.

Команды [дословно]: `docker compose up -d && docker compose logs -f -t`. Обновление: `cd /opt/remnanode && docker compose pull && docker compose down && docker compose up -d && docker compose logs -f`.
Предупреждения [дословно]: «Please remember to close NODE_PORT in the node firewall only for the IP panel.»; «You **must** set up log rotation, otherwise the logs will fill up your disk!» (logrotate: `/var/log/remnanode/*.log { size 50M rotate 5 compress missingok notifempty copytruncate }`, `mkdir -p /var/log/remnanode`); монтировать geo/сертификаты файлами, не папкой.
Переменные ноды: `NODE_PORT` (порт внутреннего API, по умолчанию 2222), `SECRET_KEY` (из панели; в M0 это base64 JSON с сертификатами, С-П3-5), опционально `SNI_VERIFICATION` (по форуму, по умолчанию false). Других в официальных файлах [не найдено].
Файрвол: инструкция говорит только «закрыть NODE_PORT для всех, кроме IP панели»; готовых команд ufw в ней нет [не найдено] (это зона modules/firewall-ufw).

## 4. Subscription Page

### Bundled (docs `subscription-page/bundled.md`) [дословно]

Шаг 1: в `/opt/remnawave/.env` панели `SUB_PUBLIC_DOMAIN=subscription.domain.com` (без схемы), перезапуск панели:

```bash
cd /opt/remnawave && docker compose down remnawave && docker compose up -d && docker compose logs -f
```

Шаг 2: каталог и compose (`/opt/remnawave/subscription`):

```yaml
services:
  remnawave-subscription-page:
    image: remnawave/subscription-page:latest
    container_name: remnawave-subscription-page
    hostname: remnawave-subscription-page
    restart: always
    env_file:
      - .env
    ports:
      - '127.0.0.1:3010:3010'
    networks:
      - remnawave-network

networks:
  remnawave-network:
    driver: bridge
    external: true
```

Минимальный `.env`:

```bash
APP_PORT=3010
REMNAWAVE_PANEL_URL=http://remnawave:3000
REMNAWAVE_API_TOKEN=API_TOKEN_FROM_REMNAWAVE
```

Токен создаётся в панели: Settings -> API Tokens [пересказ]. Запуск `docker compose up -d && docker compose logs -f`. Страница работает только в корне домена: «sub-path hosting» (`/subscription`) не поддерживается, для своего пути есть `CUSTOM_SUB_PREFIX` [пересказ].

### Полный `.env` [дословно, docs separate-server.md]

```bash
APP_PORT=3010

### Remnawave Panel URL, can be http://remnawave:3000 or https://panel.example.com
REMNAWAVE_PANEL_URL=https://panel.example.com
REMNAWAVE_API_TOKEN=API_TOKEN_FROM_REMNAWAVE

# Serve at custom root path, for example, this value can be: CUSTOM_SUB_PREFIX=sub
# Do not place / at the start/end
CUSTOM_SUB_PREFIX=

# Support Marzban links
MARZBAN_LEGACY_LINK_ENABLED=false
MARZBAN_LEGACY_SECRET_KEY=

# If you use "Caddy with security" addon, you can place here X-Api-Key, which will be applied to requests to Remnawave Panel.
CADDY_AUTH_API_TOKEN=

# If you use Cloudflare Zero Trust to protect your panel, please use this variables to bypass the security.
CLOUDFLARE_ZERO_TRUST_CLIENT_ID=
CLOUDFLARE_ZERO_TRUST_CLIENT_SECRET=

# Express `trust proxy` setting, used so the real client IP is resolved from
# the trusted hop and cannot be spoofed via X-Forwarded-For. Accepts:
#   - "true" / "false"                          -> trust all / none
#   - a non-negative integer (e.g. 1, 2)        -> number of trusted hops
#   - a comma-separated list of preset names    -> loopback, linklocal, uniquelocal
#     and/or IP addresses / CIDR subnets        -> e.g. 127.0.0.1, 172.16.0.0/12
# See https://expressjs.com/en/guide/behind-proxies/
TRUST_PROXY=1
```

Тег 8.0.1 в репозитории `.env.sample` дополнительно имеет `MARZBAN_LEGACY_SUBSCRIPTION_VALID_FROM` (необязательная, пустая) [пересказ]. Репозиторный `docker-compose-prod.yml` 8.0.1 [дословно] идентичен compose из bundled, кроме `image: latest` (то же, `external: true`).

### Отдельный сервер (separate-server.md)

Тот же compose, но сеть `name: remnawave-network, driver: bridge, external: false` [дословно]; `REMNAWAVE_PANEL_URL=https://panel.example.com` (по публичному адресу, а не по Docker-сети); для защиты панели Caddy/Cloudflare ZT есть `CADDY_AUTH_API_TOKEN`, `CLOUDFLARE_ZERO_TRUST_CLIENT_*`. Reverse proxy в инструкции для отдельного сервера только Caddy (compose `caddy:2.9`). Каталог `/opt/remnawave/subscription` и там.

### Как панель узнаёт `SUB_PUBLIC_DOMAIN`

Только через её `.env` (`SUB_PUBLIC_DOMAIN`, без схемы, без `/` на конце): панель строит `subscriptionUrl` из него, и перезапуск панели обязателен [дословно из комментариев sample и шага 1]. Subscription Page сама значение не получает: она ходит в панель по `REMNAWAVE_PANEL_URL`+токену. При `CUSTOM_SUB_PREFIX` комментарий sample требует дописать префикс в `SUB_PUBLIC_DOMAIN` («append the same path»; подтверждено на стенде С-П3-10). Scopes токена по стенду: `subscriptions:read`, `subscription-page-configs:read`, `system:read` (в официальных доках список scopes **не найден**).

## 5. Reverse proxy nginx (docs `reverse-proxies/nginx.md`)

Файлы в docs: `angie.md, caddy.md, index.md, nginx.md, traefik.md, try-cloudflare.md`. Вариант «nginx с защитой»: `panel-security/tinyAuth-for-nginx.md` (также `caddy-with-custom-path.md`, `caddy-with-minimal-setup.md`, `zero-trust.md`, `index.md`). В `nginx.md` других вариантов (cookie/secret key) нет.

### Выпуск сертификата [дословно, docs.rw]

```bash
sudo apt-get install cron socat
curl https://get.acme.sh | sh -s email=EMAIL && source ~/.bashrc
mkdir -p /opt/remnawave/nginx && cd /opt/remnawave/nginx
acme.sh --issue --standalone -d 'DOMAIN' --key-file /opt/remnawave/nginx/privkey.key --fullchain-file /opt/remnawave/nginx/fullchain.pem --alpn --tlsport 8443 --reloadcmd "docker exec remnawave-nginx nginx -s reload"
acme.sh --install-cert -d 'DOMAIN' --key-file /opt/remnawave/nginx/privkey.key --fullchain-file /opt/remnawave/nginx/fullchain.pem --reloadcmd "docker exec remnawave-nginx nginx -s reload"
```

Режим: `--standalone --alpn --tlsport 8443` (TLS-ALPN-01; не webroot, не HTTP-01); порт 8443 должен быть открыт и свободен при выпуске и продлении; предупреждение: зоны .ru/.su/.рф ZeroSSL сейчас не поддерживает [пересказ]. Продление автоматическое (~60 дней, cron). Для домена подписки отдельный выпуск [дословно]: `acme.sh --issue --standalone -d 'SUBSCRIPTION_PAGE_DOMAIN' --key-file /opt/remnawave/nginx/subdomain_privkey.key --fullchain-file /opt/remnawave/nginx/subdomain_fullchain.pem --alpn --tlsport 8443 --reloadcmd "docker exec remnawave-nginx nginx -s reload"`.

### compose nginx [дословно]

```yaml
services:
    remnawave-nginx:
        image: nginx:1.30
        container_name: remnawave-nginx
        hostname: remnawave-nginx
        volumes:
            - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
            - ./fullchain.pem:/etc/nginx/ssl/fullchain.pem:ro
            - ./privkey.key:/etc/nginx/ssl/privkey.key:ro
        restart: always
        ports:
            - '0.0.0.0:443:443'
        networks:
            - remnawave-network

networks:
    remnawave-network:
        name: remnawave-network
        driver: bridge
        external: true
```

Для подписки добавляются монтирования `./subdomain_fullchain.pem:/etc/nginx/ssl/subdomain_fullchain.pem:ro` и `./subdomain_privkey.key:/etc/nginx/ssl/subdomain_privkey.key:ro`. Порт 80 в инструкции не упоминается. Запуск `docker compose up -d && docker compose logs -f -t`; после правок `docker compose down && docker compose up -d`.

### nginx.conf панели [дословно]

Строка `// highlight-next-line-red` в оригинале это маркер документации, не nginx: удалить.

```nginx
upstream remnawave {
    server remnawave:3000;
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    "" close;
}

server {
    server_name REPLACE_WITH_YOUR_DOMAIN;

    listen 443 ssl reuseport;
    listen [::]:443 ssl reuseport;
    http2 on;

    location / {
        proxy_http_version 1.1;
        proxy_pass http://remnawave;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }

    # SSL Configuration (Mozilla Intermediate Guidelines)
    ssl_protocols          TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:DHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384:DHE-RSA-CHACHA20-POLY1305;

    ssl_session_timeout 1d;
    ssl_session_cache shared:MozSSL:10m;
    ssl_session_tickets    off;
    ssl_certificate "/etc/nginx/ssl/fullchain.pem";
    ssl_certificate_key "/etc/nginx/ssl/privkey.key";
    ssl_trusted_certificate "/etc/nginx/ssl/fullchain.pem";

    ssl_stapling           on;
    ssl_stapling_verify    on;
    resolver               1.1.1.1 1.0.0.1 8.8.8.8 8.8.4.4 208.67.222.222 208.67.220.220 valid=60s;
    resolver_timeout       2s;

    # Gzip Compression
    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_comp_level 6;
    gzip_buffers 16 8k;
    gzip_http_version 1.1;
    gzip_min_length 256;
    gzip_types
        application/atom+xml
        application/geo+json
        application/javascript
        application/x-javascript
        application/json
        application/ld+json
        application/manifest+json
        application/rdf+xml
        application/rss+xml
        application/xhtml+xml
        application/xml
        application/wasm
        font/eot
        font/otf
        font/ttf
        image/svg+xml
        text/css
        text/javascript
        text/plain
        text/xml;
}
```

Заметки: в панельном блоке нет редиректа 80->443 и `default_server`; `map` и `upstream` лежат в `conf.d/default.conf` (уровень http), то есть при объединении нескольких файлов имена `upstream remnawave` и `$connection_upgrade` должны быть уникальны на весь nginx.

### Дополнение для подписки [дословно, bundled/separate-server]

```nginx
upstream remnawave-subscription-page {
    server remnawave-subscription-page:3010;
}

server {
    server_name SUBSCRIPTION_PAGE_DOMAIN;

    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;

    location / {
        proxy_http_version 1.1;
        proxy_pass http://remnawave-subscription-page;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;

        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }

    # SSL: те же ssl_protocols/ssl_ciphers/ssl_session_*/ssl_stapling/resolver, что выше,
    # но ssl_certificate "/etc/nginx/ssl/subdomain_fullchain.pem";
    #     ssl_certificate_key "/etc/nginx/ssl/subdomain_privkey.key";
    #     ssl_trusted_certificate "/etc/nginx/ssl/subdomain_fullchain.pem";
    # Gzip: тот же список gzip_types, но без application/wasm (так в оригинале).
}
```

(Блок SSL и gzip в оригинале записан полностью; здесь сокращён комментарием, идентичен панельному кроме перечисленного.) Сертификаты в compose nginx: `/etc/nginx/ssl/subdomain_*`.

### Защита панели: TinyAuth для nginx [дословно, panel-security/tinyAuth-for-nginx.md]

Образ `ghcr.io/maposia/remnawave-tinyauth:v5` (сборка на TinyAuth v5.0.7, не официальный образ Remnawave: оценить, [пересказ]), порт `127.0.0.1:3002`, том `/data`, пользователи `TINYAUTH_AUTH_USERS` (`user create --interactive`). nginx:

```nginx
upstream tinyauth {
    server 127.0.0.1:3002;
    keepalive 16;
}
```

Server-блок `tinyauth.example.com` (listen 443 ssl, `proxy_pass http://tinyauth` с заголовками Host, X-Real-IP, X-Forwarded-For/Proto/Host/Port) и в панельном блоке:

```nginx
    location / {
        auth_request /tinyauth;
        auth_request_set $tinyauth_location $upstream_http_x_tinyauth_location;
        error_page 401 403 =302 $tinyauth_location;

        proxy_http_version 1.1;
        proxy_pass http://remnawave;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Port $server_port;
        proxy_set_header Authorization $http_authorization;
        proxy_set_header X-Api-Key "";
        proxy_send_timeout 60s;
        proxy_read_timeout 60s;
    }

    location = /tinyauth {
        internal;
        proxy_pass http://tinyauth/api/auth/nginx;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Uri $request_uri;
        proxy_set_header X-Api-Key $http_x_api_key;
        proxy_set_header Authorization $http_authorization;
    }
```

Если панель за такой защитой, Subscription Page должна иметь `CADDY_AUTH_API_TOKEN` (заголовок `X-Api-Key` к панели) [по комментарию sample, «Caddy security or Tiny Auth»]. Вариант не входит в базовую установку; в M2 оставить опцией.

## 6. X-Forwarded-For, X-Forwarded-Proto, TRUST_PROXY

- Документация панели **не описывает** требование к заголовкам [не найдено]: ни в `environment-variables.md` («None of these are mentioned»), ни в `remnawave-panel.md`. Заголовки присутствуют только в примерах nginx.conf (`X-Real-IP`, `X-Forwarded-For $proxy_add_x_forwarded_for`, `X-Forwarded-Proto $scheme`, `Upgrade`, `Connection $connection_upgrade`); у подписки дополнительно `X-Forwarded-Host $host`, `X-Forwarded-Port $server_port`.
- Что без них происходит, известно только со стенда M0 (С-П3-3, фаза D): панель обрывает соединение, в журнале `ProxyCheckMiddleware: Reverse proxy and HTTPS are required.`; с заголовками всё 200. Поиск этой фразы в docs не дал результата.
- `TRUST_PROXY` существует **только у Subscription Page** (Express `trust proxy`, по умолчанию `1`, значение «1 подходит для одного reverse proxy на том же хосте, увеличивать, только если proxy больше (Cloudflare -> Nginx -> app)» [пересказ bundled.md]; допустимы true/false, число, пресеты `loopback, linklocal, uniquelocal`, IP/CIDR [дословно]). Для панели такой переменной в `.env.sample` 3.4.11 нет.
- Для Orbit: один общий nginx на хосте = один hop, `TRUST_PROXY=1` (значение по умолчанию) подходит; если перед nginx стоит CDN/балансировщик, учесть +1.

## Вынужденные отклонения для Orbit

1. Образы по digest: `remnawave/backend:3.4.11@sha256:a5b9f81f…`, `remnawave/node:3.4.6@sha256:3d5fde65…`, `remnawave/subscription-page:8.0.1@sha256:ba8445b1…` вместо `:3`/`latest`; то же для `postgres:18.4`, `valkey/valkey:9-alpine` (их digest надо собрать).
2. Файлы compose и `.env.sample` берутся из закреплённого тега (3.4.11), а не из `refs/heads/main` (как в М0).
3. Секреты и `.env` генерирует Orbit (APP_SECRET, METRICS_PASS, WEBHOOK_SECRET_HEADER, POSTGRES_PASSWORD+DATABASE_URL) тем же способом, что команды доки; `WEBHOOK_SECRET_HEADER` лучше ровно 64 символа (см. расхождение); API-токен Subscription Page создаёт Orbit через API (в доке руками в интерфейсе), `SECRET_KEY` ноды берётся из `GET /api/keygen`, а не кнопкой «Copy docker-compose.yml».
4. Контейнер `remnawave-nginx` не ставится; в общий nginx (host-сеть) переносятся server-блоки панели и подписки, `map $http_upgrade`, ssl-параметры, gzip, заголовки. Upstream меняется: `server remnawave:3000` -> `server 127.0.0.1:3000`, `server remnawave-subscription-page:3010` -> `server 127.0.0.1:3010` (порты уже публикуются на `127.0.0.1` в официальных файлах). Сертификаты монтируются из каталога, который задаёт ingress, а не `/etc/nginx/ssl/*`. Имена upstream и map делать уникальными на весь http-контекст (не `remnawave`, если ingress общий).
5. Сертификаты: acme.sh из доки идёт в standalone `--alpn --tlsport 8443` с `reloadcmd "docker exec remnawave-nginx …"`; контейнера нет и 443 занят общим nginx, поэтому `reloadcmd` нужно заменить на reload общего nginx; режим выпуска (ALPN на 8443 при 443 у nginx, либо webroot/DNS) решает модуль ingress, отдельный сертификат на каждый домен и общий владелец сертификатов вне `/opt/remnawave/nginx`.
6. Порт Postgres `127.0.0.1:6767` официальный compose публикует сам; для Orbit он не нужен, но удалять его значит отходить от доки (решение: оставить как есть либо записать отклонение).
7. Проверка шаблона обязана ходить через nginx на `/api/auth/status` (заголовки `X-Forwarded-*`, вывод М0).
8. Нода: `network_mode: host`, `NODE_PORT` доступен всем, пока UFW не ограничит на IP панели (инструкция требует закрыть порт для остальных; команд ufw в доке нет).
9. Subscription Page: bundled-вариант в `/opt/remnawave/subscription` присоединяется к сети `remnawave-network` (`external: true`): сеть создаёт compose панели, значит порядок запуска «панель, потом подписка» обязателен.

## Открытые вопросы

1. **JWT-секреты**: ТЗ и задача называют `JWT_AUTH_SECRET` и `JWT_API_TOKENS_SECRET`, но в 3.4.11 есть только `APP_SECRET`. Исправить в ТЗ/шаблоне (CR?). Возможно, переменные нужны для старых версий панели: не проверялось.
2. Какой compose ноды считать «официальным» для шаблона: репозиторный (с `cap_add: NET_ADMIN`, `ulimits`) или пример из docs (без них). В M0 использован пример docs. Влияет ли `NET_ADMIN` на функции ноды (напр. tblocker, Torrent blocker), не найдено.
3. Допустима ли длина `WEBHOOK_SECRET_HEADER` 128 (команда доки) при требовании sample «exact 64»; проверить на стенде запуском панели с обоими вариантами.
4. Минимальные версии: панель для Subscription Page 8.0.1 и нода для панели 3.4.11: не найдено; фиксировать пары в compat.yaml, проверять на стенде.
5. Digest: это digest индекса или платформы; собрать по `HEAD /v2/<repo>/manifests/<tag>` (`Docker-Content-Digest`) для remnawave/*, postgres, valkey, nginx.
6. Документация docs.rw привязана к main, не к тегу 3.4.11: перед выпуском шаблона сверять diff `.env.sample` main и 3.4.11 (видно, что main-инструкция уже использует `APP_SECRET`, расхождений с тегом по этим файлам не найдено, но середина `.env.sample` дословно не получена).
7. Режим выпуска сертификата в едином ingress (ТЗ: nginx владеет 443): standalone-ALPN на 8443 из доки, вероятно, не подходит без отдельного порта; решение за модулем ingress-nginx и заказчиком.
8. Scopes API-токена Subscription Page в официальной документации не указаны; взяты из опыта M0 (`subscriptions:read`, `subscription-page-configs:read`, `system:read`).
9. Раздел о защите панели: образ `ghcr.io/maposia/remnawave-tinyauth` сторонний (maposia), включать ли в Orbit, решает заказчик.
10. Не получено: docs.rw `environment-variables#scaling-api`, caddy.md, traefik.md, angie.md, `try-cloudflare.md` (не требовались).

## Что осталось на стенде

Запуск панели 3.4.11 с `.env` из шаблона (в т.ч. WEBHOOK-длина, отсутствие JWT_*), перенос nginx.conf в общий nginx с upstream `127.0.0.1`, проверка WebSocket `/api/node-ssh/ws`, проверка `X-Forwarded-*`, выпуск сертификата acme.sh на реальном домене (на стенде публичного адреса нет), совместимость 3.4.11 + 3.4.6 + 8.0.1 повторно.
