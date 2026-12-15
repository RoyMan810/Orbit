# M3: результаты на стенде

Перед проверками со всех VM снят снимок `pre-M3` (14.12.2026; VM выключены, первая попытка живого снимка прервалась вместе с сессией и следов не оставила).

## Этап 0. Проверки до кода

### Komodo 2.3.4 (orbit-main, стек `t3-probe`, Variable `T3_SECRET`; после проверки удалены)

| № | Что | Итог |
| --- | --- | --- |
| K1 | `DeployStackIfChanged`, если изменилось только значение секретной Variable из `environment` | **Не видит**: Update не создаётся ни без изменений, ни после `UpdateVariableValue`. План Orbit должен сам перезапускать роли, чей секрет сменился |
| K2 | `[[ИМЯ]]` в файле из `config_files` (записан `WriteStackFileContents`) | **Не подставляется**: файл на сервере содержит `[[T3_SECRET]]` буквально. Подстановка только в `environment` (`.env`) и командах |
| K3 | `[[ИМЯ]]` в `pre_deploy` (`shell_mode: true`) | Подставляется. В логах Update команда показана с `<T3_SECRET>` вместо значения, значение в теле Update не встречается |
| K4 | Многострочное значение Variable | **400** `Failed to validate variable value: Control character at index 5`. PEM хранится в base64 одной строкой |
| K5 | Доставка ключа: Variable = base64(PEM), `pre_deploy`: `umask 077 && mkdir -p certs/<домен> && printf %s [[VAR]] \| base64 -d > certs/<домен>/privkey.pem` | Работает: sha256 файла совпал с исходным, права 600, каталог 700, владелец root; в логах `<T3_SECRET>` |
| K6 | `DeployStack` без изменений compose и `.env` | Контейнер не пересоздаётся (`Container ... Running`). Изменение `.env` пересоздаёт контейнер |
| K7 | Файлы, записанные `WriteStackFileContents` и `.env` | Права 600, владелец root. Содержимое файла видно в логах Update (`File contents to write`): секреты так писать нельзя |
| K8 | `GetVariable` несуществующей Variable | **500** `{"error":"no variable found with given name: <ИМЯ>"}`: тот же статус, что у недействительного JWT; «нет Variable» различается только по тексту ошибки |
| K9 | `UpdateStack` с полным `GetStack().config` (42 поля, стек t3-bot) | 200, конфигурация принята: откат ingress.switch может отдавать сохранённый config целиком |
| K10 | Первый `DeployStack` бота Bedolaga (compose up ждёт healthy PostgreSQL и Redis) на orbit-main, 15.12.2026 | Update `success:false`, этап «Task Error»: «Timed out waiting for message … deadline has elapsed» (текст с HTML-разметкой), websocket Periphery переподключается; compose up на сервере при этом продолжается и завершается (следующий DeployStack: контейнеры уже Running, 5,6 с). Orbit считает такой ответ исходом «неизвестно» и сверяет повтором |
| K11 | Терминал Komodo (`/terminal/execute`) на сервере контроллера: `curl --resolve <домен>:443:127.0.0.1`, 15.12.2026 | Всегда `000`, и при nginx, и при Caddy: periphery по официальному compose Komodo в мостовой сети `komodo_default`, 127.0.0.1:443 хоста из неё недоступен. Смена ingress на Caddy поэтому откатилась на nginx (откат отработал верно) | Проверку сайтов после смены ingress делает процесс Orbit по HTTPS с SNI домена: контроллер на 127.0.0.1 (Orbit в сети хоста), остальные серверы по адресу из топологии |

Следствия для задач: T3 (смена секрета → принудительный деплой ролей, которые его используют, в плане), T6 (ключ своего сертификата: Variable в base64 и `pre_deploy`, затем перезагрузка ingress без перезапуска контейнера).

### Remnawave 3.4.11: токен для бота (orbit-main, панель M2)

| № | Что | Итог |
| --- | --- | --- |
| R1 | `GET /api/tokens/scopes` (JWT администратора) | `wildcard: "*"`, 21 ресурс, 197 эндпоинтов; права ресурса `<ресурс>:*`, `:read`, `:write`. Каталог: docs/m3/remnawave-3.4.11-scopes.tsv |
| R2 | `POST /api/tokens` `{name: "orbit-bedolaga-bot", scopes, expiresInDays: 3650}` | 201, ответ `{uuid, name, expireAt, scopes, token}`. `GET /api/tokens` отдаёт `response.tokens[]` |
| R3 | Бот с токеном users:\*, subscriptions:read, nodes:read, internal-squads:read, external-squads:read, hosts:read, config-profiles:read, system:read, bandwidth-stats:read, hwid-user-devices:\*, subscription-request-history:read | Старт без 403 в журнале панели, «Синхронизация серверов из RemnaWave — Готово». Достаточность для всех функций бота сверяется по коду (research-bedolaga.md) |

### Bedolaga v5.3.0 и кабинет 1.83.0 (orbit-main рядом с панелью, стек Komodo `t3-bot`)

| № | Что | Итог |
| --- | --- | --- |
| B1 | Digest образов | бот `ghcr.io/bedolaga-dev/remnawave-bedolaga-telegram-bot:v5.3.0@sha256:5b2eeee7ec2e742dbd1b20d66e5a6fb2ee76b3bb6b45d2d2def9644c340b9b7d` (совпал с M0); кабинет `ghcr.io/bedolaga-dev/bedolaga-cabinet:1.83.0@sha256:63b4cf143008242858d9419712bf3fe172f0b3607b0d8fbc7a27e26d71428a77`; `postgres:18-alpine@sha256:160c9d77c84f677c94b26bd4756374f9e5a482a2d225b727776e4d8ad864bf58`; `redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe` (все linux/amd64) |
| B2 | Что официальный `docker-compose.local.yml` берёт из клона репозитория | `./locales`, `./vpn_logo.png` есть в образе (`/app/locales`, `/app/vpn_logo.png`): монтирование не нужно. `docker/postgres/pg-upgrade-guard.sh` монтируется в postgres: берётся из образа бота того же digest (`docker run --rm --entrypoint cat <образ> /app/docker/postgres/pg-upgrade-guard.sh`), sha256 совпал с файлом тега v5.3.0. Лицензия Bedolaga с Commons Clause: файл в репозиторий Orbit не копируется |
| B3 | Пользователь образа бота | `app` uid 1000: `logs`, `data/backups`, `data/referral_qr`, `uploads` создаются и отдаются 1000:1000 в `pre_deploy` |
| B4 | Минимальный `.env` (BOT_TOKEN, ADMIN_IDS, BOT_RUN_MODE=polling, REMNAWAVE_API_URL=http://remnawave:3000, REMNAWAVE_API_KEY, REMNAWAVE_AUTH_TYPE=api_key, DATABASE_MODE=postgresql, POSTGRES_*, WEB_API_*, CABINET_*), остальное по умолчанию | Старт без ошибок проверки настроек, миграции Alembic на пустой БД 2,24 с, polling, контейнер healthy. Сеть `remnawave-network` с `external: true` |
| B5 | Порт веб-сервера бота | По умолчанию 8080, а **127.0.0.1:8080 на сервере контроллера занят Orbit** (встроенная роль controller). На пробе `WEB_API_PORT=8088`. Решение: порт в форме модуля, по умолчанию 8080, конфликт ловит R5 (ADR 0004) |
| B6 | Маршруты 8080 (`WEB_API_ENABLED=true`, polling) | `/health` 200 и `/health/unified` 200 без `X-API-Key`; `/cabinet/branding` 200; `/webhook` 404 (режим polling); `/docs` 404 |
| B7 | Кабинет 1.83.0 | Образ nginx, entrypoint `/docker-entrypoint.sh` (стандартные скрипты nginx, своих нет: подстановки `index.html` при старте не найдено), порт 80, USER не задан. SPA fallback внутри: `/`, `/login`, `/любой/путь` → 200 text/html; `/api/...` внутри кабинета тоже отдаёт index.html, поэтому `/api/` обязан проксировать ingress; нет файла `/assets/...` → 404 |
| R4 | Вызовы панели в коде бота (grep `/api/` по `/app/app` в образе v5.3.0 того же digest) | Ресурсы панели: users, internal-squads, external-squads (в т. ч. bulk-actions и reorder), nodes (enable, disable, restart), hwid-user-devices, subscription-page-configs (create, clone, reorder), hosts, subscriptions (by-short-uuid), system (health, stats, metrics), bandwidth-stats, connections (geocheck), config-profiles (`/inbounds`), subscription-request-history (stats). Пути `/api/agents`, `/api/ban`, `/api/punishments`, `/api/traffic`, `/api/stats`, `/api/settings` относятся к другим интеграциям бота, не к панели. Права токена бота: `users:*`, `internal-squads:*`, `external-squads:*`, `nodes:*`, `hwid-user-devices:*`, `subscription-page-configs:*`, `hosts:read`, `subscriptions:read`, `system:read`, `bandwidth-stats:read`, `connections:read`, `config-profiles:read`, `subscription-request-history:read`. Набор объявляет модуль-потребитель в `requires[].scopes`, хук grant поставщика его выпускает |
| R5 | Удаление токена панели: `DELETE /api/tokens/{uuid}` (JWT администратора) | 204 без тела; токен исчезает из `GET /api/tokens`, запрос с ним после удаления → 403. Повтор grant может удалить прежние токены с тем же именем до выпуска нового. Элемент `response.tokens[]`: `uuid`, `name`, `expireAt`, `scopes`, `createdAt`, `updatedAt` (сам токен в списке не отдаётся) |

### Caddy 2.11.9 (orbit-node2, `/opt/t3-caddy`, host-сеть, свой сертификат лабораторного УЦ на `c1|c2.m3.lab.internal`)

| № | Что | Итог |
| --- | --- | --- |
| C1 | `admin unix//run/caddy/admin.sock` (каталог `./run` смонтирован в `/run/caddy`) | Работает: «admin endpoint started address=unix//run/caddy/admin.sock», порт 2019 не слушается. `caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --address unix//run/caddy/admin.sock` → код 0 |
| C2 | `servers { protocols h1 h2 }` | Слушаются только 80/tcp и 443/tcp (UDP 443 нет) |
| C3 | Неизвестный SNI и запрос без SNI при своём сертификате | Рукопожатие отклонено: `tlsv1 alert internal error` (alert 80), сертификат не отдаётся. Аналог `ssl_reject_handshake` |
| C4 | `auto_https disable_redirects` + `http:// { abort }` | Запрос на 80 закрыт без ответа (curl код 52, пустой ответ). Выпуск ACME HTTP-01 при этом не проверен (нет публичного адреса, проверка на VPS) |
| C5 | Заголовки к upstream | Caddy сам ставит `X-Forwarded-For` (поддельный клиентский заменяется настоящим адресом), `X-Forwarded-Proto: https`, Host без изменений; `X-Real-IP` и `X-Forwarded-Port` через `header_up X-Real-IP {remote_host}`, `header_up X-Forwarded-Port 443` |
| C6 | `handle_path /api/* { reverse_proxy ... }` | Префикс срезается: `/api/cabinet/x?q=1` → `/cabinet/x?q=1` |
| C7 | Ограничение по адресам: `@denied not remote_ip <allow> 127.0.0.1 ::1` + `respond @denied 403` в `handle`, перед ним `handle /ws/periphery*` | С хоста (не в allow) `/` → 403, `/ws/periphery` → 200 |
| C8 | IPv6 | Без `bind` слушает `*:443`, запрос на `[::1]` проходит |
| C9 | `caddy validate` | Корректный файл: «Valid configuration», код 0. Синтаксическая ошибка или отсутствующий файл сертификата: код 1 сразу |
| C10 | **`caddy reload` с ошибочной конфигурацией без `grace_period`** | **Висит** (убит по таймауту через 410 с), старая конфигурация продолжает работать. В журнале «servers shutting down with eternal grace period». С глобальным `grace_period 10s` неудачный reload сразу возвращает код 1, удачный проходит. Модуль: `grace_period` обязателен, перед reload всегда `caddy validate` |
