# M7: проверки на стенде

## Этап 0: допущения ADR 0008 (24.12.2026)

Стенд: orbit-ctl, main, node1, node2 из снимка `pre-G`; Komodo 2.3.4, Docker 28.5.2, Compose 5.8.1, бэкенд iptables. Перед откатом снят `pre-M7`, после проверок VM возвращены к `pre-G`.

Подготовка: в compose возвращены теги из инструкции (`backend:3`, `subscription-page:latest`, `node:latest`). Под `latest` локально поставлены более старые Subscription Page 8.0.0 и нода 3.4.5, чтобы в реестре был новый образ. Сверка до и после: `Id`, `Created`, `StartedAt`, `RestartCount` и образ контейнеров, sha256, права и время файлов, список образов.

| № | Итог | Доказательство |
| --- | --- | --- |
| Q1 | **Подтверждено** | main: проекты `remnawave`, `nginx` (`/opt/remnawave/nginx`), `subscription`, `remnawave-bedolaga-telegram-bot` (`docker-compose.local.yml`, `build: .`, клон v5.3.0 без правок). node1 и node2: `remnanode`. Агенты подключены. Кабинета нет. Бот `unhealthy` ещё до проверок, причина не выяснялась. Есть лишний тестовый стек `su-stack-0` |
| Q2, создание | **Подтверждено косвенно** | Стеки nginx, Subscription Page, бота и ноды созданы без изменений в контейнерах. Стек панели создан, когда её контейнеры уже были удалены (см. ниже), создание стека панели на работающей установке здесь не проверено (в M0 проверено) |
| Q2, удаление | **ОПРОВЕРГНУТО** | `DeleteStack` старого стека `adopt-remnawave` (проект `remnawave`) удалил контейнеры `remnawave`, `remnawave-db`, `remnawave-redis`. Тома остались. По исходникам Komodo 2.3.4 (`bin/core/src/resource/stack.rs`, `pre_delete`) перед удалением стека, который не `down` и не `unknown`, выполняется `docker compose -p <проект> down --remove-orphans`. Проверка M0 шла на стеке с чужим именем проекта, поэтому этого не показала |
| Q2, безопасное удаление | **Подтверждено** | `UpdateStack {server_id: ""}`, затем `DeleteStack`: пять стеков удалены, в журнале удаления нет этапа destroy, контейнеры и файлы без изменений |
| Q3 | **Подтверждено** | `DeployStack` с `auto_pull: false`: выполняются только `config` и `up -d`, образы не скачаны, контейнеры не пересозданы. Контроль: тот же стек Subscription Page с `auto_pull: true` скачал новый образ и пересоздал контейнер |
| Q4 | **Подтверждено** | Бот с `build: .` и `run_build: false`: сборки нет, контейнер не пересоздан |
| Q5 | **Подтверждено** | При пустом `environment` sha256, права и время `.env` не изменились, файл передан через `--env-file` |
| Q6 | **Подтверждено** | `docker-compose.override.yml` в `file_paths`: у панели, ноды и бота пересоздано по одному контейнеру, PostgreSQL, Redis и Valkey не тронуты. `build: !reset null` переводит бота на образ ghcr. Файл не попадает в `git status` клона. Ручной `docker compose up` панели ничего не меняет, а `docker compose -f docker-compose.local.yml up -d` бота (dry-run) пересоздал бы контейнер со сборкой |
| Q7 | **Подтверждено** | Прототип скрипта чтения на main, node1 и node2: контейнеры main и node1 и файлы без изменений, 15 секретов в выводе не найдены |

Не проверено: работоспособность бота на образе ghcr дольше первых секунд, nftables-бэкенд, Docker 29.
