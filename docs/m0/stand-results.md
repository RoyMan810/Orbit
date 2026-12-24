# Результаты стенда M0

Журнал проверок на стенде VirtualBox (стенд: [docs/stand.md](../stand.md)). ID проверок (С-П<N>-<k>) взяты из плана стенда, который удалён после M0 и остался в истории git.

## Подготовка (13.12.2026)

Docker Engine 28.5.2, Compose 5.8.1, ufw 0.36.2 на всех пяти VM (репозиторий download.docker.com, пакеты `docker-ce`/`docker-ce-cli` закреплены `apt-mark hold`).

## Фаза A. Ворота без AVX (П7)

Compose: официальный `compose/ferretdb.compose.yaml` и `compose.env` из тега `v2.3.4` репозитория moghtech/komodo. Изменения: теги образов, случайные секреты, `KOMODO_HOST`, имя первого сервера.

| ID | Итог | Доказательство |
|---|---|---|
| С-П7-1 | подтверждено | ctl в VirtualBox 7.2.22, AVX/AVX2 скрыты через `VBoxInternal/CPUM/IsaExts/AVX{,2}=0` (поверх Hyper-V работает) |
| С-П7-2 | подтверждено | `grep -c -w avx /proc/cpuinfo` = 0; SSE4.2 и POPCNT есть |
| С-П7-3 | **подтверждено** | `postgres-documentdb:17-0.107.0-ferretdb-2.7.0`, `ferretdb:2.7.0` (тег существует, `docker pull` прошёл), `komodo-core:2.3.4`, `komodo-periphery:2.3.4`: все Up, FerretDB `healthy`, в логах 0 строк `illegal\|SIGILL\|signal 4`. Через API: `POST /auth/login/LoginLocalUser` → `{"type":"Jwt","data":{"jwt":…}}`; `/read/ListServers` → сервер `ctl` в состоянии `Ok`; `/write/CreateStack` создал стек, `/read/ListStacks` его вернул |
| С-П7-4 | подтверждено | `docker run --rm mongo:8 mongod --version` → exit 132 и «MongoDB 5.0+ requires a CPU with AVX support» |
| С-П7-9 | частично | простой, 1 агент: core 48 МБ, ferretdb 32 МБ, postgres 68 МБ, periphery 20 МБ, CPU < 5 %. Замер под нагрузкой с 4 агентами после фазы B |

Находки:
- **Гонка при первом старте.** Core стартовал раньше, чем postgres закончил инициализацию, получил `SCRAM failure` при создании индексов и завершился; `restart: unless-stopped` поднял его, вторая попытка прошла. В официальном compose нет healthcheck у postgres, `depends_on` ждёт только запуска контейнера. Для шаблона контроллера Orbit: healthcheck у postgres и `depends_on: condition: service_healthy`.
- Путь входа `POST /auth/login/LoginLocalUser` (вывод П2-1) подтверждён на стенде.
- Ключ Core выводится в лог при старте (`Public Key: …`), это публичный ключ, не секрет.

Секреты стенда лежат только на ctl в `~/komodo/compose.env` (права 600).

## Фаза B. Агенты за Caddy на одном домене (П11)

Caddy v2.11.9 (`caddy:2`) в сети `komodo_default` на ctl, `komodo.lab.internal { tls internal; reverse_proxy core:9120 }`, порты 80/443. Корневой сертификат Caddy добавлен в системное хранилище на main, node1, node2, mon (`/usr/local/share/ca-certificates`, `update-ca-certificates`). Periphery v2.3.4 как служба systemd, установка:
`setup-periphery.py --version v2.3.4 --config-url …/v2.3.4/config/periphery.config.toml --core-address https://komodo.lab.internal --connect-as <host> --onboarding-key O_…` (скрипт из тега v2.3.4).

| ID | Итог | Доказательство |
|---|---|---|
| С-П11-1 | **подтверждено** | 4 агента подключились к `wss://komodo.lab.internal/ws/periphery?server=<host>` через 443, в журнале Caddy `GET /ws/periphery` → 101; в Core `ListServers`: ctl, main, node1, node2, mon = `Ok`. Отдельный порт агентов не нужен |
| С-СТ-1 | подтверждено | Periphery принимает сертификат `tls internal`, если корень Caddy лежит в системном хранилище ОС; `core_tls_insecure_skip_verify` не понадобился |
| С-П11-2 | подтверждено | один `reverse_proxy` без доп. настроек: `/ws/update` → 101, агенты → 101, UI → 200 |
| С-П11-3 | подтверждено | `header_up Host` не нужен (Core в Docker-сети, обращение по имени сервиса `core:9120`) |
| С-П11-4 | подтверждено | без `stream_close_delay`: `caddy reload` рвёт соединение агента, повторный вход через ~0,1 с. С `stream_close_delay 5m` reload проходит без разрыва. Перезапуск контейнера Caddy: разрыв, повторный вход через ~5 с (`tls handshake eof`, затем цикл повторов) |
| С-П11-5 | **частично** | обход `/ws/periphery` при защищённом UI работает (агент подключился). Но `basic_auth` несовместим с Komodo: клиент Komodo шлёт JWT в заголовке `Authorization`, Caddy отвечает 401; Basic-заголовок Core пытается разобрать как свои учётные данные (500 «Invalid user credentials»). Защита UI на уровне Caddy только через forward_auth на cookie или ограничение по IP |
| С-П11-6 | подтверждено | Core слушает `http://[::]:9120` (журнал старта), `KOMODO_HOST` задаётся в compose.env |
| С-П11-7 | подтверждено | onboarding key удалён в Core (`DeleteOnboardingKey`, `ListOnboardingKeys` = `[]`), перезапуск Periphery на mon и node2: вход по своей паре ключей |
| С-П7-9 | частично | с 5 агентами в простое: core 49 МБ, ferretdb 33 МБ, postgres 72 МБ, caddy 14 МБ, CPU < 1 % |

Находки:
- **`setup-periphery.py` не фиксирует версию сам.** Даже из тега v2.3.4 он по умолчанию качает бинарник последнего релиза (`api.github.com/.../releases/latest`) и шаблон конфигурации из ветки `main`. Для воспроизводимой установки Orbit обязан передавать `--version` и `--config-url`.
- Скрипт не включает автозапуск (`systemctl enable periphery` нужно выполнить отдельно).
- **Onboarding key остаётся в `/etc/komodo/periphery.config.toml` с правами 644** после регистрации. Orbit должен выпускать ключ с коротким `expires` и удалять его в Core после подключения сервера (и/или убирать строку из конфигурации).
- Агент хранит ключи в `/etc/komodo/keys/` (600): `periphery.key`, `periphery.pub`, `core.pub`.
- Однофайловый bind-mount Caddyfile ломается при замене файла (`sed -i` меняет inode, контейнер видит старый файл, reload пишет «config is unchanged»). В шаблоне монтировать каталог конфигурации.
- Запросы `CreateOnboardingKey` (только админ; поля `name`, `expires`, `tags`, `privileged`, `copy_server`, `create_builder`; ответ `private_key` с префиксом `O_`), `DeleteOnboardingKey` (по `public_key`), `ListOnboardingKeys`: сверены с типами `komodo_client` 2.3.2 и вызваны на стенде.

## Фаза B-nginx. Агенты Komodo за nginx (к CR-9)

Решение заказчика 13.12.2026: на общем сервере контроллер публикуется через ingress этого сервера (вариант 2), поэтому проверка П11 повторена для nginx. На ctl Caddy остановлен, `nginx:stable` (nginx/1.30.9) в сети `komodo_default`, порт 443, сертификат `komodo.lab.internal` подписан корнем Caddy (агенты ему уже доверяют). Конфигурация по документации nginx (https://nginx.org/en/docs/http/websocket.html):

```nginx
map $http_upgrade $connection_upgrade { default upgrade; "" close; }
server {
    listen 443 ssl;
    server_name komodo.lab.internal;
    location / {
        proxy_pass http://core:9120;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

| ID | Итог | Доказательство |
|---|---|---|
| С-N-1 | подтверждено | 4 агента переподключились к nginx сами (~20 с после смены прокси), в Core все `Ok` |
| С-N-2 | подтверждено | таймаут простоя: при `proxy_read_timeout` по умолчанию (60 с) за 3 мин ни одного разрыва, Komodo сам шлёт данные по соединению агента; увеличивать таймаут не нужно |
| С-N-3 | подтверждено | `nginx -s reload` при подключённых агентах: 0 разрывов. Открытые WebSocket остаются у старого рабочего процесса («shutting down»), он живёт, пока агент не отключится. В шаблоне задать `worker_shutdown_timeout`, тогда агенты переподключатся после него |
| С-N-4 | подтверждено | UI 200, `/ws/update` → 101 через тот же `location /` |

Что nginx требует сверх Caddy: явные заголовки `Upgrade`/`Connection` (документация nginx: hop-by-hop заголовки не передаются), сертификат и его продление (Caddy выпускает сам). `proxy_http_version 1.1` в nginx ≥ 1.29.7 стоит по умолчанию, в шаблоне оставлен явно для старых версий. После проверки на ctl снова Caddy.

## Фаза C, часть 1. API Komodo, права, секреты, вход (П1, П2)

Запросы и поля сверены с типами `komodo_client` 2.3.2 и `mogh_auth_client` 1.7.x (npm), вызваны на Core 2.3.4 (`read/GetVersion` → `2.3.4`).

| ID | Итог | Доказательство |
|---|---|---|
| С-П1-3 | **подтверждено** | `POST /terminal/execute` `{target:{type:"Server",params:{server}}, terminal, command, init:{command:"bash", recreate:"Always"}}`: ответ потоком строк по мере выполнения, последняя строка `__KOMODO_EXIT_CODE:<n>` (код 3 вернулся верно). stderr идёт в том же потоке, отличить нельзя. 1,6 МБ / 250 000 строк без потерь. Команды выполняются от root. Без `recreate:"Always"` терминал с тем же именем хранит состояние (каталог, переменные) между вызовами |
| С-П1-4 | **подтверждено** | service user (`CreateServiceUser`, ключ `CreateApiKeyForServiceUser`, заголовки `x-api-key`/`x-api-secret`). Создать стек: без прав (по умолчанию `KOMODO_DISABLE_NON_ADMIN_CREATE=false`). Привязать стек к серверу: Server `Read` + specific `Attach` (уровень `Write` без `Attach` не помогает). Терминал: Server `Read` + specific `Terminal` (`Execute` без `Terminal` не помогает). Деплой своего стека: отдельных прав не нужно, создатель получает их сам. Отказ: 200/400 с текстом «Must have at least Read permissions, as well as these specific permissions: [Attach]» |
| С-П1-5 | **подтверждено, с оговоркой** | `CreateVariable {is_secret:true}`, в стеке `environment: APP_TOKEN=[[M0_SECRET]]`. Не-админ: `GetVariable` → `#################`, `ListVariables` без значения, `GetStack` → `[[M0_SECRET]]`. Журнал деплоя: `<M0_SECRET>`. Записи Update значения не содержат (и для админа). Админ видит значение через `GetVariable`. На сервере значение открытым текстом в `/etc/komodo/stacks/<stack>/.env` (root, 600) и в окружении контейнера |
| С-П1-6 | **подтверждено** | синхронизация из `file_contents` с одним стеком: `delete=false` → 1 Create, 0 Delete, `RunSync` создал стек и не тронул остальное. `delete=true` → 11 Delete: все 5 серверов, 2 стека, 3 процедуры, builder (не запускалась). `delete=true` + `match_tags:["orbit"]` → 0 Delete. В типах: `managed=true` всегда включает `delete` |
| С-П1-7 | частично | все вызванные запросы совпали с типами клиента 2.3.2 при Core 2.3.4; полной сверки нет |
| С-П2-1 | подтверждено | `POST /auth/login/LoginLocalUser` → `{"type":"Jwt","data":{"jwt":…}}` |
| С-П2-2 | **подтверждено, с оговорками** | подключение: `/auth/manage/BeginTotpEnrollment` (`uri`, `png`), `ConfirmTotpEnrollment {code}` → 10 кодов восстановления, `UnenrollTotp`. Вход: шаг 1 → `{"type":"Totp","data":{}}` и cookie `id` (`HttpOnly; Secure; SameSite=Lax; Domain=<KOMODO_HOST>; Max-Age=180`); шаг 2 `/auth/login/CompleteTotpLogin {code}` с этой cookie → JWT. Из серверного кода работает, если ходить на `KOMODO_HOST` по HTTPS (на `http://localhost:9120` cookie не сохраняется) |
| С-П2-4 | подтверждено | `GET /user` с `Authorization: Bearer <jwt>` и без схемы → 200 |
| С-П2-5 | подтверждено | при заданном `KOMODO_JWT_SECRET` JWT переживает перезапуск Core; смена секрета отзывает все JWT |
| С-П2-6 | **подтверждено, важно** | считаются только неудачные входы: 10 успешных подряд проходят; после 5 неудачных → 429 примерно на 15 с, в том числе для верного пароля. Ключ: IP прямого соседа, `X-Forwarded-For` не учитывается (за Caddy все клиенты в одном счётчике) |
| С-П2-3, С-П2-7 | не проверялись | passkey с другого origin и OIDC: по отчёту П2 passkeys не заявлять, OIDC-провайдера на стенде нет |

Находки:
- **Неверный TOTP-код завершает сессию второго шага**: после него и свежий верный код получает «TOTP login has not been initiated», нужен повторный шаг 1 с паролем. Счётчик «attempts remaining» уменьшается и на этих отказах.
- **Повтор TOTP-кода не запрещён**: один код сработал в двух разных входах в пределах окна 30 с.
- Окно второго шага 180 с (cookie), не 10 мин (П2 по коду библиотеки).
- Неверный или отозванный JWT получает **500**, не 401: Orbit должен считать 500 на `/user` признаком недействительного токена.
- После 5 неудачных входов любого пользователя вход блокируется для всех примерно на 15 с, потому что Komodo видит один IP (Orbit или Caddy). Orbit должен сам ограничивать попытки по настоящему IP клиента до обращения к Komodo.

## Фаза C, часть 2. Alerter Komodo (П10)

Приёмник-заглушка на ctl (`python3 http.server`, `10.10.0.10:8099`), alerter `Custom` с URL `http://10.10.0.10:8099/hook/[[ALERT_SECRET]]` (`ALERT_SECRET` секретная переменная). Интервал опроса Core 15 с.

| ID | Итог | Доказательство |
|---|---|---|
| С-П10-1 | **подтверждено** | тело: `{ts, resolved, level, target:{type,id}, data:{type, data:{…}}, resolved_ts}` (у событий с состоянием также `_id` тревоги). Пришли: `Test`; `ServerUnreachable` (CRITICAL, `data.err.error` с текстом ошибки WebSocket) после остановки Periphery на mon; `ServerMem` (WARNING, `used_gb`, `total_gb`) после `mem_warning=5` на node2; `StackStateChange` (`from: running`, `to: stopped`) после `docker kill` контейнера стека. В `data.data` есть `id`, `name`, `server_id`/`server_name` (для стеков) |
| С-П10-2 | подтверждено | отдельного `ContainerStateChange` для контейнера внутри стека нет, приходит только `StackStateChange`. Смена состояния стека передаётся разовым событием сразу с `resolved:true` (и при остановке, и при запуске), без `_id` |
| С-П10-3 | подтверждено | открытие `ServerUnreachable` и `ServerMem` через ~28 с (2 цикла по 15 с), закрытие на первом же хорошем цикле (~3 с после возврата порога). Закрытие приходит отдельным POST с `resolved:true`, `level:"OK"` |
| С-П10-4 | подтверждено | `[[ALERT_SECRET]]` подставляется в URL; `GetAlerter` и записи Update показывают `[[ALERT_SECRET]]`, не значение; смена значения переменной (`UpdateVariableValue`) сразу действует |
| С-П10-5 | **подтверждено: событие теряется** | приёмник выключен, Periphery на mon запущен: закрытие тревоги mon (01:10:45) не доставлено и после подъёма приёмника не повторено (наблюдали > 2 мин). Повторов доставки нет |
| С-П10-6 | не проверялось | `maintenance_windows` |

Находки:
- Потеря событий при недоступном приёмнике: Orbit обязан сверять открытые тревоги опросом `read/ListAlerts` (`resolved`, `resolved_ts`) после своего перезапуска и периодически, а не полагаться только на webhook.
- Попутно: кратковременный `ServerUnreachable` node2 (01:12, закрылся через ~80 с) без действий с нашей стороны; VM на 2 ГБ под нагрузкой хоста. Для порогов в ТЗ: одиночные обрывы агента бывают, учитывать гистерезис.
- Временная служба `systemd-run` удаляется после остановки (повторный `systemctl start` → «not found»): для заглушек стенда, не для Orbit.

## Фаза D, часть 1. Remnawave (П3)

main: панель `remnawave/backend:3.4.11` (compose `docker-compose-prod.yml` из тега 3.4.11, образ закреплён вместо `:3`), postgres 18.4, valkey 9; Caddy 2.11.9 (`tls internal`) для `panel.lab.internal` и `sub.lab.internal`. Ноды `remnawave/node:3.4.6` (последний релиз, в официальном compose `latest`) на node1 и node2, порт 2222. Subscription Page `remnawave/subscription-page:8.0.1` (релизов на GitHub нет, только теги). Секреты стенда в файлах 600 на main (`~/remnawave/{.env,admin.env,token.env}`, `~/subpage/.env`), в репозиторий не попадают.

| ID | Итог | Доказательство |
|---|---|---|
| С-П3-1 | **подтверждено, с оговоркой** | CR-1: `POST /api/auth/register` при пустой БД → 201 и JWT; повтор (другой логин) → 403; `auth/status` → `isRegisterAllowed:false`. **JWT админа работает только с заголовком `x-remnawave-client-type: browser`**, без него любой `/api/*` → 403 «For API requests you must create own API-token in the admin dashboard» (`RequestAuthService.verifyAdmin` в `dist/app.js`). С заголовком `POST /api/tokens {name, expiresInDays, scopes}` → 201, `response.token` (JWT, 228 символов). API-токен: разрешённые эндпоинты 200, без scope → 403 «Forbidden resource», `/api/tokens` → 403 (только админ) |
| С-П3-2 | подтверждено | `GET /api/tokens/scopes`: `{wildcard:"*", resources:[{resource, resourceScopes:["x:*","x:read","x:write"], endpoints:[{key,kind,method,path}]}]}`, 21 ресурс (в логе панели «197 endpoints, 261 grantable scopes»). **Без `scopes` токен получает `["*"]`**. `expiresInDays` обязателен и ≥1 (0 и пропуск → 400); `100000` → срок до 2300 г. Набор для Orbit на стенде: `nodes:*`, `keygen:read`, `config-profiles:read`, `users:*`, `subscriptions:read`, `system:read`, `internal-squads:read`, `hosts:read`; для создания сквада и хостов нужны `internal-squads:write`, `hosts:write` |
| С-П3-3 | **подтверждено, важно** | `/api/*` и `/api/sub/*` через Caddy работают. **Без `X-Forwarded-For`/`X-Forwarded-Proto` панель обрывает соединение** (прямой `http://127.0.0.1:3000` → код 000), с ними отвечает. Orbit обращается к панели через ingress или ставит эти заголовки сам |
| С-П3-4 | подтверждено | `GET /api/config-profiles/inbounds` (scope `config-profiles:read`): `uuid, tag, type, network, port, security, profileUuid, activeSquads, rawInbound`. Профиль с VLESS raw+Reality :443, VLESS xhttp+Reality :8443, `hysteria` (Xray, `version:2`) tls :8444 принят. Отдельного признака UDP нет: Hysteria видна по `type/network = hysteria`. **`rawInbound` отдаётся токену только с правом чтения вместе с `privateKey` Reality и закрытым ключом TLS-сертификата** |
| С-П3-5 | подтверждено | `GET /api/keygen` → `{secretKey, pubKey}`; `secretKey` (~2,5 КБ) меняется при каждом вызове; это base64 JSON `{nodeCertPem, nodeKeyPem, caCertPem, jwtPublicKey}`: закрытый ключ ноды внутри, ключа CA нет. Любой выпущенный ключ подходит любой ноде |
| С-П3-6 | **подтверждено, важно** | `POST /api/nodes {name, address, configProfile:{activeConfigProfileUuid, activeInbounds}}` → 201, но **без `port` в ответе `port: null`, и панель подключается на :443** (`connect ECONNREFUSED 10.10.0.21:443`); после `PATCH /api/nodes {uuid, port:2222}` `isConnected:true` через 2,1 с, `versions {xray:"26.11.9", node:"3.4.6"}`. node2 с `port:2222` в теле: 2,1 с. Неверный `SECRET_KEY`: контейнер ноды падает при старте («SECRET_KEY payload validation failed»), перезапускается по кругу, панель видит `ECONNREFUSED :2222`; после возврата ключа нода вернулась сама примерно за 30 с (старт Xray на VM 15 с) |
| С-П3-7 | подтверждено | `POST /api/users {username, expireAt, hwidDeviceLimit:0}` → 201; `expireAt` до `9999-12-31` принимается; ответ содержит `subscriptionUrl`, `shortUuid`, `vlessUuid`, `ssPassword`, `trojanPassword`; идентификатор в поле `id` (не `uuid`). Пустые `activeInternalSquads` → пользователь без inbound. Для monitor создан сквад `orbit-monitor` со всеми inbound профиля (через JWT админа: у токена нет `internal-squads:write`) |
| С-П3-8 | подтверждено частично | `GET /api/users/by-username/<name>` → `status`. Пользователь с `expireAt` в прошлом создаётся `ACTIVE` и становится `EXPIRED` на ближайшем цикле; с `expireAt` +40 с перешёл в `EXPIRED` через 71 с. `LIMITED` не проверен (нет трафика) |
| С-П3-9 | **подтверждено** | без User-Agent любой путь → 403 (Response Rules по умолчанию). С UA: `/` base64-ссылки (vless TCP с `flow=xtls-rprx-vision`, vless xhttp, `hysteria2://`), **`/json` (Xray JSON) содержит все три протокола**, `/singbox` содержит VLESS TCP и Hysteria 2, **XHTTP в sing-box отсутствует** (сходится с П6). `/xray` не существует (403). Без хостов подписка отдаёт заглушку `vless://0000…@0.0.0.0:1`. Ссылка Hysteria 2 берёт `sni` из адреса хоста, флага insecure нет |
| С-П3-10 | подтверждено | `subscriptionUrl` = `https://<SUB_PUBLIC_DOMAIN>/<shortUuid>`; после `SUB_PUBLIC_DOMAIN=sub.lab.internal/s` и перезапуска панели → `https://sub.lab.internal/s/<shortUuid>`, по нему `/json` → 200; `/api/sub/` панели продолжает работать. Subscription Page с `CUSTOM_SUB_PREFIX=s` отдаёт форматы только по `/s/<id>`; ей нужен API-токен со scopes `subscriptions:read`, `subscription-page-configs:read`, `system:read` (без `system:read` падает при старте на `/api/system/metadata`). Веб-страница в браузере по умолчанию запрещена SRR панели («Webpage access is not allowed by Remnawave's SRR»), страница рвёт соединение, Caddy отдаёт 502 |
| С-П3-11 | подтверждено | `libs/contract/package.json` тега 3.4.11 → `@remnawave/backend-contract` **3.4.17** (npm latest 3.4.21). Номера панели и контракта не совпадают: пару нужно хранить явно в compat.yaml |

Находки:
- Официальные compose панели (`:3`), ноды и Subscription Page (`latest`) не закреплены: шаблон Orbit закрепляет версии (по digest).
- Порядок для Orbit: регистрация админа → JWT с `x-remnawave-client-type: browser` → `POST /api/tokens` с явными `scopes` и большим `expiresInDays` → дальше только API-токен. Заголовок `browser` нигде не задокументирован (найден в коде): при обновлении панели проверять.
- Orbit не должен сохранять и журналировать `rawInbound` целиком (секреты Reality и TLS).
- `port` ноды Orbit передаёт всегда явно.

### Фаза D, Remnawave за nginx

На main Caddy остановлен, вместо него `nginx:1.30.9` в host-сети, самоподписанный сертификат на `panel.lab.internal` и `sub.lab.internal`.

| Конфиг nginx | auth/status, login, API-токен, UI, `/api/sub`, Subscription Page `/s/` |
|---|---|
| только `proxy_pass` и `Host` | все 502: панель рвёт соединение, в журнале `ProxyCheckMiddleware: Reverse proxy and HTTPS are required.` |
| плюс `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Real-IP` (и `Upgrade`/`Connection` для WebSocket) | все 200; WebSocket `/api/node-ssh/ws` доходит до панели (401 без авторизации) |

Вывод: шаблон `ingress-nginx` для Remnawave обязан ставить `X-Forwarded-For` и `X-Forwarded-Proto` (Caddy ставит их сам). Проверка шаблона на стенде должна включать запрос к `/api/auth/status` через nginx.

### Фаза D, переустановка main по официальной документации (решение заказчика 13.12.2026)

Заказчик: компоненты ставятся по официальной документации проектов. Прежняя установка main (свои каталоги, Caddy и nginx в host-сети, свой compose бота) снесена вместе с тестовыми данными, затем установка повторена шаг в шаг. Источники: исходники docs.rw (`remnawave/panel`, `docs/install/{remnawave-panel,reverse-proxies/nginx,subscription-page/bundled,remnawave-node}.md`), исходники docs.bedolagam.ru (`BEDOLAGA-DEV/docs`, `getting-started/{quickstart,docker-deployment}.mdx`; сайт docs.bedolagam.ru со стенда и через загрузчик не открылся, таймаут).

| Компонент | Как по документации | Отклонения стенда |
|---|---|---|
| Панель | `/opt/remnawave`, compose и `.env` из `docker-compose-prod.yml`/`.env.sample`, секреты `openssl rand -hex 64`, пароль postgres `-hex 24`, `docker compose up -d` | файлы из тега 3.4.11 вместо `refs/heads/main`, образ `:3.4.11` вместо `:3` |
| nginx | `/opt/remnawave/nginx`, контейнер `remnawave-nginx` (`nginx:1.30`) в `remnawave-network`, `0.0.0.0:443`, `nginx.conf` из документации без правок (кроме имён), сертификаты `fullchain.pem`/`privkey.key` и `subdomain_*` | самоподписанные сертификаты вместо acme.sh (нет публичного адреса) |
| Ноды | `/opt/remnanode`, compose из примера, `NODE_PORT=2222`, `SECRET_KEY="…"` в `environment` | образ `:3.4.6` вместо `latest`; compose написан по примеру, а не скопирован кнопкой из интерфейса (ноды создаёт API) |
| Subscription Page | bundled: `/opt/remnawave/subscription`, `SUB_PUBLIC_DOMAIN=<поддомен>` без префикса, `.env` из трёх строк | образ `:8.0.1` вместо `latest` |
| Bedolaga | `git clone`, каталоги `logs`/`data` с владельцем 1000, `cp .env.example .env`, минимальные переменные, вариант 2 «на одном сервере с панелью» (`docker-compose.local.yml`, `REMNAWAVE_API_URL=http://remnawave:3000`), сборка `up -d --build` | клон тега `v5.3.0` вместо ветки; закомментированы 9 строк `.env.example` (см. ниже) |

Результаты после переустановки: регистрация админа, токены, профиль, сквад, хосты, monitor, обе ноды через API заново за один прогон (ноды `isConnected` за 45 с вместе с выпуском ключей); подписка через Subscription Page `/`, `/json`, `/singbox` → 200; `/api/sub/` панели → 200; запрос к неизвестному домену → TLS отклонён (`ssl_reject_handshake`).

| ID | Итог | Доказательство |
|---|---|---|
| С-П5-2 | частично | в режиме polling `WEB_API_ENABLED` не нужен (по умолчанию `false`, бот работает); для webhook не проверялось (С-П5-1 вне VirtualBox) |
| С-П5-3 | подтверждено частично | Alembic на пустой БД: «Миграция завершена успешно» за 2,54 с при старте контейнера. Обновление v5.2.1→v5.3.0 не проверялось |
| С-П5-4 | частично | образ ghcr `remnawave-bedolaga-telegram-bot:v5.3.0` существует, digest `sha256:5b2eeee7…9b7d`; **официальная установка образ не скачивает, а собирает из исходников** (`build: .`, `make up` = `up -d --build`, 111 с на VM) |
| С-П5-5 | подтверждено | бот с панелью 3.4.11: `REMNAWAVE_AUTH_TYPE=api_key` и API-токен со scopes, «Синхронизация серверов из RemnaWave — Готово», 403 в журнале панели нет. Бот сам ставит `X-Forwarded-For/Proto` и для адреса в Docker-сети ходит в `http://remnawave:3000` напрямую. Полнота набора scopes для всех функций бота не проверена |

Находки:
- **`.env.example` Bedolaga v5.3.0 в официальном порядке «скопировать и заполнить минимум» не запускается**: 9 числовых переменных пустые или с заглушкой (`MULENPAY_SHOP_ID=<ID магазина>`, `ADMIN_REPORTS_TOPIC_ID=` и др.), бот падает на проверке настроек (pydantic, 9 ошибок `int_parsing`). Шаблон Orbit должен генерировать `.env` бота сам, а не копировать пример.
- `docker-compose.local.yml` из тега отличается от примера на сайте: порт 8080 на `127.0.0.1` (на сайте `0.0.0.0`), сеть `remnawave-network` без `external: true` (Compose предупреждает, но подключает).
- Бот проверяет обновления по старому репозиторию `fr1ngg/remnawave-bedolaga-telegram-bot` (для П12).
- `chat not found` при стартовом уведомлении: пока администратор не написал боту `/start`, бот не может ему писать.
- **DNS стенда**: VM получают DNS хоста `198.18.0.2`, который отвечает адресом на любое имя (несуществующее → `198.18.3.85`). Из-за этого nginx, запущенный раньше Subscription Page, закешировал внешний адрес вместо контейнера (502 до перезапуска nginx, как и требует документация). Проверки, ожидающие ошибку DNS, на стенде дадут ложный результат.

## П12. Источники версий (с ctl, 13.12.2026)

После смены DNS на 1.1.1.1 (без DNS и суффикса поиска от DHCP) несуществующие имена на всех VM дают NXDOMAIN. Реальные имена всё равно получают адреса `198.18.x`: VPN на машине заказчика в режиме fake-ip перехватывает DNS и исходящий трафик VM. На проверки внутри `orbit-lab` это не влияет.

| ID | Итог | Доказательство |
|---|---|---|
| С-П12-2 | **подтверждено** | ghcr: анонимный токен `https://ghcr.io/token?scope=repository:<repo>:pull`, `tags/list?n=1000` с пагинацией по заголовку `Link` (бот: 1956 тегов, 2 страницы), `HEAD /v2/<repo>/manifests/<tag>` → `Docker-Content-Digest`. Digest бота `v5.3.0` = `sha256:5b2eeee7…9b7d`, совпадает с локально скачанным образом |
| С-П12-2 | важно | теги образа кабинета без `v` (`1.83.0`, `1.83`, `sha-…`), а релизы GitHub с `v` (`v1.83.0`); у бота образ и релиз оба `v5.3.0`. Orbit сопоставляет релиз и тег образа по правилу проекта |
| С-П12-4 | подтверждено | релизы `remnawave/backend` и `remnawave/panel` совпадают по тегам и датам (3.4.6…3.4.11); источник обнаружения: `remnawave/backend` |
| С-П12-5 | подтверждено | GitHub API без токена с IP стенда: `X-RateLimit-Limit: 60` в час |
| С-П12-6 | подтверждено | Docker Hub `v2/repositories/<repo>/tags?ordering=last_updated` отдаёт теги с digest без токена: `remnawave/backend` `3`=`3.4.11`=`latest` (`sha256:a5b9f81f…`), `remnawave/node` `3.4.6`=`latest`, `remnawave/subscription-page` `8.0.1`=`latest`. Образы Komodo не на Docker Hub (`komodo/core` → 404), а в ghcr `moghtech` |
| С-П12-3 | частично | в заметках последних 8 релизов backend, кабинета и Komodo нет пометок BREAKING/Migration; признак «требует версию» машинно не размечен |
| С-П12-1 | не проверялось | страница анонсов f.docs.rw |

Попутно: вышел Komodo v2.4.0 (11.12.2026), стенд на 2.3.4. Бот проверяет обновления по старому репозиторию `fr1ngg/…` (см. фазу D).

## Фаза E. Каскад node1 → node2 и проба Xray (П6, 12.3)

Каскад в Remnawave: профиль `m0-exit` на node2 (inbound `BRIDGE`, VLESS raw без TLS, :9999, только внутри `orbit-lab`), служебный пользователь `cascade` в скваде `orbit-cascade`; в профиле node1 outbound `TO_NODE2` (VLESS на `10.10.0.22:9999` с UUID пользователя `cascade`) и маршрут всех клиентских inbound в него. Сервис определения IP на mon (`10.10.0.30:8088`, отдаёт адрес клиента). Проба: Xray 26.11.9 из официального релиза `XTLS/Xray-core` (sha256 сверен с `.dgst`), подписка monitor в формате `/json`, на каждый конфиг свой inbound socks и запрос к сервису IP.

| ID | Итог | Доказательство |
|---|---|---|
| C1 | подтверждено | TCP-подключение node1 → `10.10.0.22:9999`: 3,7 / 0,8 / 0,8 мс |
| С-П6-1 | **подтверждено** | `/json` (Xray JSON) отдаёт список готовых конфигов (по одному на хост, `remarks` = имя хоста, outbound `proxy`); конвертер share-ссылок не нужен, проба заменяет только `inbounds` |
| С-П6-2 (C2, Xray) | **подтверждено** | через каскад выходной IP `10.10.0.22` = ожидаемому: VLESS TCP+Reality (vision) ~130 мс, VLESS XHTTP+Reality ~132 мс, Hysteria 2 ~27 мс; два прогона подряд |
| C2: выход недоступен | подтверждено | `docker stop remnanode` на node2 → все три FAIL (обхода через выход node1 нет); после старта снова OK |
| C2: monitor выключен | **подтверждено, важно** | `POST /api/users/{id}/actions/disable` → статус `DISABLED`; подписка отвечает **200** с фиктивными конфигами «🚫 Subscription disabled», «Contact support» (адрес-заглушка), проба FAIL. После `enable` снова OK |
| С-П6-4 | подтверждено | XHTTP на входной ноде проверяется Xray-пробой без ограничений (в sing-box его нет, см. фазу D) |
| С-П6-3, С-П6-5 | не нужны | grpc и sing-box-запасной вариант не понадобились: Xray покрывает все три протокола |

Находки:
- **Xray 26 freedom по умолчанию блокирует частные и зарезервированные адреса** для трафика из inbound VLESS/Hysteria («target blocked by a finalrule», документация Xray, Freedom `finalRules`). Сервис определения IP должен быть на публичном адресе, либо модуль добавляет в outbound выходной ноды узкое правило `finalRules: [{action: allow, network: tcp, ip: [<ip сервиса>/32], port: <порт>}]`.
- **Xray-клиент не использует системные корневые сертификаты** (`useSystemCA: false` по умолчанию, `SSL_CERT_FILE` игнорируется), `allowInsecure` устарел. Для самоподписанного сертификата Hysteria проба задаёт `pinnedPeerCertSha256`; с сертификатом от ACME ничего не нужно.
- **Проверка «подписка открывается» по HTTP 200 недостаточна**: у выключенного пользователя подписка тоже 200, но с заглушками. Проба и C3 должны распознавать заглушки (адрес `0.0.0.0`, нет outbound нужного протокола) и проверять статус пользователя через API.
- Remnawave сам добавляет `flow: xtls-rprx-vision` в подписку для VLESS TCP+Reality.
- Стенд: пользовательские службы на mon живут только при `loginctl enable-linger` (иначе останавливаются при выходе из SSH); проба в M2 будет контейнером, это к ней не относится.
- Не проверено: отклоняет ли нода старый (закешированный) конфиг выключенного пользователя; проба в каждом цикле заново берёт подписку.

## Фаза F, часть 1. Gatus (П4)

ctl: Gatus по официальному примеру `.examples/docker-compose-sqlite-storage` (тома `./config:/config`, `./data:/data`, каталог конфигурации через `GATUS_CONFIG_PATH=/config` как в `docker-compose-multiple-config-files`), `/opt/gatus`. Отклонения: тег `v5.38.0` вместо `latest`; порт `127.0.0.1:8080` вместо `8080:8080` (опубликованный Docker порт обходит UFW); `extra_hosts` для `komodo.lab.internal`. Приёмник-заглушка на ctl `10.10.0.10:8099`, alerter `custom` с `Content-Type: application/json`, `skip-invalid-config-update: true`, хранилище sqlite.

| ID | Итог | Доказательство |
|---|---|---|
| С-П4-1 | **подтверждено, важно** | плейсхолдеры подставляются без экранирования: `[RESULT_ERRORS]` (`Get "http://…": dial tcp …`) и `[RESULT_CONDITIONS]` (`pat(*"never"*)`) дают **невалидный JSON** в теле. Приёмник Orbit разбирает тело терпимо (или Orbit берёт подробности из API Gatus по имени точки) |
| С-П4-2 | подтверждено | interval 10 с: TRIGGERED через 19 с после отказа (порог 3), RESOLVED через 14 с после восстановления (порог 2), отдельными POST; длительности в теле нет |
| С-П4-3 | **подтверждено, с оговоркой** | новый файл подхвачен через ~10 с, изменение через ~31 с; **удаление файла не замечено** за 120 с, точка исчезла только при следующей перезагрузке (после изменения времени другого файла). Во время перезагрузки API Gatus коротко недоступен |
| С-П4-4 | подтверждено | sqlite: перезапуск контейнера при открытом инциденте не шлёт повторный TRIGGERED, RESOLVED после восстановления приходит |
| С-П4-5 | подтверждено частично | работают `tcp://` с `[CONNECTED]`, `[CERTIFICATE_EXPIRATION] > 48h` с `client.insecure`, DNS (`dns.query-name`, `[DNS_RCODE] == NOERROR`), `pat(*…*)` |
| С-П4-6 | подтверждено | невалидный YAML в каталоге: Gatus продолжает работать на прежней конфигурации, в журнале «Failed to load new configuration». **Но при старте невалидная конфигурация роняет процесс** (`panic`), например `"` или `\` в `description` алерта |
| С-П4-7 | **подтверждено: событие теряется** | смена `failure-threshold` 3→4 при открытом инциденте: после восстановления RESOLVED не пришёл совсем |

Находки для 12.2 и CR-6:
- Тело custom-webhook не всегда JSON; описание алерта без `"` и `\`.
- Удаление проверки: удалить файл и изменить другой файл каталога (или переписать файл пустым списком), иначе точка остаётся.
- Пороги при открытом инциденте не менять (или после смены сверять состояние по API Gatus `GET /api/v1/endpoints/statuses`): иначе инцидент в Orbit не закроется.
- Конфигурацию Gatus Orbit проверяет до записи: невалидная конфигурация при старте контейнера роняет его.

## Фаза F, часть 2. Принятие существующего стека в Komodo (П1-2)

Цель: стек Remnawave на main (`/opt/remnawave`, проект `remnawave`, установлен по docs.rw). `write/CreateStack {server_id: main, files_on_host: true, run_directory: "/opt/remnawave", file_paths: ["docker-compose.yml"], project_name: "remnawave"}`, затем `execute/DeployStackIfChanged`.

| ID | Итог | Доказательство |
|---|---|---|
| С-П1-1 | **подтверждено** | сразу после `CreateStack` стек `running` без развёртывания. `DeployStackIfChanged` → `DeployStack` (успех): Komodo выполнил `docker compose -p remnawave -f docker-compose.yml --env-file .env config`, `… pull`, `… up -d`; контейнеры `remnawave`, `remnawave-db`, `remnawave-redis` **не пересозданы** (ID, `Created`, `StartedAt` совпадают до и после), `docker-compose.yml` и `.env` не изменены (sha256 и время) |
| С-П1-1 | **оговорка, важно** | Komodo делает `compose pull` перед `up -d`: при плавающем теге (`:3`, `latest`) новый образ приведёт к пересозданию контейнера. Принятие без пересоздания гарантировано только при закреплённых тегах; иначе Orbit сначала показывает план «будет обновлён образ» (или отключает pull для первого развёртывания, не проверялось) |
| С-П1-2 | подтверждено | стек на тот же каталог без `project_name` (по умолчанию имя стека) **тоже показан `running`**: состояние Komodo берёт по совпадению compose-файла, а развёртывание шло бы под проектом `adopt-wrongname` (конфликт имён контейнеров). Документация типов Komodo: `project_name` «can be used to import pre-existing stacks». Orbit при принятии всегда задаёт `project_name` = имени проекта из `docker compose ls`. Развёртывание с неверным именем не запускалось |
| `DeleteStack` | **опровергнуто в M7** | проверялось на стеке с другим именем проекта, контейнеры остались. При верном `project_name` Komodo сначала выполняет `compose down` (docs/m7/stand-results.md, Q2) |

## Фаза F, часть 3. Контейнер бэкапа (П8)

main: `offen/docker-volume-backup:v2.51.0` (последний тег), разовый запуск по README: `docker run --rm -v <данные>:/backup/<имя>:ro -v <каталог>:/archive --entrypoint backup`. Данные: дамп БД панели `docker exec remnawave-db pg_dump -U postgres -d postgres -Fc` (155 КБ на стенде). age v1.4.0 (официальный релиз) и age 1.1.1 (Ubuntu).

| ID | Итог | Доказательство |
|---|---|---|
| С-П8-1 | **подтверждено, с оговоркой** | успех → код 0, архив `orbit-<дата>.tar.gz.age` в `/archive` за 1 с; ошибка (неверный ключ) → код 1, временный архив удалён. **Без `/archive` и без удалённого хранилища бэкап завершается с кодом 0 и никуда ничего не сохраняет**: Orbit проверяет, что файл появился |
| С-П8-4 | **подтверждено, важно** | `AGE_PUBLIC_KEYS` принимает только `age1…` (X25519) и `ssh-`. **age 1.4.0 по умолчанию создаёт постквантовый ключ `age1pq…` (1959 символов), offen его отвергает** («malformed recipient»). Ключ для Orbit создаётся `age-keygen -pq=false`. Архив с классическим ключом расшифровывают и age 1.4.0 (с предупреждением о квантовой стойкости), и age 1.1.1. Внутри пути `/backup/<имя>/…` |
| С-П8-5 | подтверждено | `BACKUP_RETENTION_DAYS=1` + `BACKUP_PRUNING_PREFIX=orbit-`: «Pruned 2 out of 4 backups», свежие остались. Неудачный бэкап (код 1) старую копию не удаляет. Схемы 7/4/3 нативно нет (только дни) |
| С-П8-6 | подтверждено | в образе BusyBox 1.37: `split`, `wget`, `tar`, `sh` есть; **`curl`, `age`, `gpg`, `docker` нет** |
| С-П8-7 | **подтверждено** | `sendDocument` в личный чат администратора: части 47 185 920 Б (45 МиБ) приняты; **файл 50 000 001 Б принят, 52 428 801 Б → 413 «Request Entity Too Large» сразу**: лимит 50 МиБ. Время загрузки 45 МиБ через VPN хоста от 19 до 77 с, одна часть не уложилась в 300 с без ответа: нужны повтор по части и таймаут |
| С-П8-8 | подтверждено | `split -b … -d` → `cat part-* \| age -d -i key \| tar xz`: дамп побайтно совпал с исходным; изменённый байт в части → age «failed to decrypt and authenticate payload chunk», код 1 |
| С-П8-2, С-П8-3, С-П8-9 | не проверялись | запуск из Komodo, свой образ с docker-cli и меткой `archive-pre`, время на реальном объёме |

Находки для CR-4 (свой образ на основе offen):
- в образ добавить `curl` (Telegram) и docker-cli (дамп через `docker exec`), части по 45 МиБ;
- ключи age только X25519 (`-pq=false`), в интерфейсе Orbit проверять префикс `age1` без `pq`;
- после запуска проверять наличие нового файла, а не только код выхода.

## Фаза G, часть 1: бэкап и восстановление Komodo (П7-3, П7-4)

Перед фазой: снимки `pre-G` всех пяти VM (VM выключены на время снимка, 13.12.2026).

### С-П7-5. Бэкап БД Komodo на FerretDB

- Procedure `Backup Core Database` (создаётся при установке, расписание ежедневно 01:00) через `execute/RunProcedure`: каталог `/etc/komodo/backups/2026-12-13_04-04-15/` с gzip-файлом на коллекцию (`Server.gz`, `Stack.gz`, `Variable.gz`, `ImageRegistryAccount.gz`, `ApiKey.gz`, `User.gz` и др.), `Stats.gz` отдельно в корне. Ночной запуск 01:00 тоже отработал.
- `km database backup -y` образом `ghcr.io/moghtech/komodo-cli:2.3.4` в сети `komodo_default` (`KOMODO_DATABASE_ADDRESS=ferretdb:27017`, логин и пароль из `compose.env`, `KOMODO_DATABASE_DB_NAME=komodo`): «Finished backing up database ✅», 1 с, Stats 3340 записей. **На FerretDB 2.7.0 бэкап работает.**
- Права: каталоги `drwxr-xr-x root`, файлы `-rw-r--r-- root`: дамп читает любой пользователь сервера.

### С-П7-7. Секреты в дампе

- Значение секретной Variable (`is_secret: true`) и токен аккаунта реестра лежат в `Variable.gz` и `ImageRegistryAccount.gz` **открытым текстом** (`zcat | grep` нашёл метки).
- Пароли пользователей и секреты ключей API: bcrypt (`$2b$10…`). Ключи Core/Periphery в дамп не входят (лежат в томе `keys`).
- Вывод для 14.1: бэкап БД Komodo содержит секреты в открытом виде, его нужно шифровать (age, П8) и не оставлять с правами 644; ключи из тома `keys` и `compose.env` бэкапить отдельно (тоже шифрованно).

### С-П7-6. Восстановление

- Второй проект compose `komodor` (те же образы, пустые тома, Core на `127.0.0.1:9121`). `km database restore -y` с `KOMODO_CLI_DATABASE_TARGET_ADDRESS=ferretdb:27017`, `..._USERNAME/PASSWORD/DB_NAME`: «Finished restoring database ✅» (берёт последнюю папку).
- Core на восстановленной БД: вход admin старым паролем; серверов 5, стеков 3, Variables 2 (секретная с исходным значением), Alerter 1, Procedures 3, аккаунтов реестра 1, совпадает с исходным Core.
- Восстановление в непустую БД: записи из бэкапа перезаписываются (изменённое значение вернулось), записи, которых нет в бэкапе, остаются (`EXTRA_AFTER_BACKUP`). Ошибок нет. **Восстанавливать только в пустую БД**, иначе смесь состояний без предупреждения.

### С-П7-8. Core на новом месте

Выполнено на ctl: исходный Core остановлен, восстановленный подключён в сеть `komodo_default` с алиасом `core`, nginx перезагружен. Адрес для агентов прежний (`https://komodo.lab.internal`), как при переезде с переносом DNS. На отдельную VM не переносили.

- (б) Без тома `keys` (Core сгенерировал новый ключ): все агенты `NotOk`, в журнале агента «Periphery failed to validate Core public key: Ensure public key matches one of the 'core_public_keys'…». Агент запомнил ключ Core при первом подключении (`/etc/komodo/keys/core.pub`). Восстановление без ключей = повторное подключение каждого сервера.
- (а) С копией тома `keys` (`core.key`, `core.pub`; `compose.env` тот же): 4 агента `Ok` за 60 с, node2 после перезагрузки VM (не связано, см. ниже) тоже `Ok`; стеки видны с прежними состояниями.
- Вывод: состав бэкапа контроллера = дамп БД + том `keys` + `compose.env`. Все три обязательны.
- После проверки исходный Core возвращён, 5 агентов `Ok` за 15 с; проект `komodor` удалён с томами, тестовая Variable удалена.

Попутно: node2 после выключения для снимка завис при загрузке в initramfs («Loading essential drivers»), помог жёсткий сброс VM. Особенность стенда, к Komodo не относится.

## Фаза G, часть 2: UFW и Docker на node2 (П9)

Стенд: node2 (Ubuntu 24.04, ufw 0.36.2, Docker 28.5.2, затем 29.10.2), внешняя точка mon (10.10.0.30, v4 и v6), ADMIN_IP = 192.168.56.1 (хост в host-only). Тестовые службы: `g-host` (busybox httpd, host-сеть, 8081), `g-pub` (nginx, `-p 8082:80`), `g-local` (nginx, `-p 127.0.0.1:8083:80`).

### С-П9-2. Комментарии
- `ufw allow 443/tcp comment 'orbit:test'` создаёт правила v4 и v6. В `/etc/ufw/user.rules` и `user6.rules` комментарий хранится в hex: `### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in comment=6f726269743a74657374`. `ufw status numbered` и `ufw show added` показывают его текстом (`# orbit:test`). Метки `orbit:*` пригодны для учёта своих правил.

### С-П9-1. Таймер отката
- Через Komodo `terminal/execute`: `systemd-run --on-active=60s --unit=t1 --collect …`, затем в той же команде `systemctl stop periphery`. Terminal вернул код 143 (сессия убита вместе с агентом), таймер сработал через 60 с при остановленном агенте, юнит удалился сам (`--collect`).
- Transient-таймер не переживает перезагрузку (проверено отдельным `systemd-run --on-active=600s` перед reboot: после загрузки его нет). Если сервер перезагрузится до срабатывания, отката не будет, но и правила UFW после перезагрузки те же, что применены.

### С-П9-10. Включение без потери SSH
- Порядок: `systemd-run --on-active=120s --unit=orbit-ufw-rollback --collect /usr/sbin/ufw --force disable`; `ufw default deny incoming`; `ufw default allow outgoing`; `ufw allow from <ADMIN_IP> to any port 22 proto tcp comment 'orbit:ssh'`; `ufw --force enable`; новая SSH-сессия прошла; `systemctl stop orbit-ufw-rollback.timer`.
- Намеренная ошибка (правило на порт 2200 вместо 22, правило 22 удалено, таймер 60 с): новая сессия сразу «Connection timed out», через ~60 с таймер выполнил `ufw --force disable`, доступ вернулся (`Status: inactive`).
- Побочный эффект `deny incoming` на ноде: в журнале `[UFW BLOCK] SRC=10.10.0.11 DPT=2222` (панель → NODE_PORT). R3 должен открывать NODE_PORT только с адреса панели, inbound-порты и мост каскада до включения.

### С-П9-11. Docker не сбрасывается
- Пустая `DOCKER-USER` до и после `ufw --force enable`. С правилом в `DOCKER-USER`: правило на месте после `ufw reload`, `ufw disable` + `enable`, `systemctl restart docker`. `MANAGE_BUILTINS=no` (по умолчанию).

### С-П9-3, С-П9-4. IPv6 и host-сеть
| Порт | UFW: deny, правил нет | `ufw allow 8081/tcp` | `allow from 10.10.0.30` |
|---|---|---|---|
| 8081 host-сеть v4 / v6 | закрыт / закрыт | открыт / открыт | открыт / **закрыт** |
- Службы в host-сети UFW контролирует по обоим протоколам; правило с IPv4-адресом источника v6 не открывает (`IPV6=yes`).

### С-П9-5, С-П9-6. Обход UFW опубликованными портами
| | v4 с mon | v6 с mon |
|---|---|---|
| `-p 8082:80`, Docker без IPv6 | **200 (обход)** | закрыт (v6 обслуживает docker-proxy, проходит через INPUT/UFW) |
| `-p 8082:80`, Docker с `"ipv6": true` | **200** | **200 (обход)** |
| `-p 127.0.0.1:8083:80` | закрыт | закрыт |
- Обнаружение: `docker inspect` `HostConfig.PortBindings` даёт `HostIp: ""` для «на всех адресах» и `127.0.0.1` для локального; `NetworkSettings.Ports` разворачивает пустой адрес в `0.0.0.0` и `::`. В `iptables -t nat -S DOCKER` DNAT для 8082 без `-d`, для 8083 с `-d 127.0.0.1/32`.

### С-П9-7. DOCKER-USER
- **Правило из плана стенда ошибочно.** `-I DOCKER-USER -p tcp -m conntrack --ctorigdstport 8082 ! -s <ADMIN_IP> -j DROP` режет и ответы контейнера самому админу: SYN-ACK идёт через FORWARD с источником 172.17.0.2 (tcpdump: SYN-ACK на docker0 есть, на enp0s8 нет). Админ получал таймаут.
- Правильно: `-I DOCKER-USER -p tcp -m conntrack --ctorigdstport 8082 ! --ctorigsrc <ADMIN_IP> -j DROP` (и аналог в `ip6tables`). Админ 200, mon закрыт по v4 и v6.
- Устойчивость: правило переживает `ufw reload`, `ufw disable/enable`, `systemctl restart docker`; **не переживает перезагрузку**. Сохранение через блок `*filter :DOCKER-USER - [0:0] -A DOCKER-USER … COMMIT` в конце `/etc/ufw/after.rules` (`ufw reload`): после перезагрузки правило на месте, админ 200, mon закрыт. Для IPv6 нужен такой же блок в `after6.rules`.
- Попутно: контейнеры без `restart:` после `systemctl restart docker` и перезагрузки не поднимаются, а DNAT-правило исчезает вместе с ними.

### Обратный прокси nginx вместо DOCKER-USER (предложение заказчика)
- Служба опубликована только на `127.0.0.1:8083`; nginx в **host-сети** на 8084 с `allow 192.168.56.1; deny all; proxy_pass http://127.0.0.1:8083`; `ufw allow 8084/tcp`.
- Результат: ADMIN_IP 200; mon 403 по v4 и v6; 8083 снаружи недоступен никому; в журнале nginx реальные адреса клиентов (`10.10.0.30`, `fd17:…:30`, `192.168.56.1`).
- nginx в bridge-сети с `-p 8085:8085` при тех же UFW-правилах открыт mon по IPv4 (обход). Условие варианта: обратный прокси сам в host-сети, службы за ним только на `127.0.0.1` (или без публикации).
- Ограничение по IP можно ставить на двух уровнях: `allow/deny` в nginx (ответ 403) и `ufw allow from <IP> to any port 8084` (соединение не устанавливается).

### С-П9-8. Docker 29 с `firewall-backend: nftables`
- Docker 29.10.2 из официального репозитория, `daemon.json`: `"firewall-backend": "nftables"`. `docker info`: `FirewallBackend.Driver=nftables`. Таблицы `ip/ip6 docker-bridges`; переход из FORWARD в `DOCKER-USER` не создаётся, правило в `DOCKER-USER` не действует (как в документации).
- **После перезагрузки демон не стартовал**: «IPv4 forwarding is disabled … set sysctl net.ipv4.ip_forward=1». С бэкендом nftables Docker сам forwarding не включает (документация: «You may also need to modify IP forwarding»). Все контейнеры сервера, включая remnanode, не поднялись. Лечится `/etc/sysctl.d/…: net.ipv4.ip_forward=1, net.ipv6.conf.all.forwarding=1`.
- С UFW (`deny routed`, политика FORWARD DROP) опубликованный порт закрыт для всех, включая админа: пересылаемый трафик проходит и через FORWARD UFW. Открывается `ufw route allow proto tcp from <IP> to any port 80` (порт **контейнера**, не опубликованный). То есть в режиме nftables обхода UFW нет, но и публикация без `ufw route` не работает.

### R3 на реальных стеках: nginx в host-сети (main, ctl)

Аудит публикаций (`docker inspect HostConfig.PortBindings`):
- main (Remnawave и Bedolaga по официальной документации): панель 3000/3001, Subscription Page 3010, БД 6767, бот 8080 опубликованы только на `127.0.0.1`. Исключение: `remnawave-nginx` из docs.rw в bridge-сети `remnawave-network` с `'0.0.0.0:443:443'`, то есть 443 открыт в обход UFW, ограничить доступ к панели правилом UFW нельзя.
- ctl: Komodo Core из официального compose `9120:9120` (все адреса); мой nginx стенда `443` (все адреса); Gatus `127.0.0.1:8080`.

Проверка варианта заказчика на main: `remnawave-nginx` с `network_mode: host`, в `nginx.conf` upstream `127.0.0.1:3000` и `127.0.0.1:3010` вместо имён контейнеров, остальное как в docs.rw (оригиналы сохранены как `*.orig`).
- Без UFW: панель 200 с хоста и с mon (v4, v6); подписка 200 с клиентским User-Agent (`Xray-core`, `v2rayN/7.0`). С браузерным User-Agent Subscription Page закрывает соединение («Webpage access is not allowed by Remnawave's SRR»), nginx отвечает 502: это поведение приложения, не сети.
- UFW `deny incoming`, `allow from 192.168.56.1 to any port 443`: хост 200, mon по v4 и v6 не соединяется. То есть доступ к панели ограничивается обычным правилом UFW.
- Вывод: R3 выполним для стека Remnawave ценой двух правок официального compose nginx (host-сеть и адреса upstream). Для Komodo Core нужна публикация `127.0.0.1:9120:9120` вместо `9120:9120`.

### С-П9-9. Debian 13

- VM `orbit-deb`: Debian 13.8 (ядро 6.12), установка VirtualBox unattended. Установщик VirtualBox ставит GNOME и NetworkManager даже с `--package-selection-adjustment=minimal`, команда после установки не отработала; SSH и сеть донастроены вручную через консоль (к Orbit не относится).
- Docker 29.10.2 по официальной инструкции (apt-репозиторий `download.docker.com/linux/debian`), бэкенд `iptables`; `update-alternatives --display iptables`: `iptables-nft`. ufw 0.36.2 из Debian.
- `ufw --force enable` при установленном Docker (тот же порядок с таймером отката): «Firewall is active», ошибки «Could not load logging rules» нет ни при включении, ни после перезагрузки. `nft list tables`: `ip/ip6 nat`, `ip/ip6 filter` (правила UFW и Docker через iptables-nft).
- Обход: `-p 8082:80` открыт mon (200) при `deny incoming`, `-p 127.0.0.1:8083:80` закрыт; после перезагрузки так же. Поведение совпадает с Ubuntu 24.04.
