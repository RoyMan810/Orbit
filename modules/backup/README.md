# Модуль backup

Роль `backup` (`placement: has-backup`): ядро Orbit ставит её на каждый сервер, где у роли другого модуля есть раздел `backup` в манифесте, и на контроллер. Контракт задания и итога: `job.schema.json`. Решение и поправки этапа 0: `docs/adr/0007-m6-updates-backups-restore.md`, проверки: `docs/m6/stand-results.md`.

## Что делает
Образ собирается на сервере из `Dockerfile` (база `offen/docker-volume-backup@sha256:9b611d0a…`, v2.51.0; добавлены `docker-cli`, `curl`, `age`, `coreutils`, `jq` с закреплёнными версиями alpine 3.24, суффиксы `-rN` взяты из APKINDEX). Скрипт `orbit-backup.sh` работает в режимах:
- `run`: команды `pre` (только задание контроллера), `pg_dump -Fc` через `docker exec` в `/backup/dumps`, `manifest.json` (задание без секретов), архив и шифрование age (X25519) средствами offen, ротация по числу копий уровня, отправка частями в Telegram. Последняя строка stdout: JSON итога.
- `verify`: расшифровка копии потоком `age -d | tar -xz`, временный postgres без сети (`--network none`) того же образа, `pg_restore`, счётчики строк и последняя ревизия миграций. Приватный ключ только через stdin, файл ключа удаляется в trap.
- `restore`: остановка контейнеров `stop`, `pg_restore --clean --if-exists --no-owner`, замена содержимого томов и файлов (подключены на запись), запуск контейнеров (в том числе при сбое).

Файлы копий в `local_dir` (`/archive`) имеют права 600 (`umask 077`).

## Отклонения от документации offen
| Отклонение | Причина |
|---|---|
| Ротация по числу копий уровня (`keep`), `BACKUP_RETENTION_DAYS=-1` | offen умеет только дни; уровни daily/weekly/monthly/pre_update хранятся по числу |
| Отправка в Telegram своим кодом (`split`, `sendDocument` через curl) | у offen нет нужного: части 45 МиБ (лимит загрузки 50 МБ), повтор при 429 по `retry_after` |
| Дампы `docker exec <контейнер> pg_dump` вместо меток `docker-volume-backup.archive-pre` | exec-метки читаются только с целевых контейнеров, у Orbit контейнеры чужих стеков |
| Постоянный контейнер `sleep infinity` | Komodo не выкатывает стек, где все сервисы под `profiles` (S1 стенда M6); бэкап запускается разово: `docker compose run --rm --entrypoint /usr/local/bin/orbit-backup backup <режим> <задание>` |
| Каталог копий `local_dir` задан параметром модуля (по умолчанию `/var/backups/orbit`) | контекст шаблона пока не содержит `topology.backups`; значение должно совпадать с `topology.backups.local_dir` (TODO ядра: подставлять автоматически) |
| Токен бота `TELEGRAM_BOT_TOKEN` как секрет модуля | модулю недоступна чужая Variable `ORBIT_TELEGRAM_BOT_TOKEN`; ядро пишет её копию в Variable модуля (`core_secrets`) |

## Ручная сборка частей из Telegram
Части называются `<файл>.age.part.000`, `.001`, … Скачать все, затем:
```
cat <файл>.age.part.* | age -d -i key.txt | tar -xz
```
Бот Telegram отдаёт файлы по `getFile` только до 20 МБ, поэтому части 45 МиБ скачиваются из клиента вручную.

## Не проверено на стенде
Итоговый скрипт целиком (проверены его части S1, S2, S5), `verify` с `pg_isready -h 127.0.0.1`, замена содержимого каталогов в `restore`.
