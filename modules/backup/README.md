# Модуль backup

Роль `backup` (`placement: has-backup`): ядро Orbit ставит её на каждый сервер, где у роли другого модуля есть раздел `backup` в манифесте, и на контроллер. Контракт задания и итога: `job.schema.json`. Решение и поправки этапа 0: `docs/adr/0007-m6-updates-backups-restore.md`, проверки: `docs/m6/stand-results.md`.

## Что делает
Образ собирается на сервере из `Dockerfile` (база `offen/docker-volume-backup@sha256:9b611d0a…`, v2.51.0; добавлены `docker-cli`, `curl`, `age`, `coreutils`, `jq` с ограничением версии `pkg~X.Y`: точные `-rN` пропадают из репозитория Alpine после обновления пакета, и сборка на новом сервере упала бы. Проверено на стенде M6 (alpine 3.24, 17.12.2026): docker-cli 29.9.3-r1, curl 8.23.0-r0, age 1.3.2-r1, coreutils 9.11-r0, jq 1.8.2-r0). Скрипт `orbit-backup.sh` работает в режимах:
- `run`: команды `pre` (только задание контроллера), `pg_dump -Fc` через `docker exec` в `/backup/dumps`, `manifest.json` (задание без секретов), архив и шифрование age (X25519) средствами offen, ротация по числу копий уровня, отправка частями в Telegram. Последняя строка stdout: JSON итога.
- `verify`: расшифровка копии потоком `age -d | tar -xz`, временный postgres без сети (`--network none`) того же образа, `pg_restore`, счётчики строк и последняя ревизия миграций. Приватный ключ только через stdin, файл ключа удаляется в trap.
- `restore` (при сигнале и сбое остановленные контейнеры приложения запускаются снова): остановка контейнеров `stop`, `pg_restore --clean --if-exists --no-owner`, замена содержимого томов и каталогов данных `files` (data, uploads бота; подключены на запись, права сохраняются), сравнение `compare_files` (.env) по хешу без перезаписи, запуск контейнеров (в том числе при сбое; при `no_start` приложение остаётся остановленным, его поднимает выкатка стека с прежним образом при откате обновления). До остановки контейнеров проверяется полнота копии по manifest.json архива: неполная копия = отказ без изменений.


## Отклонения от документации offen
| Отклонение | Причина |
|---|---|
| Ротация по числу копий уровня (`keep`), `BACKUP_RETENTION_DAYS=-1` | offen умеет только дни; уровни daily/weekly/monthly/pre_update хранятся по числу |
| Отправка в Telegram своим кодом (`split`, `sendDocument` через curl) | у offen нет нужного: части 45 МиБ (лимит загрузки 50 МБ), повтор при 429 по `retry_after` |
| Дампы `docker exec <контейнер> pg_dump` вместо меток `docker-volume-backup.archive-pre` | exec-метки читаются только с целевых контейнеров, у Orbit контейнеры чужих стеков |
| Постоянный контейнер `sleep infinity` | Komodo не выкатывает стек, где все сервисы под `profiles` (S1 стенда M6); бэкап запускается разово: `docker compose run --rm --entrypoint /usr/local/bin/orbit-backup backup <режим> <задание>` |
| `BACKUP_STOP_DURING_BACKUP_LABEL=orbit-backup-never-<сервер>` | offen с docker.sock останавливает контейнеры с меткой `docker-volume-backup.stop-during-backup`; на принятых серверах такие могут быть. Уникальная метка исключает чужие контейнеры, а нужное при restore останавливает сам Orbit |
| Два сервиса compose: `backup` (собирает образ, `sleep infinity`) и `backup-run` (тот же образ, `pull_policy: never`, `profiles: [run]`) | у `docker compose run` нет подтверждённого флага «не собирать»; `pull_policy: build` пересобирал образ при каждом запуске (стенд S1). Разовый запуск идёт через `backup-run`, он образ не собирает. Не проверено на стенде |
| Токен бота `TELEGRAM_BOT_TOKEN` как секрет модуля | модулю недоступна чужая Variable `ORBIT_TELEGRAM_BOT_TOKEN`; ядро пишет её копию в Variable модуля (`core_secrets`) |

## Имя копии и ключ
Файл: `<сервер>-<scope>-<уровень>-<UTC>.tar.gz.age`, scope `svc` (сервисы) или `ctl` (контроллер): ротация по префиксу `<сервер>-<scope>-<уровень>-`, копии разных scope не пересекаются. Ключ age на сервере только в tmpfs `/dev/shm` (без неё verify и restore отказывают). Общий бюджет отправки в Telegram 20 минут (меньше таймаута терминала 30 минут): по исчерпании `telegram.status=failed`, локальная копия остаётся, итог ok. В подписи каждой части sha256 части и всего архива.

## Архив контроллера (scope ctl)
Задание `ctl` собирает ядро (server/src/backup/controller.ts), скрипт тот же. Имя: `<сервер>-ctl-<уровень>-<UTC>.tar.gz.age`. Содержимое после расшифровки (корень `backup/`):
| Путь в архиве | Что | Источник на хосте |
|---|---|---|
| `km/<время>/*.gz` | дамп БД Komodo (`km database backup`), открытые секреты | разовый контейнер komodo-cli, `docker cp` из /backups |
| `volumes/komodo.keys/` | том `komodo_keys` целиком (core.\*, periphery.\*) | том Docker, снимается вместе с дампом |
| `files/komodo.config/` | `compose.env`, `ferretdb.compose.yaml`, `secrets/` (db-password, jwt-secret, webhook-secret) | /opt/orbit/komodo |
| `files/orbit.data/orbit.db` | снимок SQLite (`VACUUM INTO`), не живая БД | делает Orbit перед запуском, удаляет после |
| `files/orbit.secrets/`, `files/orbit.ca/` | секреты Orbit; свой корень УЦ (если установка с --tls-ca) | /opt/orbit/orbit/{secrets,ca} |
| `files/ingress-<nginx\|caddy>.ingress/`, `files/monitoring-gatus.monitoring/` | стеки ingress и Gatus контроллера | /opt/orbit/{ingress,ingress-caddy,gatus} |
| `pre.log`, `manifest.json` | вывод km и задание; в manifest `km_backed_up`: строки km «[Коллекция]: Backed up N items» по коллекциям для сверки при восстановлении | |

Дамп km и пароль БД открытым файлом не лежат: пароль идёт через tmpfs-файл (`/dev/shm`), дамп остаётся в слое одноразового контейнера и копируется в `/backup/km` контейнера бэкапа; на хосте остаётся только архив age (600). Порядок восстановления: docs/m6/stand-results.md, S4. Монтирование хоста только :ro и только под /opt/orbit/ (белый список). Каталог `gatus` в /opt/orbit/orbit (из постановки) установщик не создаёт: берётся /opt/orbit/gatus.

Не проверено на стенде: запуск km без `-v` (дамп в слое контейнера и `docker cp`), формат строк «INFO [Коллекция]: Backed up N items» проверен на стенде (сохраняются строки как есть, разбирает parseKmCounts), `--env-file` из двух переменных БД.

## Восстановление контроллера
Делает не скрипт этого модуля, а мастер Orbit: `server/src/setup/controller-restore.ts` (проверка архива) и `server/src/setup/controller-restore.sh` (шаги на хосте юнитом `orbit-restore`). Порядок: installer/README.md, раздел «Восстановление контроллера», стенд S4. Не проверено на стенде: весь путь через мастер (проверен порядок руками и скрипт заглушками), формат строк `Restored N items` у km, `docker cp` в созданный контейнер core, запуск юнита через терминал с временной учётной записью установщика.

## Ручная сборка частей из Telegram
Части называются `<файл>.age.part.000`, `.001`, … Скачать все, затем:
```
cat <файл>.age.part.* | age -d -i key.txt | tar -xz
```
Бот Telegram отдаёт файлы по `getFile` только до 20 МБ, поэтому части 45 МиБ скачиваются из клиента вручную.

## Не проверено на стенде
Итоговый скрипт целиком (после правок ревью волны 1 тесты скрипта на хосте без jq пропускаются: бюджет Telegram, trap, /dev/shm, `--no-owner --no-acl`, verify без проверок, scope), общий YAML-якорь и `backup-run` в compose, `apk ~X.Y` (проверены его части S1, S2, S5), `verify` с `pg_isready -h 127.0.0.1`, замена содержимого каталогов в `restore`.

## Ключ, проверка, перенос и восстановление (T4a)

- Приватный ключ age в контейнер не передаётся ни аргументом, ни stdin (терминал Komodo это TTY). Orbit выпускает одноразовую ссылку `https://<домен Orbit>/api/backup/key/<токен>` (32 байта, не дольше 10 минут, одно использование), скрипт забирает по ней ключ `curl` прямо в `/dev/shm`. Для TLS в `backup-run` смонтирован `/etc/ssl/certs/ca-certificates.crt` хоста.
- Режимы скрипта: `run`, `verify` (временный postgres, счётчики таблиц, ревизия миграций), `restore` (проверка полноты, остановка, `pg_restore --clean --if-exists`, тома и `files`; `compare_files` не перезаписываются, сравниваются по хешу), `put` и `get` (перенос копии через контроллер по одноразовым ссылкам upload и transfer; `get` не перезаписывает уже имеющийся файл, итог `exists` с его sha256).
- Не проверено на стенде: режимы verify, restore, put, get и ключ по ссылке (проверены только заглушками и `sh -n`).
