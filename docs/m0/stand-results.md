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
