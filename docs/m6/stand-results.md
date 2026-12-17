# M6: журнал стенда

Стенд описан в docs/stand.md. Komodo 2.3.4, образ Orbit `orbit:m5-02a44af`, топология T3 на Caddy. Перед этапом 0 сделан снимок `pre-M6` всех 6 VM, все были выключены. Опасные пункты S4, S5 и S7 заказчик подтвердил 17.12.2026. После S4 и S5 ctl и main возвращены на `pre-M6`.

## Этап 0 (17.12.2026)

| № | Что проверялось | Итог |
| --- | --- | --- |
| S1 | П8: контейнер бэкапа через Komodo, дамп через docker exec | подтверждено, с поправками (ниже) |
| S2 | Части больше 50 МБ в Telegram, ручная сборка | подтверждено; `retry_after` не вызван |
| S3 | `km database backup/restore` разово | подтверждено; **код выхода restore не отражает сбой коллекции** |
| S4 | Репетиция A12: перенос Core на чистую ОС с томом `keys` | подтверждено, около 6,5 мин до агентов Ok |
| S5 | Официальная форма обновления, старый образ после миграции | подтверждено для бота (падает), для панели вывода нет |
| S6 | Stack Write у `orbit-service`, деплой служебным ключом | подтверждено, `[[секрет]]` подставляется |
| S7 | `systemd-run` через nsenter переживает перезапуск Core и periphery | подтверждено |
| S8 | deb как цель A11 | подключена командой A2 |

### S1. Контейнер бэкапа (main)

Прототип собран из `FROM offen/docker-volume-backup@sha256:9b611d0a…` (v2.51.0), `apk add docker-cli curl age coreutils`, `COPY --chmod=0555`. Стек Komodo `files_on_host` создан API администратора.

- **Стек только из сервисов в `profiles` Komodo не выкатывает.** `DeployStack` падает на этапе Compose Up: «no service selected». Файл `.env` стека при этом уже записан на этапе Write Environment File. Поэтому в стеке оставлен сервис без profiles: `entrypoint: ["sleep", "infinity"]`, `init: true`, `restart: unless-stopped`. Сам бэкап запускается разово: `docker compose -p <проект> --env-file .env run --rm --entrypoint /usr/local/bin/orbit-backup backup`.
- **Сборка.** Деплой собирает образ на `compose up`: шаг pull образ с `pull_policy: build` пропускает. Первый деплой занял 26 с. При каждом `compose run` образ пересобирается из кэша, это секунды. Файлы стека Komodo пишет с правами 600 root, `COPY --chmod` справляется.
- **В образе offen v2.51.0 alpine 3.24.4, а не 3.25.** Исследование указывало 3.25 по ветке main. Отсюда версии apk: age 1.3.2, docker-cli 29.9.3, curl 8.23.0, coreutils 9.11. `age-keygen -pq=false` принят (код 0), ключ `age1…` длиной 62 символа (X25519).
- **Разовый запуск через терминал служебного ключа:**
  - дамп `docker exec remnawave-db pg_dump -U postgres -d postgres -Fc` весит 150 КБ;
  - архив `s1-main-<UTC>.tar.gz.age` весит 78 КБ, итоговое имя файла = `BACKUP_FILENAME` + `.age`;
  - весь запуск 5,2 с, код 0;
  - внутри архива пути `backup/dumps/…`.
- **Ошибка шифрования.** При неверном `AGE_PUBLIC_KEYS` offen пишет ERROR «malformed recipient», и `compose run` завершается с кодом 1. Маркер терминала Komodo показывает код последней команды. Пайп его скрывает, поэтому Orbit передаёт код скрипта без пайпа.
- **Права.** Архив в `/archive` создаётся с правами 644 root, поэтому обёртке нужен `umask 077`.
- **Целостность.** Обрезанный `.age` age отвергает: код 1, «failed to decrypt and authenticate payload chunk».

### S2. Telegram (main, тестовый бот)

- 120 МБ случайных данных → age → `split -b 45M -d -a 3`. Получились части 47 185 920, 47 185 920 и 31 488 184 байт.
- `curl -F document=@part sendDocument` отправил их за 41, 49 и 55 с, примерно 1 МБ/с с VM.
- Ответ Telegram содержит имя и username чата, поэтому в журнал Orbit он целиком не пишется.
- Часть 53 477 376 байт (51 МиБ) отвергнута сразу: HTTP 413 `{"ok":false,"error_code":413,"description":"Request Entity Too Large"}`.
- Заказчик подтвердил, что все три части пришли в чат тестового бота.
- Части, склеенные `cat`, совпадают с архивом по sha256. `cat | age -d` возвращает исходный файл.
- Не проверено: ответ 429 с `retry_after` (вызвать не удалось), лимит getFile 20 МБ (известен только из документации).

### S3. `km database backup/restore` (ctl)

- **Бэкап.** `docker run --rm --network komodo_default … ghcr.io/moghtech/komodo-cli:2.3.4 km database backup -y` (digest образа `sha256:921c88c4…`) с монтированием каталога в `/backups`:
  - 15 с, 2 МБ, из них `Stats.gz` 1,7 МБ;
  - каталог создаётся с правами 755, файлы 644.
- **Неверный пароль.** «Failed to list collections on source db», код 1.
- **Восстановление в пустую БД.** Второй проект compose, тома проекта: 10 с, код 0. Каталог можно монтировать `:ro`.
- **Восстановление в непустую БД.** Код 0, предупреждения нет.
- **Повреждённый файл коллекции.** При обрезанном `Server.gz` вывод содержит `ERROR [Server]: Failed to get next line: unexpected end of file`, но затем «Finished restoring database ✅», и код 0. **Код выхода сбоя не отражает.** Orbit проверяет вывод на строки ERROR и сверяет счётчики «Restored N items» с «Backed up N items».

- **Формат вывода** (17.12.2026, вечер; бэкап рабочей БД и восстановление во второй проект compose с пустыми томами, затем `down -v`). После снятия ANSI-кодов:
  - бэкап: `<UTC>  INFO [Server]: Backed up 6 items`, в конце «Finished backing up database ✅» и «No backups to prune»;
  - восстановление: `<UTC>  INFO [Server]: Restored 6 items`, в конце «Finished restoring database ✅»;
  - имя коллекции в квадратных скобках стоит перед числом; коллекций 13 (Tag, Server, Alerter, Alert, Builder, User, UserGroup, ApiKey, Stack, Variable, Procedure, Update, Stats), порядок при восстановлении другой;
  - на стенде все 13 счётчиков совпали (Stats 26 502, восстановление 10 с).

### S4. Репетиция A12 (ctl)

- **Сбор архива контроллера: 22 с, 7 МБ.** В архив вошли:
  - дамп `km`;
  - том `komodo_keys` целиком;
  - `compose.env` и `ferretdb.compose.yaml`;
  - `data`, `secrets`, `ca`, `gatus` Orbit (снимались при остановленном контейнере Orbit);
  - каталоги `gatus`, `ingress`, `ingress-caddy` (сокет admin.sock Caddy tar пропускает).
- **Том `komodo_keys` общий у Core и periphery контроллера:** в нём `core.*` и `periphery.*`. Ключ periphery обновился 17.12 в 06:00 (`auto_rotate_keys`). Поэтому дамп БД и том `keys` снимаются вместе.
- **Не хватало в архиве:** `/opt/orbit/komodo/secrets`. Это `db-password`, `jwt-secret` и `webhook-secret`, которые создаёт установщик. Их нужно класть рядом с `compose.env`.
- **Откат и установка.** ctl откачена на `lab-base` (тот же IP), в /etc/hosts записаны домены стенда. Затем `install.sh` одной командой со своим сертификатом и образом из файла: 225 с.
- **Подмена: 55 с плюс ручной запуск Caddy.** Шаги по порядку:
  1. `compose down -v` Komodo;
  2. возврат прежнего `compose.env`;
  3. `up --wait postgres ferretdb`;
  4. `km database restore` (без ERROR);
  5. `compose create core periphery` и распаковка `keys` в том;
  6. `up core periphery`;
  7. Orbit: остановка, возврат `data`, `secrets`, `ca`, `gatus`, запуск;
  8. снятие nginx установщика;
  9. распаковка `gatus`, `ingress`, `ingress-caddy` и запуск проекта `orbit-ingress-caddy`.
- **Результат:**
  - все 5 агентов Ok не позднее 111 с от начала подмены, от отката на `lab-base` около 6,5 мин;
  - администратор входит в Komodo и Orbit прежним паролем и TOTP;
  - серверы и инциденты Orbit на месте.
- **Повторный план** показал только «Файрвол ctl: +3 правил, включение UFW». Состояние UFW хоста в архив не входит, его возвращает план.
- **Ingress.** У контроллера стенда ingress Caddy, а установщик ставит nginx. Восстановление поднимает ingress по восстановленной топологии и снимает nginx установщика.
- **Загрузка VM.** После отката ctl трижды останавливалась в меню GRUB: после аварийных сбросов там таймаут 30 с. Нужно нажать Enter.

### S5. Официальная форма обновления (main)

Новее закреплённых версий релизов нет: backend 3.4.11, subscription-page 8.0.1, бот v5.3.0 последние на 17.12.2026. Поэтому проверка шла «назад и вперёд»: правка digest в compose и `docker compose -p <проект> up -d <сервис>`.

- **Subscription Page 8.0.1 → 8.0.0 → 8.0.1.** Контейнер пересоздаётся при смене digest: 30 с с загрузкой образа и 10 с без неё. `.Image` контейнера совпадает с index digest.
- **Панель 3.4.11 → 3.4.10 → 3.4.11.** Сообщения при старте: «132 migrations found», «No pending migrations to apply», затем шаги собственного скрипта панели. API отвечает 200. Миграции у обеих версий одинаковые, поэтому вывод «что делает старый образ панели на новой схеме» не получен.
- **Бот v5.3.0 → v5.2.1, в БД alembic `0143`.** «Can't locate revision identified by '0143'», перезапуск по кругу: `RestartCount` 7 за 75 с, при этом `State.Status` = `running`. Отсюда два вывода:
  - откат бота только с восстановлением БД (ADR 0007 подтверждён);
  - health роли должен учитывать перезапуски и ответ сервиса, а не только статус контейнера.
  Возврат на v5.3.0 прошёл, бот работает.

### S6. Права служебного пользователя (ctl)

- **С правом Stack Read.** `execute/DeployStack` отвечает 200 и возвращает Update в состоянии InProgress. Затем Update завершается с `success: false`, «Task Error: … Must have at least Execute permissions». Исход execute-вызовов судим только по итоговому Update. `UpdateStack` отвечает 500 «Must have at least Write permissions».
- **Выдача права.** `UpdatePermissionOnResourceType {user_target: {type: UserGroup, id}, resource_type: Stack, permission: "Write"}` (уровень передан строкой) даёт `all.Stack = "Write"`.
- **С правом Write.** Служебный ключ выполняет `UpdateStack` и `DeployStack` успешно. `GetVariable` секрета по-прежнему возвращает маску.
- **Подстановка секрета.** `[[ORBIT_TELEGRAM_BOT_TOKEN]]` в environment стека подставляется и при деплое служебным пользователем: значение в `.env` совпало с эталоном по sha256, права `.env` 600 root.

### S7. Юнит на хосте контроллера

- `systemd-run --unit … --collect` запущен из терминала служебного ключа через nsenter (образ periphery, как в `server/src/firewall/host.ts`).
- Терминал ответил за 1 с, код 0.
- Юнит перезапустил `komodo-core-1` и `komodo-periphery-1` (`docker restart`, код 0) и через 30 с дописал итог.
- Агенты вернулись в Ok примерно через 50 с. `--collect` удаляет юнит после завершения.

### S8. deb

- Откат на `pre-M1`, памяти 4 ГБ.
- На этом снимке остались следы M0: UFW включён (22/tcp от 192.168.56.1), контейнеры `g-local` и `g-pub`. Они убраны при подготовке стенда. Лабораторный УЦ и /etc/hosts настроены как на других VM.
- Команда подключения из экрана Серверы (A2): агент 2.3.4 Ok.
- Docker 29.10.2, Firewall Backend: iptables.

## Что меняется в задачах после этапа 0

- Стек `orbit-backup`: постоянный сервис-заглушка вместо `profiles`. Обёртка запускается с `umask 077`.
- Версии пакетов закрепляются по alpine 3.24 (age 1.3.2).
- Восстановление Komodo проверяется по выводу (ERROR) и счётчикам, а не по коду выхода.
- Архив контроллера дополнительно содержит `/opt/orbit/komodo/secrets`. Дамп БД и том `keys` снимаются одним заданием.
- Восстановление контроллера поднимает ingress по восстановленной топологии. Состояние UFW возвращает обычный план.
- health после обновления учитывает перезапуски контейнера.
- Исход execute-вызовов Komodo проверяется по итоговому Update.
