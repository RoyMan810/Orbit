# M6: исследование для бэкапов (ТЗ 14.1, ADR 0007)

Дата: 2026-12-17. Ничего не запускалось на серверах; всё из документации и исходников (main-ветки репозиториев, если версия не указана). Страницы читались через WebFetch (пересказ малой моделью), поэтому цитаты короткие, а критичные места помечены «проверить на стенде». Подтверждённое на стенде M0 не перепроверялось: docs/m0/П8.md, docs/m0/stand-results.md строки 255-300.

## Вывод

| # | Подпункт | Статус |
|---|---|---|
| 1.1 | Свежее ли v2.51.0, digest | подтверждено: v2.51.0 последний (2026-11-29), digest получен (проверить `docker buildx imagetools inspect` на стенде) |
| 1.2 | Имя архива и переменные | подтверждено по config.go; `.age` добавляется к имени |
| 1.3 | Код выхода `backup` при ошибке | частично: `must` вызывает `os.Exit(1)`; для разового запуска `backup` обёрнут в must, точная строка main.go по пересказу не видна; M0 подтвердил код 1 |
| 1.4 | exec-labels | подтверждено: читаются только метки целевых контейнеров, env-замены нет |
| 1.5 | Остановка контейнеров | подтверждено: только по метке на контейнере, без меток не останавливает |
| 1.6 | Тома :ro, bind каталога хоста | подтверждено примерами рецептов; bind: прямых слов в документации «можно» нет, по рецептам работает |
| 1.7 | Восстановление | частично: страница не описывает age; расшифровка по документации age |
| 1.8 | Базовый образ и пакеты alpine | подтверждено: alpine:3.25; age 1.4.0-r0, docker-cli 29.10.2-r0, curl 8.24.0-r0, coreutils 9.11-r3 |
| 2 | age CLI | подтверждено |
| 2.js | typage (npm `age-encryption`) | подтверждено: BSD-3-Clause, X25519, потоки |
| 3 | Telegram | подтверждено, кроме retry_after из официальной страницы (см. ниже) |
| 4 | split / сборка частей | подтверждено; busybox split не годится, ставить coreutils |

## Доказательства

### 1. offen/docker-volume-backup

**Версия и digest.**
- Последний релиз: v2.51.0, published_at 2026-11-29T20:33:53Z (https://api.github.com/repos/offen/docker-volume-backup/releases/latest). Новее нет.
- Docker Hub tags/v2.51.0 (https://hub.docker.com/v2/repositories/offen/docker-volume-backup/tags/v2.51.0): index digest `sha256:9b611d0a0f87add85a05ad7e13110f6d64363da8515da7103fc564a77d079c3f`; amd64 `sha256:40dbcb04b61b3caa167bdc8c8ac75dc96c4c46d4c1bcb8f9f007412549e4463a`; arm64 `sha256:d5cf2a7664e11c61f4dda3ef3376eb289870923f25dc05bee20c29b0bb3e776f`; arm/v7 `sha256:6bba2ec9a5c1d1137ca5cf43da89573b778ffb83b9fa7b6c1c560490a4dd0db7`; last_updated 2026-11-29T20:32:06Z. Закреплять index digest (`FROM offen/docker-volume-backup@sha256:9b61...`). Digest получен пересказом ответа API: сверить глазами/командой на стенде. ghcr.io не проверялся.

**Базовый образ** (https://raw.githubusercontent.com/offen/docker-volume-backup/main/Dockerfile): `FROM alpine:3.25` (сборка `golang:1.27-alpine`), `apk add --no-cache ca-certificates tzdata`, `ENTRYPOINT ["/usr/bin/backup", "-foreground"]`. Это main, а не тег v2.51.0: сверить `cat /etc/alpine-release` в образе на стенде. apk есть (alpine).

**Пакеты alpine v3.25 x86_64** (https://pkgs.alpinelinux.org/packages?branch=v3.25): `age` 1.4.0-r0 (community), `docker-cli` 29.10.2-r0 (community), `curl` 8.24.0-r0 (main), `coreutils` 9.11-r3 (main). Репозиторию community в образе включён по умолчанию в alpine-образах (не проверено; на стенде `apk add` покажет). Пакет `age` в alpine, судя по версии 1.4.0, включает `age-keygen` (проверить `age-keygen -pq=false` на стенде).

**Имя архива и переменные** (https://raw.githubusercontent.com/offen/docker-volume-backup/main/cmd/backup/config.go и docs/reference/index.md):
- `BACKUP_FILENAME` default `backup-%Y-%m-%dT%H-%M-%S.{{ .Extension }}`; strftime-плейсхолдеры; «Omitting them makes every run overwrite the previous backup».
- `Extension`: `none` даёт `tar`, иначе `tar.<compression>` (`tar.gz`, `tar.zst`). `BACKUP_COMPRESSION` default `gz`, допустимо `none|gz|zst`.
- `BACKUP_FILENAME_EXPAND` default false: разрешает `$VAR` в имени, симлинке и префиксе прунинга; в compose `$$`.
- `BACKUP_SOURCES` default `/backup`; `BACKUP_ARCHIVE` default `/archive` (локальная копия; «Local backups are skipped if nothing is mounted there»; пока каталог не смонтирован, бэкенд не создаётся: `os.Stat(BackupArchive)` в script.go).
- Шифрование age добавляет суффикс: `encFile := fmt.Sprintf("%s.%s", s.file, extension)` с extension `age` (encrypt_archive.go), т.е. `<имя>.tar.gz.age`. Вывод age не armored.
- Временный файл: `s.file = path.Join("/tmp", BackupFilename)` с подстановкой времени старта (script.go), потом копируется в `/archive`.
- Предсказуемое имя: задать фиксированное имя без strftime, например `BACKUP_FILENAME=orbit-<jobid>.{{ .Extension }}` (при `gz` и age результат `/archive/orbit-<jobid>.tar.gz.age`), а время/метку писать в имени уже обёрткой при переименовании. Без strftime предыдущий файл перезаписывается, поэтому обёртка должна работать в чистом каталоге `/archive` (отдельный на запуск) и сама переименовывать/переносить результат. Альтернатива: обёртка задаёт `BACKUP_FILENAME` с собственным timestamp через `BACKUP_FILENAME_EXPAND=true` и `$ORBIT_STAMP`. Оба варианта проверить на стенде.
- Список файлов в `/archive` после запуска даёт путь без угадывания: успех = появился ровно один файл `orbit-*.tar.gz.age`.

**Код выхода.** https://raw.githubusercontent.com/offen/docker-volume-backup/main/cmd/backup/command.go: `must` «should be the only place where the application exits forcefully», при ошибке логирует и `os.Exit(1)`; `runAsCommand` сам не выходит, возвращает `error running script`. В main.go `c.must(c.runAsCommand())` (по пересказу; сам main.go подтвердил только `must(...)` для `runPrintConfig`, `runInForeground`, `runAsCommand`). Неизвестная первая позиционная команда даёт `panic` (код 2 от рантайма Go). run_script.go: archive, process (encrypt), copy, prune идут последовательно, при ошибке фазы остальные не выполняются, т.е. prune после неудачи не вызывается (подтверждает M0). Итог для ТЗ: ненулевой код = неуспех, но успех всё равно проверять по файлу (ТЗ так и требует).

**Прунинг.** prune_backups.go: отрицательный `BACKUP_RETENTION_DAYS` отключает прунинг; удаление идёт по возрасту в днях и по `BACKUP_PRUNING_PREFIX`; комментарий в коде обещает «if config would delete all backups, it does nothing», реализация в backend-ах не видна (не подтверждено; M0 проверил ротацию по дням). Своя ротация по числу копий в обёртке нужна, поэтому `BACKUP_RETENTION_DAYS` оставить -1 (отключено).

**exec-labels против docker exec.** https://raw.githubusercontent.com/offen/docker-volume-backup/main/cmd/backup/exec.go (`runLabeledCommands`): фильтр контейнеров по метке фазы (`docker-volume-backup.archive-pre` и т.д.), плюс при `EXEC_LABEL` фильтр `docker-volume-backup.exec-label=<значение>`; команда берётся из метки контейнера. Страница https://raw.githubusercontent.com/offen/docker-volume-backup/main/docs/how-tos/run-custom-commands.md: команды задаются меткой `docker-volume-backup.[step]-[pre|post]`, «as long as the docker-volume-backup container can read its labels. That requires the Docker socket». Переменных окружения для pre/post-команд нет (reference: только `EXEC_LABEL`, `EXEC_FORWARD_OUTPUT`). Вывод: метки читаются только с целевых контейнеров, без меток на контейнерах Remnawave/Bedolaga ничего не выполнится; дампы делает обёртка через `docker exec`, как в ТЗ. Docker-клиент в offen опционален: создаётся, только если есть сокет или `DOCKER_HOST` (script.go), поэтому сокет в контейнер обёртки монтируется для её собственного docker-cli.

**Остановка контейнеров.** https://raw.githubusercontent.com/offen/docker-volume-backup/main/docs/how-tos/stop-containers-during-backup.md: останавливаются контейнеры с меткой `docker-volume-backup.stop-during-backup=true` (значение сопоставляется с `BACKUP_STOP_DURING_BACKUP_LABEL`). Чтобы не останавливать: не ставить метку на контейнеры (в ТЗ метки не ставим) и не задавать `BACKUP_STOP_DURING_BACKUP_LABEL`. Отдельного «выключателя» нет и не нужен. `BACKUP_STOP_CONTAINER_LABEL`, `BACKUP_STOP_SERVICE_LABEL` на странице reference отсутствуют (устаревшие). Также docs/how-tos/replace-deprecated-backup-stop-container-label.md существует (не читал). Остановка идёт в фазе archive с рестартом через defer (run_script.go).

**Тома и bind.** https://raw.githubusercontent.com/offen/docker-volume-backup/main/docs/recipes/index.md: рецепты монтируют источники `...:/backup/<имя>:ro` (например `data:/backup/my-app-backup:ro`), локальный архив как bind `${HOME}/backups:/archive`. Явного запрета bind-каталога в `/backup` нет, `BACKUP_SOURCES` это просто каталог внутри контейнера; значит `/srv/x:/backup/x:ro` ожидаемо работает (проверить на стенде, включая права и симлинки: `filepath.WalkDir` не следует симлинкам, симлинк пишется как запись). Для чтения требуется только доступ на чтение и запись в `/tmp` контейнера (create_archive.go; M0 использовал `docker run --rm --entrypoint backup`).

**Восстановление.** https://raw.githubusercontent.com/offen/docker-volume-backup/main/docs/how-tos/restore-volumes-from-backup.md: останов контейнеров, `tar` распаковка, временный alpine-контейнер с томом и `docker cp`; полный откат: `docker volume rm`, пересоздание и распаковка. Про age страница не пишет, а https://raw.githubusercontent.com/offen/docker-volume-backup/main/docs/how-tos/encrypt-backups.md говорит «Refer to age documentation for how to properly decrypt» (расширение `.age`). Расшифровка: `age -d -i key.txt file.tar.gz.age | tar -xz` (README age: `age --decrypt -i key.txt data.tar.gz.age > data.tar.gz`).

### 2. age (FiloSottile/age) и typage

- Последний релиз age: v1.4.0 (2026-12-01) (https://api.github.com/repos/FiloSottile/age/releases/latest). Совпадает с пакетом alpine 1.4.0-r0. Ключ по умолчанию теперь post-quantum.
- `age-keygen -pq=false`: «Generates a traditional X25519 key pair instead of the default post-quantum hybrid» (https://raw.githubusercontent.com/FiloSottile/age/main/doc/age-keygen.1.ronn). Без флага: `AGE-SECRET-KEY-PQ-1...` и получатель `age1pq1...`, который offen v2.51.0 отвергает (M0).
- `age-keygen -y`: «Reads an identity from <INPUT> or standard input and prints the matching recipient(s), one per line, without comments» (там же).
- `-o`: «If <OUTPUT> already exists, it is not overwritten». Формат вывода: комментарии `# created: ...`, `# public key: ...`, затем строка `AGE-SECRET-KEY-1...`; при выводе не в терминал публичный ключ печатается в stderr.
- Формат файла ключа (https://raw.githubusercontent.com/FiloSottile/age/main/doc/age.1.ronn): по идентичности на строку, пустые и `#`-строки комментарии, `AGE-SECRET-KEY-1...` (классический), `AGE-SECRET-KEY-PQ-1...`.
- `age -d -i PATH`: путь может быть файлом идентичностей, зашифрованным паролем файлом, SSH-ключом или `-` (читать идентичность со stdin); «In this case, the <INPUT> argument must be specified». Поэтому `-i -` с шифртекстом на stdin одновременно нельзя; для потока `cat part.* | age -d -i key.txt` ключ в файл (tmpfs, права 0600).
- Поток: `tar c ... | age -r age1... > f.age` (README age); `age -d -i key.txt < f.age | tar x`.
- Целостность (https://raw.githubusercontent.com/C2SP/C2SP/main/age.md): payload режется на чанки по 64 KiB, каждый ChaCha20-Poly1305, последний чанк помечен флагом 0x01; «Streaming decryption MUST signal an error if the end of file is reached without successfully decrypting a final chunk». Заголовок защищён HMAC-SHA-256. Значит порча или обрыв (в том числе потеря последней части при склейке) дают ошибку age и ненулевой код, но уже выданные чанки на stdout до ошибки могут быть отданы (поток): при расшифровке писать во временный файл и проверять код выхода (проверить на стенде).
- typage: npm `age-encryption` (на JSR `@age/age-encryption`), v0.3.1 (2026-08-28), лицензия BSD-3-Clause (package.json и LICENSE: «Copyright 2023 The age Authors»), зависит только от noble; Node.js 20+ (https://raw.githubusercontent.com/FiloSottile/typage/main/README.md). API (lib/index.ts, lib/recipients.ts): `generateIdentity()` вызывает `generateX25519Identity()` и возвращает `AGE-SECRET-KEY-1...` (X25519, без PQ); `generateHybridIdentity()` даёт `AGE-SECRET-KEY-PQ-1...`; `identityToRecipient(identity)` даёт `age1...` (для PQ `age1pq1...`); `Encrypter.addRecipient`, `encrypt(Uint8Array|string|ReadableStream)`; `Decrypter.addIdentity`, `decrypt(Uint8Array | ReadableStream)`. Потоки Web ReadableStream, в Node конвертируются через `Readable.toWeb`. Для мастера Orbit: `generateIdentity` (именно не hybrid) и `identityToRecipient`; проверка восстановления: расшифровать малый тестовый файл или заголовок/поток; для больших архивов быстрее вызвать `age -d` в контейнере. Версия 0.x: API может меняться, закрепить точную версию.

### 3. Telegram Bot API

- Лимит загрузки: «Bots can currently send files of any type of up to 50 MB in size; this limit may be changed in the future» (sendDocument, https://core.telegram.org/bots/api). Единица («MB» в байтах: 10^6 или 2^20) не указана. Часть 45 MiB = 47 185 920 байт < 50 000 000, то есть влезает при любом толковании. Запас на multipart-заголовки есть.
- sendDocument параметры: `chat_id` (Integer или String), `message_thread_id` (Integer, форум-темы), `document` (InputFile или String: file_id, HTTP URL или multipart/form-data upload), `caption` («0-1024 characters after entities parsing»), `disable_notification` («Sends the message silently»). Для загрузки файла метод должен идти как multipart/form-data («multipart/form-data (use to upload files)», раздел Making requests).
- Ответ об ошибке: JSON с `ok: false`, `error_code`, `description`, опционально `parameters` типа ResponseParameters (Making requests). Конкретный ответ при превышении размера (код и текст, например 413 Request Entity Too Large) официально не описан: не подтверждено, проверить на стенде.
- `retry_after`: поле ResponseParameters, «In case of exceeding flood control, the number of seconds left to wait before the request can be repeated». Официальную страницу в выдаче получить не удалось (раздел типов не попал в прочитанные фрагменты); формулировка взята из зеркал (aiogram docs https://docs.aiogram.dev/en/v3.30.0/api/types/response_parameters.html, hackage) и помечена как не подтверждённая официальной страницей.
- Лимиты частоты (https://core.telegram.org/bots/faq): не больше одного сообщения в секунду в чат (всплески допустимы, затем 429), в группу не больше 20 сообщений в минуту, до ~30 сообщений в секунду всего. Страница retry_after не упоминает. Рекомендация для обёртки: при 429 ждать `retry_after`, потом повтор; между частями пауза не менее 1-3 с; 5xx и сетевые сбои повторять с экспоненциальной паузой, ограничить число попыток (в сообщении о исходе указать, какие части не дошли).
- getFile: «For the moment, bots can download files of up to 20MB in size» (getFile); File object: «The maximum file size to download is 20 MB», ссылка действует «at least 1 hour». Вывод: бот не может скачать части 45 MiB; восстановление из Telegram через бота невозможно. Администратор скачивает файл вручную клиентом Telegram (пользовательский клиент без лимита бота; лимиты клиента в этом исследовании не проверялись: не подтверждено) и подкладывает на сервер (scp). Либо локальный Bot API сервер (https://github.com/tdlib/telegram-bot-api): «Download files without a size limit», «Upload files up to 2000 MB», что обошло бы оба лимита, но это отдельная служба: не входит в ТЗ.
- sendMediaGroup: «Use this method to send a group of photos, live photos, videos, documents or audios as an album. ... Documents and audio files can only be grouped in an album with messages of the same type»; `media` «must include 2-10 items». Для частей архива подходит (до 10 частей за вызов, `InputMediaDocument`), но лимит 50 МБ на файл остаётся, при ошибке альбом не повторяется по частям, а при одном файле альбом (минимум 2) неприменим. Рекомендация: последовательный sendDocument на часть с caption `имя, N/M, sha256` (проще повтор отдельной части); sendMediaGroup не использовать.

### 4. split и сборка частей

- Busybox (https://raw.githubusercontent.com/mirror/busybox/master/coreutils/split.c): опции только `-b N[k|m]` (с `FEATURE_SPLIT_FANCY` ещё `b`, `g`), `-l`, `-a`; `-d` не разбирается. В alpine `-d` через busybox, по этому источнику, недоступен (версия busybox в alpine 3.25 не сверялась).
- GNU coreutils (https://www.gnu.org/software/coreutils/manual/html_node/split-invocation.html): `-b 45M` = 45*1024*1024 (`MB` = 10^6), `-d` цифровые суффиксы, `-a 3` длина суффикса, префикс по умолчанию `x`. Поэтому в образ ставить пакет `coreutils` (alpine 3.25: 9.11-r3), вызывать `split -b 45M -d -a 3 file.age file.age.part.`.
- Сборка: `cat file.tar.gz.age.part.* | age -d -i key.txt | tar -xz`. Порядок: цифровые суффиксы фиксированной длины 000..999 сортируются глобом по алфавиту верно (максимум 1000 частей = 45 ГиБ).

## Что это меняет в ТЗ 14.1

1. Образ: закреплять `offen/docker-volume-backup@sha256:9b611d0a...` (v2.51.0) и в Dockerfile `apk add --no-cache docker-cli curl age coreutils`; версии пакетов привязаны к alpine:3.25 и дрейфуют: закрепить образ целиком по digest собственной сборки.
2. Переменные: `BACKUP_FILENAME` без strftime (фиксированное имя), `BACKUP_COMPRESSION=gz`, `BACKUP_RETENTION_DAYS` не задавать (прунинг выключен, ротация по числу копий скриптом), без `BACKUP_STOP_DURING_BACKUP_LABEL` и меток остановки; `AGE_PUBLIC_KEYS=age1...`; `EXEC_LABEL` не нужен.
3. Ключ: `age-keygen -pq=false` или typage `generateIdentity()`. Ключ в формате `age1...`; приватный `AGE-SECRET-KEY-1...` показывается один раз администратору, на сервере не хранится. Orbit не может «проверить восстановление» без приватного ключа: проверка выполняется только по заголовку/ожидаемому получателю либо администратор вставляет ключ на время проверки.
4. Восстановление из Telegram: предупредить, что бот не может скачать файлы больше 20 MB; в плане восстановления указать ручное скачивание частей клиентом Telegram и склейку `cat part.* | age -d | tar -xz`.
5. Код выхода не единственный признак успеха: ТЗ верно требует успех по появившемуся файлу.

## Запасной вариант (таблица 21.1, если не подтвердится на стенде)

- Если offen не годится как разовый запуск или `age1` по какой-то причине не принимается: своё шифрование в обёртке (`tar | age -r`), offen только для архива без `AGE_PUBLIC_KEYS` (`BACKUP_COMPRESSION=gz`), либо целиком скрипт на `tar` + `age` без offen (offen даёт в основном tar, шифрование, прунинг и расписание, чем мы не пользуемся).
- Если Telegram не принимает части или падает по лимитам: отправка на локальный Bot API сервер (2000 MB) или другое хранилище, например SFTP/S3 из offen; формулировка в таблице 21.1 в этом исследовании не сверялась.

## Что проверить на стенде

1. `docker buildx imagetools inspect offen/docker-volume-backup:v2.51.0` и сверка digest; `cat /etc/alpine-release`, `apk add docker-cli curl age coreutils` в образе, версии, наличие `age-keygen`, доступность community-репозитория.
2. Имя файла: запуск с `BACKUP_FILENAME=orbit-test.{{ .Extension }}` + `AGE_PUBLIC_KEYS`, итоговое имя `.tar.gz.age` в `/archive`; поведение при повторе (перезапись) и чистом каталоге; вариант с `BACKUP_FILENAME_EXPAND=true`.
3. Код выхода при ошибке (пустой `BACKUP_SOURCES`, неверный ключ, недоступный `/archive`) и что файл не появляется.
4. Bind-каталог хоста `/srv/x:/backup/x:ro` и том `:ro`; права, симлинки.
5. Сокет Docker в контейнере обёртки, `docker exec` дампов, отсутствие остановок контейнеров.
6. `split -b 45M -d -a 3` из coreutils; склейка и расшифровка; обрыв/усечение последней части и порча байта: код выхода `age -d` и что остаётся на stdout.
7. Telegram (тестовый бот и чат, не боевой): загрузка 45 MiB, 49 000 000 и 50 000 000+ байт, точный код и текст ошибки, 429 и `retry_after`, `message_thread_id`, `disable_notification`, время загрузки; скачивание части вручную клиентом.
8. typage: `generateIdentity` + `identityToRecipient`, ключ принимает offen; расшифровка архива из `age -r` потоком в Node 26 (память на больших файлах).

## Вывод для ADR 0007 (кратко)

- Образ-обёртка: `FROM offen/docker-volume-backup@sha256:9b611d0a0f87add85a05ad7e13110f6d64363da8515da7103fc564a77d079c3f` (v2.51.0, последний на 2026-12-17) + `apk add docker-cli curl age coreutils`.
- offen используется как архиватор и шифратор: фиксированное имя, gz, `AGE_PUBLIC_KEYS` (X25519), без остановки сервисов, без своей ротации; дампы БД, ротация по числу копий, нарезка `split -b 45M -d -a 3` и отправка в Telegram (sendDocument, последовательно, повтор по `retry_after`) делает скрипт-обёртка; успех = файл появился в `/archive`.
- Ключ шифрования: X25519, `age-keygen -pq=false` либо typage `generateIdentity()` (npm `age-encryption` 0.3.1, BSD-3-Clause, закрепить версию). Приватный ключ хранится у администратора.
- Ограничения принять в ADR: бот скачивает не более 20 MB, восстановление из Telegram только вручную; оригинальная ротация offen только по дням; PQ-ключи age пока не поддерживаются offen.
- Не подтверждено: код/текст ответа Telegram на превышение размера, `retry_after` по официальной странице, единица «MB» у Telegram, поведение offen при bind-каталоге и точное имя файла: закрыть на стенде.
