# M8: результаты стенда

## Этап 0: проверка допущений (ADR 0009), 24.12.2026

Стенд: orbit-ctl, orbit-main, orbit-node1, orbit-node2 от снимка `pre-M7`, orbit-deb из текущего состояния; перед этим со всех снят `pre-M8`. Komodo 2.3.4, Docker 29.10.2, образ Orbit второго аудита.

| № | Итог | Что выяснено |
| --- | --- | --- |
| E1 | Пройдена | `ExportResourcesToToml` служебным ключом Orbit отдаёт 3 сервера и 6 стеков. Две выгрузки подряд и выгрузка после перезапуска Core совпадают побайтно. Порядок ресурсов повторяет порядок `targets`: **их надо сортировать**. Ни одно из 17 проверенных значений секретов (файлы Orbit, `.env` на ctl и main) в выводе не найдено, в `environment` и `pre_deploy` стоят ссылки `[[…]]`; в base64 внутри `pre_deploy` только сертификаты |
| E2 | Пройдена с поправками | См. ниже |
| E3 | Пройдена | Подпись Ed25519 (`openssl pkeyutl -sign -rawin`, Windows, OpenSSL 4.1.0) проверяется на Ubuntu 24.04 (OpenSSL 3.0.13), Debian 13 (3.5.10) и в `node:crypto` 26.14. Изменённый файл отвергается везде, код 1 |
| E4 | Пройдена | См. ниже |
| E5 | Пройдена | `docker volume ls` через терминал агента (около 0,3 с) находит `remnawave-db-data` и при работающей панели, и после `docker compose down`. **Деплой с отсутствующей Variable Komodo считает успешным:** все шаги `success: true`, контейнер получает буквальное `METRICS_PASS=[[E5_NO_SUCH_VARIABLE]]`. Поймать это может только план Orbit |
| E6 | **Не пройдена** | Docker 29.10.2 с `firewall-backend: nftables` на orbit-main, UFW применён из Orbit, `ip_forward=1` в sysctl, после перезагрузки: Docker и UFW запущены, сайт панели через nginx 200, контейнер достигает БД и DNS, но интернет (1.1.1.1:443) и соседний сервер (10.10.0.21:22) недоступны (тайм-аут). Причина: политика FORWARD DROP от UFW, цепочек Docker в `iptables` больше нет. С iptables на той же машине всё доступно. Решение: CR-52 |

### E2: git и ssh в образе Orbit

База `node:26-slim` это Debian 13; `git` 2.47.3, OpenSSH 10.0p2. Прирост образа 116 МБ. Проверено на Gitea 28.5.0 от uid 10001.

- Без записи в `/etc/passwd` `ssh` не работает: «No user exists for uid 10001». В Dockerfile нужен `useradd --uid 10001`.
- `git update-index --force-remove --stdin` в bare-репозитории падает: «this operation must be run in a work tree», и удалённые файлы остаются в экспорте. Помогает `GIT_WORK_TREE` на пустой временный каталог (задавать после `git init --bare`).
- Прошли: пустой репозиторий (`ls-remote --exit-code`, код 2), первая отправка, повтор без изменений (дерево совпало, коммит не нужен), удаление исчезнувшего файла, чужой коммит (`[rejected] (fetch first)`, затем коммит поверх).
- Ошибки: чужой ключ `Permission denied (publickey)`; ключ только на чтение проходит `ls-remote`, отказ виден лишь при push (`[remote rejected]`, строки `remote:`); защищённая ветка так же; изменённый ключ хоста `REMOTE HOST IDENTIFICATION HAS CHANGED` и `Host key verification failed`; закрытый порт `Connection refused`; нет ответа `Connection timed out` ровно через `ConnectTimeout`. Код `ls-remote` во всех случаях 128.
- Протоколы `ext` и `http` запрещены настройкой `protocol.allow=never`. Анонимный `ls-remote` по HTTP отличает публичный репозиторий (код 0) от приватного (128).
- Импорт: симлинк виден в `ls-tree -l` как режим `120000`, размер файла известен до чтения.
- SIGTERM только процессу `git` оставляет `ssh` работать: по таймауту завершать всю группу процессов.

### E4: ID образа, скачанного по digest

| Docker | Хранилище | `.Id` после `docker pull образ:тег@digest` |
| --- | --- | --- |
| 29.10.2 | containerd (overlayfs) | Равен digest |
| 28.5.2 | overlay2 | Другой (digest конфигурации) |

В пределах одного Docker ID устойчив: повторный pull, `docker tag`, поле `.Image` контейнера и `docker load` дают то же значение. Значит, сверять надо ID, полученный на самом контроллере сразу после загрузки, а не digest. После pull по digest голого тега нет: обращаться только как `образ:тег@digest`. Файл из нового образа достаётся через `docker create` и `docker cp` без запуска.

### Попутно

- Образы пробы и бэкапа (ветка работы 2) собираются на Docker 28.5.2.
- Контейнер `examples/modules/demo-page` с файлами 600 от root: `/health` 200, без пароля и с неверным паролем 401, с верным 200.
