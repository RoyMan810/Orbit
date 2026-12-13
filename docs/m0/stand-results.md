# Результаты стенда M0

Журнал проверок на стенде VirtualBox (схема в [stand.md, 1.6](stand.md)). ID проверок из таблицы stand.md, раздел 3.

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
