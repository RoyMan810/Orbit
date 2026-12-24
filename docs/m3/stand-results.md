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
| K12 | Смена ingress на контроллере (orbit-ctl, T2) и сразу следом на другом сервере, 15.12.2026 | Агенты Komodo на остальных серверах ходят к ядру через ingress контроллера и после его смены переподключаются; `DestroyStack` на main через 11 с упал: «Cannot send command when Server is unreachable or disabled». Orbit вернул на main прежний ingress | После смены ingress контроллера Orbit ждёт все серверы топологии в состоянии `Ok` (ListServers) два опроса подряд, до ~2 мин; не дождался: откат смены |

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
| B8 | Первый деплой бота на T2 (orbit-main, контроллер на orbit-ctl), 15.12.2026 | `DeployStack` вернулся, когда запустился контейнер бота (compose ждёт healthy PostgreSQL и Redis); веб-API ещё около 20 с отвечает 502 через ingress, хук health сразу получил 502 | health ждёт ответа 200 до ~90 с (30 попыток по 3 с), `hooks_timeout_s: 180` в манифесте |
| R4 | Вызовы панели в коде бота (grep `/api/` по `/app/app` в образе v5.3.0 того же digest) | Ресурсы панели: users, internal-squads, external-squads (в т. ч. bulk-actions и reorder), nodes (enable, disable, restart), hwid-user-devices, subscription-page-configs (create, clone, reorder), hosts, subscriptions (by-short-uuid), system (health, stats, metrics), bandwidth-stats, connections (geocheck), config-profiles (`/inbounds`), subscription-request-history (stats). Пути `/api/agents`, `/api/ban`, `/api/punishments`, `/api/traffic`, `/api/stats`, `/api/settings` относятся к другим интеграциям бота, не к панели. Права токена бота: `users:*`, `internal-squads:*`, `external-squads:*`, `nodes:*`, `hwid-user-devices:*`, `subscription-page-configs:*`, `hosts:read`, `subscriptions:read`, `system:read`, `bandwidth-stats:read`, `connections:read`, `config-profiles:read`, `subscription-request-history:read`. Набор объявляет модуль-потребитель в `requires[].scopes`, хук grant поставщика его выпускает |
| R5 | Удаление токена панели: `DELETE /api/tokens/{uuid}` (JWT администратора) | 204 без тела; токен исчезает из `GET /api/tokens`, запрос с ним после удаления → 403. Повтор grant может удалить прежние токены с тем же именем до выпуска нового. Элемент `response.tokens[]`: `uuid`, `name`, `expireAt`, `scopes`, `createdAt`, `updatedAt` (сам токен в списке не отдаётся) |

### Caddy 2.11.9 (orbit-node2, `/opt/t3-caddy`, host-сеть, свой сертификат лабораторного УЦ на `c1|c2.m3.lab.internal`)

| № | Что | Итог |
| --- | --- | --- |
| C1 | `admin unix//run/caddy/admin.sock` (каталог `./run` смонтирован в `/run/caddy`) | Работает: «admin endpoint started address=unix//run/caddy/admin.sock», порт 2019 не слушается. `caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --address unix//run/caddy/admin.sock` → код 0 |
| C2 | `servers { protocols h1 h2 }` | Слушаются только 80/tcp и 443/tcp (UDP 443 нет) |
| C3 | Неизвестный SNI и запрос без SNI при своём сертификате | Рукопожатие отклонено: `tlsv1 alert internal error` (alert 80), сертификат не отдаётся. Аналог `ssl_reject_handshake` |
| C4 | `auto_https disable_redirects` + `http:// { abort }` | Запрос на 80 закрыт без ответа (curl код 52, пустой ответ). Выпуску ACME это не мешает: проверено на VPS (раздел VPS) |
| C5 | Заголовки к upstream | Caddy сам ставит `X-Forwarded-For` (поддельный клиентский заменяется настоящим адресом), `X-Forwarded-Proto: https`, Host без изменений; `X-Real-IP` и `X-Forwarded-Port` через `header_up X-Real-IP {remote_host}`, `header_up X-Forwarded-Port 443` |
| C6 | `handle_path /api/* { reverse_proxy ... }` | Префикс срезается: `/api/cabinet/x?q=1` → `/cabinet/x?q=1` |
| C7 | Ограничение по адресам: `@denied not remote_ip <allow> 127.0.0.1 ::1` + `respond @denied 403` в `handle`, перед ним `handle /ws/periphery*` | С хоста (не в allow) `/` → 403, `/ws/periphery` → 200 |
| C8 | IPv6 | Без `bind` слушает `*:443`, запрос на `[::1]` проходит |
| C9 | `caddy validate` | Корректный файл: «Valid configuration», код 0. Синтаксическая ошибка или отсутствующий файл сертификата: код 1 сразу |
| C10 | **`caddy reload` с ошибочной конфигурацией без `grace_period`** | **Висит** (убит по таймауту через 410 с), старая конфигурация продолжает работать. В журнале «servers shutting down with eternal grace period». С глобальным `grace_period 10s` неудачный reload сразу возвращает код 1, удачный проходит. Модуль: `grace_period` обязателен, перед reload всегда `caddy validate` |

## A3. T1 на orbit-main (15.12.2026)

orbit-main откатан на `lab-base`. Установщик M3 запущен с образом, собранным на orbit-node2 (`docker build` из `git archive`, `docker save`, `--orbit-image-file`). Дальше всё делалось в Console через Brave (playwright-core, скрипты во временной папке сессии). Лабораторный УЦ добавлен в доверенные корневые сертификаты пользователя Windows, иначе Касперский блокирует сайты; после M3 его нужно удалить.

| Шаг | Результат |
|---|---|
| Мастер первого запуска, захват ingress контроллера | Прошёл. Orbit ходит в Komodo по `http://127.0.0.1:9120`, агентам и в интерфейсе показан публичный домен Komodo |
| Модули: remnawave, bedolaga (токен бота и ID администратора из `.env`, `web_api_port` 8088), ingress-nginx в режиме `custom`, четыре сертификата загружены через форму | В черновике только отметки «задан», значения в Variables Komodo |
| Топология с `web_api_port` 8080 | R5 «Смените порт роли "bot" (параметр bedolaga.config.web_api_port)» |
| Применение: panel, subscription-page, grant (токен `orbit-bedolaga-bot`, 13 scopes), bot, cabinet | Успех после двух ручных шагов (ниже). Повторный план пуст |
| Сайты в Brave (nginx) | panel, cabinet, `cabinet/api/cabinet/branding` (JSON), `bot/health` (5.3.0), orbit, komodo отвечают 200, сертификаты лабораторного УЦ; подписка monitor через sub отдаёт `ss://` |
| Без Subscription Page: роль убрана в Топологии | Опасный шаг удаления стека с подтверждением, панель и nginx перестроены; повторный план пуст, домен sub больше не обслуживается |
| Смена ingress nginx → Caddy (снимок `a3-nginx` перед этим) | Первая попытка откатилась на nginx: проверка сайтов шла через терминал Komodo (K11). Откат отработал верно, процедура `failed` с понятным текстом. После исправления 417d078 смена прошла за 19 с, повторный план пуст |
| Сайты в Brave (Caddy) | Те же ответы, что на nginx. Маршрут `/api/` кабинета к боту под Caddy работает. Порт 80 в режиме `custom` закрыт (`abort`) |
| Subscription Page обратно, на Caddy | Применение успешно, health подписки прошёл, подписка monitor через sub отдаёт `ss://` |

Отступление от A18, как в M2: хост и сквад `orbit-monitor` для пользователя monitor созданы через API панели. Это настройка самой панели Remnawave (ТЗ 8.2), а не Orbit; без них health подписки честно сообщает о заглушках.

Найдено и исправлено на приёмке: K10 (тайм-аут сообщения Komodo при первом деплое бота считается исходом «неизвестно»), K11 (проверка сайтов после смены ingress), пустые кнопки RJSF у словарей (теперь подписаны), ложное «сменился секрет» при первом деплое.

## A4. T2 на orbit-ctl, orbit-main, orbit-node1, orbit-node2 (15.12.2026)

Четыре VM откатаны на `lab-base`. Подготовка стенда, а не настройка Orbit (в реальной установке её дают публичный DNS и публичный УЦ): на VM записи `/etc/hosts` (orbit и komodo на orbit-ctl, panel, sub, bot, cabinet на orbit-main) и лабораторный УЦ в системном хранилище. Установщик M3 на orbit-ctl, мастер, затем всё в Console через Brave.

| Шаг | Результат |
|---|---|
| A2: «Получить команду» для main, node1, node2, выполнить от root | Docker по `get.docker.com`, агент Komodo `active`; в Console все четыре сервера «в сети» |
| Топология: node1 без адреса, затем с адресом «not an address!» | R1 на `servers[2].address` с понятным текстом в обоих случаях, до применения |
| Порт бота 8080 (по умолчанию) на main | R5 не срабатывает: Orbit на другом сервере |
| main: ingress, panel, subscription-page, bot, cabinet | Применено. Health бота сначала упал 502 (B8, исправлено: ожидание готовности) |
| Ноды с профилем Default-Profile | Сначала wire упал «Не выбран профиль»: форма показывала профиль, но не сохраняла его. Исправлено: профиль обязателен в схеме и проверяется в Топологии, форма не показывает несохранённое значение. Повторный план после сбоя wire повторял только health; исправлено: повторяет и wire. После исправлений обе ноды `connected` |
| Сайты в Brave (nginx) | panel, cabinet, `/api/` кабинета, `bot/health`, orbit, komodo отвечают 200 |
| Подписка monitor через sub | 200, обе ноды: `192.168.56.21#node1`, `192.168.56.22#node2` |
| Без Subscription Page | Опасное удаление стека с подтверждением, повторный план пуст, sub не обслуживается |
| Смена ingress на Caddy на ctl и main одним планом | Первая попытка: смена на ctl прошла, на main упала «Server is unreachable» (K12), main возвращён на nginx. После исправления: обе смены прошли, повторный план пуст |
| Сайты и подписка на Caddy, Subscription Page возвращена | Всё как на nginx; ноды `connected`, подписка с обеими нодами |
| Агенты Komodo через Caddy контроллера | Перезагрузка Caddy на ctl (reload) агентов не оборвала: после смены ingress переподключений в журнале periphery нет. Под nginx агенты раз в несколько минут переподключаются («peer closed connection without sending TLS close_notify», поведение M2) |

Отступление от A18 то же, что в A3: хосты node1 и node2 и сквад `orbit-monitor` созданы через API панели (настройка Remnawave, ТЗ 8.2).

Наблюдение: Caddy отвечает пустым 200 на имя, для которого у него есть сертификат, но нет сайта (на стенде сертификат контроллера из M2 содержит и panel, и sub). nginx такое соединение отвергает. На работу сайтов не влияет.

Аварийное выключение: во время живого снимка `a4-nginx` все четыре VM выключились (VBoxManage вернул код 4 без текста). Снимки main, node1, node2 сняты после этого с выключенных VM; после включения стенд поднялся сам, план пуст.

## VPS: webhook бота и боевой ACME Caddy (15.12.2026)

Временный VPS заказчика (публичный IP, домены `orbit`, `komodo`, `panel`, `bot`, `cabinet`, `sub` в тестовой зоне заказчика). Orbit M2 удалён, установщик M3 с `--acme-email`, образ `orbit:m3-e8e6fbb` собран на VPS. Мастер, затем всё в Console через Brave. Тестовый бот тот же, что на стенде: на время проверки бот стенда остановлен (Telegram не даёт одному боту одновременно polling и webhook).

| Шаг | Результат |
|---|---|
| Установщик, мастер, захват контроллера | Сертификаты Let's Encrypt на orbit и komodo, план захвата применён, повторный план пуст |
| T1 на nginx (ACME HTTP-01): panel, subscription-page, bot (`run_mode: webhook`, порт веб-API 8088 из-за Orbit на 8080, R5), cabinet | Health subscription-page упал: подписка monitor содержит только заглушки (на VPS нет нод, честный статус). Роль убрана (опасное удаление стека с подтверждением), остальное применено, повторный план пуст |
| Grant | Хук grant панели выдал боту `REMNAWAVE_API_KEY`, бот синхронизируется с панелью |
| `getWebhookInfo` | `url` `https://bot.example.com/webhook`, `ip_address` VPS, `has_custom_certificate: false`, `pending_update_count: 0`, ошибок доставки нет. Закрывает пункт ТЗ 21.1 «webhook бота» |
| POST на `/webhook` с неверным или без `X-Telegram-Bot-Api-Secret-Token` | 401 |
| Сертификаты nginx | Let's Encrypt на bot, cabinet, panel; `cabinet/api/health` 200 |
| Смена ingress nginx → Caddy (ACME, боевой Let's Encrypt) | Опасный шаг с подтверждением, весь план около 60 с вместе с выпуском; проверка сайтов дождалась выпуска (CHECK_ATTEMPTS около 2 мин хватило). Caddy получил свои сертификаты на все 5 доменов, повторный план пуст |
| После смены | Сертификаты от Caddy (свежая дата выпуска), webhook работает (тот же `getWebhookInfo`, 401 на неверный секрет), кабинет и `/api/` 200. Порт 80 на имя сайта обрывает соединение (`abort` из шаблона, ACME HTTP-01 Caddy обслуживает сам) |
| Возврат стенда | Бот на VPS остановлен, при остановке Bedolaga сам снял webhook (`deleteWebhook`: «already deleted»). Бот стенда запущен, «Aiogram polling запущен», конфликтов 409 нет |

Заказчик 15.12.2026 подтвердил: тестовое сообщение от бота приходит. Входящая доставка сообщения пользователя через webhook отдельно не проверялась; `getWebhookInfo` без ошибок и 401 на чужой секрет подтверждают путь косвенно.
