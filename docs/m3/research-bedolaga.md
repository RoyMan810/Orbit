# Исследование Bedolaga для M3

Дата: 2026-12-14. Метод: WebFetch raw-файлов GitHub и страниц документации (результат пересказан моделью-извлекателем, где нет дословного блока, это отмечено «пересказ»). Код бота смотрелся по тегу `v5.3.0`, кабинет и docs по `main`. Сравнение с M0: `docs/m0/П5.md` (09.12.2026).

Условные обозначения: БОТ = `BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot`, КАБ = `BEDOLAGA-DEV/bedolaga-cabinet`, DOCS = `BEDOLAGA-DEV/docs` (ветка main; сайт docs.bedolagam.ru на запрос не ответил за 30 с, использованы исходники).

## 1. Релизы и совместимость

- Бот: последний релиз `v5.3.0`, 2026-11-13T21:51:51Z; до него `v5.2.1` (2026-11-12), `v5.2.0` (2026-11-03), `v5.1.1` (2026-10-28), `v5.1.0` (2026-10-26). Источник: `https://api.github.com/repos/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/releases`. Изменение с M0: нет (новее v5.3.0 релизов нет на 14.12.2026).
- Кабинет: последний `v1.83.0`, 2026-11-13T21:32:27Z; `v1.82.1` (2026-11-12), `v1.81.1` (2026-10-28), `v1.81.0` (2026-10-26). Источник: `https://api.github.com/repos/BEDOLAGA-DEV/bedolaga-cabinet/releases`. Изменение с M0: нет.
- Пары кабинет↔бот (из текста релизов кабинета, пересказ): v1.83.0 «Requires Bot v5.3.0+»; v1.82.1 «Requires Bot v5.2.1+», бот и кабинет обновлять вместе; v1.81.1 «Pair with Bot 5.1.1»; v1.81.0 «Compatible with bot v5.1.0». Машиночитаемого файла совместимости не найдено. README кабинета ещё говорит «v3.33.0 или новее» (устарело, см. П5).
- Версия панели: DOCS `integrations/remnawave.mdx` (пересказ): единого минимума нет, перечислена поддержка с 2.7.0; «Bot v4.0.0 and later require Remnawave 3.0.0»; GeoCheck требует панель и ноду 3.3.0+. Источник: `https://raw.githubusercontent.com/BEDOLAGA-DEV/docs/main/integrations/remnawave.mdx`. Итог: для бота 5.x минимум панели 3.0.0 (не опровергнуто). Совместимость с панелью 3.4.x: не подтверждено, только стенд.

## 2. Telegram webhook

Источник кода: `https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/blob/v5.3.0/app/config.py`, `.../main.py`, `.../app/webserver/telegram.py`, `.../app/webserver/unified_app.py`.

**Склейка URL** (`app/config.py`, `get_telegram_webhook_url` и `get_telegram_webhook_path`, дословно из вывода):
```python
base_url = (self.WEBHOOK_URL or '').strip()
if not base_url:
    return None
path = self.get_telegram_webhook_path()
return f'{base_url.rstrip("/")}{path}'
```
```python
raw_path = (self.WEBHOOK_PATH or '/webhook').strip()
if not raw_path:
    raw_path = '/webhook'
if not raw_path.startswith('/'):
    raw_path = '/' + raw_path
return raw_path
```
Итог: итоговый URL = `WEBHOOK_URL` без хвостового `/` + `WEBHOOK_PATH` (по умолчанию `/webhook`). `WEBHOOK_URL` задаётся как база без пути (`https://hooks.example.com`). DOCS: «`WEBHOOK_URL` automatically gets the `WEBHOOK_PATH` appended» (пересказ, `getting-started/docker-deployment.mdx`). Это закрывает «не подтверждено» из П5.

**Маршрут** (`app/webserver/telegram.py`): `@router.post(webhook_path)` с `webhook_path = settings.get_telegram_webhook_path()`; регистрируется только при `enable_telegram_webhook=True` (`unified_app.py`).

**Проверка секрета** (`telegram.py`, дословно): 
```python
if secret_token:
    header_token = request.headers.get('X-Telegram-Bot-Api-Secret-Token')
    if header_token != secret_token:
```
Проверка выполняется только если `WEBHOOK_SECRET_TOKEN` задан. Ответы: 401 `invalid_secret_token`; 415 `invalid_content_type`; 400 `invalid_payload`/`invalid_update`; 503 `webhook_queue_full`/`webhook_processor_unavailable`; 200 `{'status': 'ok'}`. Вывод для Orbit: `WEBHOOK_SECRET_TOKEN` обязателен в шаблоне, иначе маршрут принимает всех.

**Нужен ли `WEB_API_ENABLED=true`**: нет. `main.py` (дословно):
```python
should_start_web_app = (
    settings.is_web_api_enabled()
    or telegram_webhook_enabled
    or payment_webhooks_enabled
    or settings.get_miniapp_static_path().exists()
)
```
То есть веб-сервер стартует и при `BOT_RUN_MODE=webhook` без `WEB_API_ENABLED`. Но DOCS (пересказ) в минимальном `.env` для webhook ставит `WEB_API_ENABLED=true`, `WEB_API_PORT=8080`, `WEB_API_ALLOWED_ORIGINS`, `WEB_API_DEFAULT_TOKEN`. Влияние флага: путь health `'/health/unified' if settings.is_web_api_enabled() else '/health'`; при `true` приложение строится `create_web_api_app` (админ-API бота; его маршруты в просмотренном коде не видны, включаются ли в нём webhook-маршруты Telegram, не подтверждено, подтвердить на стенде). Кабинет при `WEB_API_ENABLED=false` и `CABINET_ENABLED=true`: `app.include_router(cabinet_router)` (подтверждено в `unified_app.py`); при `true` откуда монтируется кабинет, не подтверждено.

**Старт бота** (`main.py`, дословно):
```python
lambda: bot.set_webhook(
    url=webhook_url,
    secret_token=settings.WEBHOOK_SECRET_TOKEN,
    drop_pending_updates=False,  # Обрабатываем накопившиеся обновления
    allowed_updates=allowed_updates,
    **({'ip_address': settings.WEBHOOK_IP} if settings.WEBHOOK_IP else {}),
),
```
Замечание: в коде `drop_pending_updates=False` жёстко, при этом в config есть `WEBHOOK_DROP_PENDING_UPDATES: bool = True` и в .env.example `=true`. Использование этого поля в другом месте не найдено: не подтверждено, что переменная что-то делает при set_webhook. Если `BOT_RUN_MODE=webhook` и URL пуст: `ValueError('WEBHOOK_URL is required when BOT_RUN_MODE=webhook')`. Неверное значение `BOT_RUN_MODE` тихо превращается в `polling` (`get_bot_run_mode`): Orbit должен валидировать само.

**Остановка** (`main.py`): `if telegram_webhook_enabled ...: await bot.delete_webhook(drop_pending_updates=False)`. При старте в polling-режиме бот тоже сперва вызывает `delete_webhook(drop_pending_updates=False)`.

**Health**: `GET /health/telegram-webhook` (поля `status`, `mode`, `path`, `webhook_configured`, `queue_maxsize`, `workers`); DOCS: `/health/unified`, `/health/payment-webhooks`; «If the admin API is disabled, `/health` serves the unified status». `make reload` перерегистрирует webhook (DOCS, пересказ).

**Reverse proxy по DOCS** (`getting-started/docker-deployment.mdx`, раздел «Обратный прокси», фрагменты воспроизведены из вывода извлекателя, часть повторяющихся блоков он сократил). Домен `hooks.domain.com`, upstream `remnawave_bot_unified` = `remnawave_bot:8080`. Отдельного `location` для Telegram `/webhook` в примере нет: он идёт через catch-all `location /`.
```nginx
listen 80;
listen 443 ssl http2;
server_name hooks.domain.com;
ssl_certificate /etc/ssl/private/hooks.fullchain.pem;
ssl_certificate_key /etc/ssl/private/hooks.privkey.pem;

location = /yookassa-webhook {            # так же: /platega-webhook /cryptobot-webhook /wata-webhook
    proxy_pass http://remnawave_bot_unified;   # /heleket-webhook /tribute-webhook /pal24-webhook /mulenpay-webhook
    proxy_set_header Host $host;               # /freekassa-webhook /cloudpayments-webhook /remnawave-webhook
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;
    proxy_buffering off;
    proxy_request_buffering off;
}
location = /app-config.json {   # те же proxy_set_header, плюс add_header Access-Control-Allow-Origin * (по пересказу)
    proxy_pass http://remnawave_bot_unified;
}
location / {                    # весь остальной трафик, включая Telegram /webhook и /api/ бота
    proxy_pass http://remnawave_bot_unified;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;
    proxy_buffering off;
    proxy_request_buffering off;
}
```
Блок `upstream` в пересказе: один upstream на `remnawave_bot:8080` (точный текст не получен). Caddy (пересказ): `https://hooks.domain.com`, `encode gzip zstd`, `handle` на каждый путь вебхука с `reverse_proxy remnawave_bot:8080`, заголовки `Host`, `X-Real-IP`, `read_buffer 0`, финальный `handle` на всё остальное; на одном хосте без Docker-сети заменить на `localhost:8080`. Послеустановочные проверки DOCS: открыть 80/443; при Cloudflare разрешить POST и заголовок `X-Telegram-Bot-Api-Secret-Token`.

## 3. Кабинет

Источники: `https://github.com/BEDOLAGA-DEV/bedolaga-cabinet` (README, Dockerfile, docker-compose.yml, nginx.conf, main), DOCS `cabinet/proxy-config.mdx`, `cabinet/setup.mdx`.

- Образ: `ghcr.io/bedolaga-dev/bedolaga-cabinet`, двухэтапная сборка (`node:24-alpine` -> `nginx:alpine`), `EXPOSE 80`, healthcheck `wget http://localhost:80/` (Dockerfile; в compose кабинета `127.0.0.1:80`). Нет `USER`, нет своего CMD/ENTRYPOINT (пересказ). Порт контейнера: 80. Порт хоста в их dev-compose: `'${CABINET_PORT:-3020}:80'`.
- Официальный compose кабинета (`docker-compose.yml` в КАБ): один сервис `cabinet-frontend`, `build` с `context: .` и build args; заголовок говорит, что файл для локальной разработки, в проде нужны готовые образы или Caddy/Nginx (пересказ).
- Вариант DOCS «контейнер кабинета» (`cabinet/proxy-config.mdx`, дословно):
```yaml
services:
  cabinet-frontend:
    image: ghcr.io/bedolaga-dev/bedolaga-cabinet:latest
    container_name: cabinet_frontend
    restart: unless-stopped
    networks:
      - bot_network
networks:
  bot_network:
    external: true
    name: remnawave-bedolaga-telegram-bot_bot_network
```
Порты на хост не публикуются, прокси ходит на `cabinet_frontend:80`.
- Caddy (дословно, `cabinet/proxy-config.mdx`):
```caddy
https://cabinet.example.com {
    encode gzip zstd
    handle /api/* {
        uri strip_prefix /api
        reverse_proxy remnawave_bot:8080
    }
    handle {
        reverse_proxy cabinet_frontend:80
    }
}
```
- Nginx со статикой (дословно, ключевое): `location /api/ { rewrite ^/api/(.*) /$1 break; proxy_pass http://remnawave_bot:8080; proxy_http_version 1.1; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme; }`, статика с `expires 1y`, SPA fallback `location / { try_files $uri /index.html; add_header Cache-Control "no-cache, must-revalidate"; }`, `root /srv/cabinet`.
- Один домен: DOCS используют один домен кабинета для статики и `/api`, CORS не настраивается («Документ о CORS ничего не говорит»; пересказ). Отдельный домен для API: при `VITE_API_URL=<полный URL>` нужен CORS на стороне бота (`CABINET_ALLOWED_ORIGINS`), схема в DOCS не описана.
- Важно: домен кабинета и домен webhook бота в DOCS разные (`cabinet.example.com`, `hooks.domain.com`), но один домен технически возможен: путь `/api/*` со срезанием префикса идёт на бот, остальное на кабинет, а `/webhook` и платёжные вебхуки на бот. Ограничение: у кабинета свой catch-all `/`, поэтому Telegram `/webhook` и вебхуки платежей в этом случае нужны отдельными `location` перед ним (в DOCS такой совмещённой конфигурации нет: не подтверждено).
- Build-time (вшиваются, `Dockerfile` ARG+ENV): `VITE_API_URL` (по умолчанию `/api`), `VITE_TELEGRAM_BOT_USERNAME` (без умолчания), `VITE_APP_NAME` (`Cabinet`), `VITE_APP_LOGO` (`V`). Runtime-подстановки через env в контейнере нет (README: не описана; `CABINET_PORT` только порт хоста в dev-compose). Но: комментарий в `nginx.conf` кабинета говорит, что `index.html` «rewritten at container startup» (пересказ), механизм не найден: не подтверждено, проверить на стенде. Брендинг (имя, логотип) приходит в рантайме из `/cabinet/branding` бота (README), `VITE_APP_NAME/LOGO` только запасные. Имя бота `VITE_TELEGRAM_BOT_USERNAME` для готового образа без пересборки не задать (если только не работает неизвестный механизм выше).
- Ошибка/особенность: в `nginx.conf` образа блок `/api/` без `proxy_pass` (отдаёт index.html), API не проксируется, прокси перед контейнером обязателен (пересказ).
- Переменные бота для кабинета (DOCS `cabinet/setup.mdx`, `app/config.py`): `CABINET_ENABLED=true`, `CABINET_JWT_SECRET` (`openssl rand -hex 32`; в config `str | None = None`), `CABINET_ALLOWED_ORIGINS` (домен кабинета, например `https://cabinet.example.com`; в config по умолчанию пусто), `CABINET_URL` (в config по умолчанию `'https://example.com/cabinet'`, в .env.example пусто: задавать явно), `CABINET_TRUSTED_PROXIES` (по умолчанию пусто; назначение не изучено).

## 4. Связь с панелью

- `REMNAWAVE_API_URL` (DOCS `integrations/remnawave.mdx`, пересказ): пример `https://panel.example.com`; на одном сервере в Docker `http://remnawave:3000`. DOCS `docker-deployment.mdx`: вариант 2 «на одном сервере» подключает бот ко внешней сети `remnawave-network` и ставит `REMNAWAVE_API_URL=http://remnawave:3000`. `docker-compose.local.yml` (v5.3.0): бот в `bot_network` и `remnawave-network` (`name` фиксирован, `external: true` закомментирован), т.е. сеть создаёт тот, кто поднимается первым; в Orbit сеть создаёт панель (компонент Remnawave), бот подключается как внешняя.
- Заголовки `X-Forwarded-*`: проблемы нет. `app/external/remnawave_api.py` (v5.3.0, `_prepare_auth_headers`, пересказ) всегда ставит `'X-Forwarded-Proto': 'https'` и `'X-Forwarded-For': '127.0.0.1'` независимо от схемы URL; для `api_key` и `bearer`: `X-Api-Key: <key>` и `Authorization: Bearer <key>`. Поэтому `http://remnawave:3000` проходит проверку панели на прокси-заголовки, а ходить по https-домену можно (для локальных хостов с https проверка сертификата отключается). Фактическую работу на панели 3.4.x проверить на стенде.
- Создание токена: страницы DOCS про создание токена нет («How to create API token in the panel: not covered»). По docs.rw (`docs/m2/remnawave-official.md` п.346): Settings -> API Tokens. Формат токена: не подтверждено. Права: форум Remnawave `https://f.docs.rw/t/topic/129` («Scoped API tokens and presets for built-in integrations»): реализовано в 2.8.0 (maintainer: «Реализовано. Функционал ожидается в релизе 2.8.0.»); в предложении пресет для коммерческого бота: `users:read`, `users:write`, `users:actions`, `subscriptions:read`, `squads:read`, `hwid:read`, `bandwidth-stats:read`. Итоговый список scope из релиза не подтверждён (тред его не фиксирует), к Bedolaga пресет явно не привязан. Для M3: токен с полными правами, как в M2 (`docs/m2/remnawave-official.md`), либо ограниченный, если API панели 3.4.x это позволяет (проверить). Точный список прав, см. раздел «Права токена панели для бота» в конце файла.
- Режимы аутентификации (`app/config.py`): `REMNAWAVE_AUTH_TYPE` = `api_key` (по умолчанию), также упомянуты basic, bearer, cookies, caddy; для панелей с прокси-защитой `REMNAWAVE_SECRET_KEY` (формат `XXXXXXX:DDDDDDDD`).
- Вебхуки панели -> бот: `REMNAWAVE_WEBHOOK_ENABLED`, `REMNAWAVE_WEBHOOK_PATH` (`/remnawave-webhook`), `REMNAWAVE_WEBHOOK_SECRET` (HMAC-SHA256, минимум 32 символа; `is_remnawave_webhook_enabled` требует и флаг, и секрет не короче 32). На стороне панели: URL `https://<домен бота>/remnawave-webhook` и тот же секрет; проверка GET по этому URL должна дать JSON `status: ok`, `enabled: true` (DOCS, пересказ). Для панели и бота на одном сервере адрес вебхука в панели: внутренний вариант не описан в DOCS (не подтверждено).

## 5. Минимальный `.env` и валидация

- Обязательные: `BOT_TOKEN` (единственное поле config без значения по умолчанию; формат `<число>:<строка>` из BotFather), `ADMIN_IDS` (строка, список Telegram ID через запятую; `get_admin_ids()` режет по запятым, `strip`, `int()`; при ошибке парсинга тихо возвращает пустой список, то есть опечатка = нет админов). Источник: `app/config.py` v5.3.0.
- DOCS quickstart (`getting-started/quickstart.mdx`, дословно): `BOT_TOKEN=1234567890:AABBCCdd...`, `ADMIN_IDS=123456789`, `REMNAWAVE_API_URL`, `REMNAWAVE_API_KEY`, `POSTGRES_DB=remnawave_bot`, `POSTGRES_USER=remnawave_user`, `POSTGRES_PASSWORD=secure_password_123`. Каталоги: `mkdir -p ./logs ./data ./data/backups ./data/referral_qr`, `chmod -R 755 ./logs ./data`, `sudo chown -R 1000:1000 ./logs ./data`.
- Что Orbit должен генерировать (рекомендация по результатам, не цитата DOCS): `BOT_TOKEN`, `ADMIN_IDS`; `BOT_RUN_MODE=polling|webhook`; при webhook: `WEBHOOK_URL`, `WEBHOOK_PATH=/webhook`, `WEBHOOK_SECRET_TOKEN` (см. п.8: допустимые символы `A-Za-z0-9_-`, длина 1-256; `openssl rand -hex 32` подходит); `WEB_API_ENABLED` (true для совпадения с DOCS), `WEB_API_HOST=0.0.0.0` (внутри контейнера), `WEB_API_PORT=8080`, `WEB_API_BIND=127.0.0.1`, `WEB_API_DEFAULT_TOKEN` (используется в healthcheck `X-API-Key`); `REMNAWAVE_API_URL`, `REMNAWAVE_API_KEY`, `REMNAWAVE_AUTH_TYPE=api_key`; `DATABASE_MODE=postgresql`, `POSTGRES_HOST=postgres`, `POSTGRES_PORT=5432`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`; `REDIS_URL=redis://redis:6379/0`; кабинет: `CABINET_ENABLED`, `CABINET_URL`, `CABINET_JWT_SECRET`, `CABINET_ALLOWED_ORIGINS`; вебхук панели: `REMNAWAVE_WEBHOOK_ENABLED/PATH/SECRET`.
- `DATABASE_MODE` (`app/config.py`): `auto` выбирает PostgreSQL, если `DOCKER_ENV == 'true'` или есть `/.dockerenv`, иначе SQLite; непустой `DATABASE_URL` приоритетнее; любое другое значение падает в auto-логику. В контейнере auto даст Postgres, но явное `postgresql` надёжнее (в compose бота `DATABASE_MODE=auto` и `POSTGRES_HOST=postgres` заданы в `environment`).
- Числовые поля, ломающие валидацию: `.env.example` v5.3.0 (`https://raw.githubusercontent.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/v5.3.0/.env.example`) содержит пустые `ADMIN_REPORTS_CHAT_ID=`, `ADMIN_REPORTS_TOPIC_ID=`, `LOG_ROTATION_CHAT_ID=`, `LOG_ROTATION_TOPIC_ID=`, `NALOGO_INN=`, `NALOGO_DEVICE_ID=`, `APPLE_IAP_APP_APPLE_ID=`, ряд `*_SHOP_ID=`/`*_MERCHANT_ID=` (YOOKASSA, PAL24, FREEKASSA, KASSA_AI, SEVERPAY_MID, WATA_TERMINAL_PUBLIC_ID, CLOUDPAYMENTS_PUBLIC_ID, HELEKET, PLATEGA, AURAPAY, ANORE, CISPAY) и заглушку `MULENPAY_SHOP_ID=<ID магазина>`; примеры с чужими значениями (`ADMIN_NOTIFICATIONS_CHAT_ID=-1001234567890` с inline-комментарием и т.д.). Какие именно 9 полей дают `int_parsing`, этот разбор не повторял: в M0 на стенде было 9 ошибок `int_parsing` (`docs/m0/stand-results.md` стр. 181). Что именно из них изменилось в v5.3.0 vs v5.2.x: не проверено. Вывод: Orbit не копирует `.env.example`, а генерирует `.env` из минимального набора выше (остальное из default config). Анализ `app/config.py` (первая половина файла): ни один int-валидатор не требует значения; все int поля имеют default, кроме выбранных `int | None`, где пустая строка не парсится: отдельное исследование типов этих 9 полей не делалось, поэтому для надёжности в шаблон не писать пустые значения вообще (не писать строку), а не пустые.
- Ловушка dotenv: inline-комментарии в `.env.example` (`BOT_RUN_MODE=polling  # polling или webhook`) надо вырезать; в генерируемом `.env` комментариев на строках значений не оставлять.
- Секрет по умолчанию: `POSTGRES_PASSWORD` в compose и `.env.example` = `secure_password_123`; генерировать свой.

## 6. Образы

- Бот: `ghcr.io/bedolaga-dev/remnawave-bedolaga-telegram-bot`, теги `latest`, `v5.3.0`, `5.3.0`, `5.3`, `5` (П5, страница пакета `https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/pkgs/container/remnawave-bedolaga-telegram-bot`); digest `v5.3.0` из M0: `sha256:5b2eeee7…9b7d`. Повторно сегодня не запрашивался.
- Кабинет: `ghcr.io/bedolaga-dev/bedolaga-cabinet`. Страница пакета `https://github.com/BEDOLAGA-DEV/bedolaga-cabinet/pkgs/container/bedolaga-cabinet` (14.12.2026): теги есть semver: `latest`, `1.83`, `1.83.0`, `1`, `sha-9e42f02` (digest индекса `sha256:63b4cf143008242858d9419712bf3fe172f0b3607b0d8fbc7a27e26d71428a77`); `1.82.1`, `1.82`, `sha-fa6b577` (`sha256:ac03dee3cdcef29e797af9dfb5afa0b1b5682c99825e914ea75cf9bde327c803`); `main`. Формат тега без префикса `v` (в отличие от git-тега `v1.83.0`). Платформы: в пересказе страницы названа linux/amd64 и «unknown/unknown» (вероятно attestation), arm64 не подтверждён. Прямой список `https://ghcr.io/v2/bedolaga-dev/bedolaga-cabinet/tags/list` без токена: 401; анонимный токен ghcr получен, но повторный запрос с токеном через WebFetch не выполнялся (нет возможности передать заголовок): проверять `curl` на стенде.
- Postgres/Redis в compose бота: `postgres:18-alpine` (entrypoint-guard `pg-upgrade-guard.sh`: если найден том PG15, старт блокируется и просит `make pg-upgrade`), `redis:7-alpine` (`appendonly`, `maxmemory 256mb`, `allkeys-lru`).
- Dockerfile бота: `python:3.14-slim` (плавающий тег), пользователь `app` uid/gid 1000, `EXPOSE 8080`, `CMD python main.py`, каталоги `/app/{logs,data,uploads/...,locales}` принадлежат `app`.
- Compose бота собирает образ (`build`), М0 подтверждено; готовый образ использовать вместо `build`.

## 7. Тома, каталоги, healthcheck

- Тома бота (compose, пересказ): `./logs`, `./data`, `./locales`, `./uploads` (rw); часовой пояс и `./vpn_logo.png` (ro). В quickstart владелец `1000:1000` для `./logs ./data` (`sudo chown -R 1000:1000 ./logs ./data`), для `./uploads` отдельного указания не найдено (не подтверждено; создать с uid 1000 тоже). Подкаталоги `./data/backups`, `./data/referral_qr` создаются вручную по quickstart.
- Healthcheck бота (compose): Python-запрос к `/health` с `X-API-Key`, период 60 с, 3 повтора, старт 30 с; Dockerfile: период 30 с, таймаут 10, старт 60, `/health` на `WEB_API_PORT`. Зависимость: при `WEB_API_ENABLED=true` путь `/health` относится к админ-API, а единый health на `/health/unified`; при `false` единый health на `/health`. Compose-проверка с `X-API-Key` рассчитана на admin API (токен `WEB_API_DEFAULT_TOKEN`): без заданного токена поведение проверки не подтверждено.
- Healthcheck кабинета: `wget` к `127.0.0.1:80/` (30 с / 3 с / 3 повтора).
- Postgres: `pg_isready`, период 30 с; Redis: `redis-cli ping`. Данные: `postgres18_data` (`/var/lib/postgresql`), `redis_data`; `postgres_data` лишь легаси, ro.
- Таймзона `Europe/Moscow` в compose бота.

## 8. Telegram Bot API (`https://core.telegram.org/bots/api#setwebhook`, версия Bot API на странице 10.5)

- Порты: «Supported webhook ports are 443, 80, 88, and 8443.» (пересказ примечания 3). Бот за nginx на 443: подходит.
- Сертификат: HTTPS обязателен; для самоподписанного: загрузить публичный ключ через параметр `certificate` как InputFile (не строкой); `getWebhookInfo.has_custom_certificate` показывает факт. Бот Bedolaga в `main.py` `set_webhook` параметр `certificate` НЕ передаёт (аргументы выше) => самоподписанный сертификат с Bedolaga не заработает без ручного вызова `setWebhook` с файлом или без публичного УЦ. Непубличный УЦ: поддержка на стороне Telegram не подтверждена (в документации речь только о самоподписанном через `certificate`): на стенде проверять.
- `secret_token`: 1-256 символов, только `A-Z`, `a-z`, `0-9`, `_`, `-`; передаётся заголовком `X-Telegram-Bot-Api-Secret-Token`.
- `max_connections` 1..100, по умолчанию 40; `ip_address` фиксирует IP вместо DNS (Bedolaga: `WEBHOOK_IP`); `drop_pending_updates`; `allowed_updates`.
- `getWebhookInfo` (WebhookInfo): `url`, `has_custom_certificate`, `pending_update_count`, `ip_address`, `last_error_date`, `last_error_message`, `last_synchronization_error_date`, `max_connections`, `allowed_updates`. Пока webhook установлен, `getUpdates` не работает.
- Webhook за NAT без публичного IP: Telegram шлёт запросы с серверов Telegram на указанный HTTPS URL, поэтому достижимым должен быть публичный адрес и порт 443/80/88/8443; сервер за NAT без проброса не получит доставку (это следует из принципа исходящего вебхука, отдельной цитаты в документации API нет). Для проверки нужен: публичный IP или проброс порта + DNS-имя + валидный сертификат (Let's Encrypt или самоподписанный с `certificate`) либо туннель (cloudflared/ngrok и т.п., вне регламента Orbit), и тестовый бот. Без этого проверяется только polling.

## Что меняется для модуля bedolaga

1. Шаблон `.env`: генерировать минимальный набор (п.5), `DATABASE_MODE=postgresql` явно, без пустых числовых строк, без inline-комментариев; секреты (`POSTGRES_PASSWORD`, `WEBHOOK_SECRET_TOKEN`, `CABINET_JWT_SECRET`, `WEB_API_DEFAULT_TOKEN`, `REMNAWAVE_WEBHOOK_SECRET`) из Orbit, `openssl rand -hex 32`-совместимые.
2. Webhook: URL = `WEBHOOK_URL` (база) + `WEBHOOK_PATH`; `WEBHOOK_SECRET_TOKEN` обязателен. Ingress: путь `/webhook` (и платёжные пути) на `127.0.0.1:8080`; отдельный `location` не обязателен при catch-all. Нужно проброс `X-Telegram-Bot-Api-Secret-Token` (nginx по умолчанию пробрасывает произвольные заголовки, отдельной директивы не нужно; проверить).
3. `WEB_API_ENABLED`: для режима webhook технически не нужен, но по DOCS включается; решение (включать ли админ-API бота) вынести заказчику; при `true` health-путь `/health/unified`, и healthcheck Orbit/Gatus должен использовать соответствующий путь.
4. Образы: бот `ghcr.io/bedolaga-dev/remnawave-bedolaga-telegram-bot:v5.3.0@sha256:…`, кабинет `ghcr.io/bedolaga-dev/bedolaga-cabinet:1.83.0@sha256:…` (у кабинета semver-теги есть). Вместо `build: .`.
5. compat.yaml: пары `bot 5.3.0 <-> cabinet 1.83.0`, `remnawave_min 3.0.0`, вручную из заметок релизов.
6. Кабинет: один домен (рекомендуется): `/api/*` со срезанием префикса на бот, остальное на контейнер кабинета (порт 80 внутри, снаружи через сеть, без публикации на хост, либо `127.0.0.1:<порт>:80`). `VITE_*` вшиты; для готового образа остаётся `VITE_API_URL=/api`, брендинг через бот. Имя бота (`VITE_TELEGRAM_BOT_USERNAME`) в готовом образе не задать (не подтверждено, если не работает неизвестный механизм runtime-подстановки).
7. Сеть: на одном сервере бот подключается к `remnawave-network` (созданной панелью) и `REMNAWAVE_API_URL=http://remnawave:3000`; при раздельных серверах: https-домен панели; проблем с `X-Forwarded-*` нет (бот сам шлёт `https`/`127.0.0.1`).
8. Каталоги: `logs`, `data`, `data/backups`, `data/referral_qr`, `uploads` владелец 1000:1000 (создавать Orbit до старта).
9. Самоподписанный сертификат для webhook требует загрузки `certificate`, а Bedolaga этого не умеет: в ТЗ зафиксировать, что webhook-режим требует публичный сертификат, иначе polling.
10. Миграции при старте процесса (из П5, не менялось): бэкап до обновления.

## Запасной вариант (ТЗ, таблица 21.1)

«Шаблоны по документации проекта с ручными параметрами»: для совместимости (ручной compat.yaml), для пути webhook (задавать `WEBHOOK_URL`/`WEBHOOK_PATH`, проверять `getWebhookInfo`), для scope токена панели (выдавать полный токен). Для стенда без публичного адреса: `BOT_RUN_MODE=polling`.

## Что проверить на стенде

1. `BOT_RUN_MODE=polling`: бот стартует с минимальным сгенерированным `.env` на Postgres+Redis (v5.3.0), миграции Alembic на пустой БД; логи `Bot started in polling mode`.
2. Реальный `WEB_API_ENABLED=false` против `true`: какие маршруты на 8080 (`/webhook`, `/health`, `/health/unified`, `/health/telegram-webhook`, `/cabinet/*`), работает ли healthcheck compose без `WEB_API_DEFAULT_TOKEN`.
3. Webhook: нужен публичный HTTPS-адрес и тестовый бот; `getWebhookInfo` (`url`, `last_error_message`, `pending_update_count`, `has_custom_certificate`), 401 при неверном `X-Telegram-Bot-Api-Secret-Token`, проход заголовка через nginx; поведение при `docker compose stop` (`delete_webhook`). Без публичного адреса: только локальный `curl -X POST http://127.0.0.1:8080/webhook` с заголовком (401/415/400 вместо 200).
4. Кабинет: образ `1.83.0`, проверить `index.html`/runtime-подстановку (комментарий про rewrite при старте), срезание `/api`, SPA fallback, CORS, совмещённый домен с ботом.
5. `docker buildx imagetools inspect` / запрос к ghcr с анонимным токеном: digest и список тегов обоих образов; наличие arm64 у кабинета.
6. Токен панели 3.4.x: создание в Settings -> API Tokens, формат, достаточно ли ограниченных scope (пресет коммерческого бота), `REMNAWAVE_API_URL=http://remnawave:3000` и https-домен.
7. Какие именно поля `.env.example` v5.3.0 дают `int_parsing` (повтор на стенде) и подтверждение, что без них валидация проходит.
8. Права `./uploads` (uid 1000) и запись в `logs/data`.
9. Вебхук панели -> бот (`REMNAWAVE_WEBHOOK_*`): GET по URL, подпись HMAC на реальном событии.
10. Использование `WEBHOOK_DROP_PENDING_UPDATES` (в `set_webhook` жёстко `False`).

## Права токена панели для бота

Дата: 2026-12-14. Каталог: `docs/m3/remnawave-3.4.11-scopes.tsv` (197 эндпоинтов, стенд 3.4.11). Код: `https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot/blob/v5.3.0/app/external/remnawave_api.py` (клиент, класс `RemnaWaveAPI`) и `.../app/services/remnawave_service.py` (вызывающий слой).

**Ограничения метода (важно).** Инструмент чтения возвращал файл пересказом без номеров строк, поэтому ссылки даны на файл и функцию (имя функции находится поиском по файлу), номера строк НЕ подтверждены. `remnawave_api.py` прочитан целиком (кроме хвоста `test_api_connection`); `remnawave_service.py` только первые ~100 тыс. из 168 тыс. символов; остальные модули бота (хендлеры, `app/webapi`, cabinet, sync-сервисы) на прямые `/api/...` вызовы панели НЕ сканировались. Все вызовы панели идут через `RemnaWaveAPI`, но это не проверено grep'ом по всему репозиторию.

**Проверка модели прав по каталогу.** В каталоге каждый ключ имеет вид `<ресурс>:<действие>` и ровно один вид, read или write; для каждого ресурса есть эндпоинты обоих видов или одного. Значит `<ресурс>:read` = все ключи ресурса вида read, `<ресурс>:write` = вида write, `<ресурс>:*` = оба (это вывод из каталога, а не из документации панели). Нюанс: ресурс `subscription-template` (единственное число) и `subscription-templates` в пути; `users:resolve`, `connections:*-geocheck`, `bandwidth-stats:node-usage` (POST) имеют вид read несмотря на POST. Принимает ли панель точечные ключи (`users:create`) в токене и как проверяются права: контракт `@remnawave/backend-contract` 3.4.x на unpkg не искал (не проверено); точечные ключи в каталоге есть (все 197), но для Orbit использовать уровень ресурса.

### Вызовы бота -> ключи каталога

| Функция бота (`remnawave_api.py`) | Метод, путь | Ключ каталога |
|---|---|---|
| `create_user` | POST `/api/users` | `users:create` |
| `get_user_by_id` / `by_short_uuid` / `by_username` | GET `/api/users/{id}`, `/by-short-uuid/..`, `/by-username/..` | `users:by-id` / `by-short-uuid` / `by-username` |
| `resolve_user` | POST `/api/users/resolve` | `users:resolve` |
| `get_all_users_page_stream` | GET `/api/users/stream` | `users:stream` |
| `get_all_users`, `get_users_by_last_online` | GET `/api/users` | `users:list` |
| `get_subscription_request_history` | GET `/api/users/{id}/subscription-request-history` | `users:subscription-request-history` |
| `update_user` | PATCH `/api/users` | `users:update` |
| `delete_user` | DELETE `/api/users/{id}` | `users:delete` |
| `enable_user`/`disable_user`/`reset_user_traffic`/`extend_user_expiration`/`revoke_user_subscription` | POST `/api/users/{id}/actions/{enable,disable,reset-traffic,extend,revoke}` | `users:enable`/`disable`/`reset-traffic`/`extend`/`revoke-subscription` |
| `get_user_accessible_nodes` | GET `/api/users/{id}/accessible-nodes` | `users:accessible-nodes` |
| `get_internal_squads`, `get_internal_squad_by_uuid`, `get_internal_squad_accessible_nodes` | GET `/api/internal-squads[/{uuid}[/accessible-nodes]]` | `internal-squads:list`/`get`/`accessible-nodes` |
| `create/update/delete_internal_squad`, `add/remove_(many_)users_*_internal_squad`, `reorder_internal_squads` | POST/PATCH/DELETE `/api/internal-squads...` | `internal-squads:create`/`update`/`delete`/`add-users`/`remove-users`/`add-many-users`/`remove-many-users`/`reorder` (write) |
| `get_external_squads`, `get_external_squad_by_uuid` | GET `/api/external-squads[/{uuid}]` | `external-squads:list`/`get` |
| `create/update/delete_external_squad`, `add/remove_users_*_external_squad`, `reorder_external_squads` | POST/PATCH/DELETE `/api/external-squads...` | `external-squads:create`/`update`/`delete`/`add-users`/`remove-users`/`reorder` (write) |
| `get_all_nodes`, `get_node_by_uuid` | GET `/api/nodes[/{uuid}]` | `nodes:list`/`get` |
| `enable_node`/`disable_node`/`restart_node`/`restart_all_nodes` | POST `/api/nodes/{uuid}/actions/{enable,disable,restart}`, `/api/nodes/actions/restart-all` | `nodes:enable`/`disable`/`restart`/`restart-all` (write) |
| `get_all_hosts` | GET `/api/hosts` | `hosts:list` |
| `get_subscription_links_by_short_uuid` | GET `/api/subscriptions/by-short-uuid/{short_uuid}` | `subscriptions:by-short-uuid-protected` |
| `get_system_stats`, `get_health`, `get_system_metadata`, `get_bandwidth_stats`, `get_nodes_statistics`, `get_stats_recap`, `get_nodes_metrics` | GET `/api/system/{stats,health,metadata,stats/bandwidth,stats/nodes,stats/recap,nodes/metrics}` | `system:stats`/`remnawave-health`/`metadata`/`bandwidth-stats`/`nodes-statistics`/`recap`/`nodes-metrics` (read) |
| `get_hwid_top_users`, `get_hwid_devices_stats`, `get_all_hwid_devices`, `get_user_devices`/`get_user_devices_all` | GET `/api/hwid/devices/{top-users,stats}`, `/api/hwid/devices`, `/api/hwid/devices/{id}` | `hwid-user-devices:top-users`/`stats`/`list`/`list-by-user` (read) |
| `reset_user_devices`, `remove_device` | POST `/api/hwid/devices/delete-all`, `/delete` | `hwid-user-devices:delete-all`/`delete` (write) |
| `get_subscription_request_stats` | GET `/api/subscription-request-history/stats` | `subscription-request-history:stats` |
| `get_bandwidth_stats_nodes`, `_node_users`, `_nodes_usage`, `get_bandwidth_stats_user` | GET `/api/bandwidth-stats/nodes`, `/nodes/{uuid}/users`, `/users/{id}`; POST `/nodes/usage` | `bandwidth-stats:nodes-usage`/`node-users-usage`/`user-usage`/`node-usage` (read) |
| `request_node_geocheck`, `get_node_geocheck_result` | POST/GET `/api/connections/geocheck/{nodeUuid|jobId}` | `connections:geocheck`, `connections:geocheck-result` (оба read) |
| `get/create/update/delete/reorder/clone_subscription_page_config(s)` | `/api/subscription-page-configs[...]` | `subscription-page-configs:list`/`get` (read), `create`/`update`/`delete`/`reorder`/`clone` (write) |

**Вызовы, которых нет в каталоге** (не требуют scope или не существуют в 3.4.11):
- GET `/api/sub/{short_uuid}/info` (`get_subscription_info`) и GET `/api/sub/{short_uuid}` (`get_public_subscription`, прямой `session.get`): публичные подписочные пути, в каталоге их нет (каталог содержит только `/api/subscriptions/...`). Работают без права токена или не существуют: не подтверждено, проверить на стенде.
- POST `/api/system/tools/happ/encrypt` (`_encrypt_via_panel`): в каталоге нет; по комментарию в коде удалён в Remnawave 2.8.0 (404). Функция шифрования ссылок Happ через панель в 3.4.11 не работает, не из-за прав.
- Встречаются только в docstring/комментариях, не как запросы: `/api/users/by-telegram-id`, `/api/users/by-email/{email}`. Если бот их вызывает, в каталоге их тоже нет (поиск по Telegram ID идёт через `users:list`/`stream`, не подтверждено).

### Минимальный набор уровня ресурса

Полный набор функций бота (включая админ-управление):
- `users:*` (используются и read, и write; сузить внутри ресурса нельзя)
- `internal-squads:*`
- `external-squads:*`
- `nodes:*` (read + enable/disable/restart/restart-all)
- `hwid-user-devices:*` (read + delete/delete-all)
- `subscription-page-configs:*`
- `hosts:read`
- `subscriptions:read`
- `system:read`
- `bandwidth-stats:read`
- `connections:read`
- `subscription-request-history:read`

Если админ-управление нодами/сквадами/конфигами страниц подписки через бота не нужно (только пользовательский сценарий: покупка, продление, синхронизация), реально необходимы: `users:*`, `internal-squads:read`, `external-squads:read`, `nodes:read`, `hosts:read`, `subscriptions:read`, `hwid-user-devices:*`; статистика и диагностика (`system:read`, `bandwidth-stats:read`, `subscription-request-history:read`, `connections:read`) нужны только админ-меню. Что именно из write-функций вызывается при обычной работе (а не из админ-меню), по сервисному слою не прослежено: не подтверждено.

### Сравнение с проверенным на стенде набором

Стенд: `users:*`, `subscriptions:read`, `nodes:read`, `internal-squads:read`, `external-squads:read`, `hosts:read`, `config-profiles:read`, `system:read`, `bandwidth-stats:read`, `hwid-user-devices:*`, `subscription-request-history:read`.
- Не хватает (для полного набора функций): `nodes:write` (включить/выключить/перезапустить ноду, перезапуск всех из админ-меню), `internal-squads:write` (`create_squad`/`update_squad`/`delete_squad`/`update_squad_inbounds` в `remnawave_service.py`, миграция пользователей между сквадами), `external-squads:write`, `connections:read` (GeoCheck: `request_node_geocheck`, `get_node_geocheck_result`), `subscription-page-configs:*`. Без них 403 получают соответствующие функции админ-меню; старт бота и «Синхронизация серверов» это не затрагивает (проверено на стенде).
- Лишнее: `config-profiles:read`. Вызовов `/api/config-profiles` в просмотренном коде не найдено (инбаунды сквадов задаются через `/api/internal-squads`). Не подтверждено, что он не нужен: остальные модули не сканировались; на стенде 403 без него не проверялся.
- `users:*`, `hwid-user-devices:*` нужны целиком (используются write-вызовы delete/delete-all, enable/disable/extend и т.д.). `hosts:read`, `subscriptions:read`, `system:read`, `bandwidth-stats:read`, `subscription-request-history:read` используются.

### Что проверить на стенде
1. Токен без `config-profiles:read`: старт, синхронизация, админ-меню; grep по всему репозиторию v5.3.0 на `/api/` и `_make_request` (нужна локальная копия; здесь без bash).
2. Добавить недостающие права и пройти админ-функции (нода, сквад, GeoCheck, страницы подписки); смотреть 403 в журнале панели.
3. Публичные `/api/sub/...`: работают ли без токена на 3.4.11.
4. Принимает ли панель точечные ключи в токене (контракт `@remnawave/backend-contract` 3.4.x на unpkg не проверялся).

Запасной вариант (ТЗ 21.1): если набор не подтверждается, выдавать полный токен, как в M2.
