# Стенд M2: журнал проверок

## 14.12.2026. T0: запросы Komodo для доставки (orbit-ctl, Core 2.3.4, установка M1)

Перед проверками со всех VM снят снимок `pre-M2`. Вызовы шли с хоста на `https://komodo.lab.internal` от имени администратора (JWT после TOTP) и ключом служебного пользователя `orbit-service`. Тестовый стек `t0-probe`, Variable `T0_SECRET` и группа `t0-orbit-svc` после проверок удалены.

| Запрос | Итог |
| --- | --- |
| `write/CreateStack {name, config:{server_id, files_on_host:true, run_directory, file_paths:["compose.yaml"], project_name, config_files:[{path, services, requires}], environment}}` | 200, стек создан. `environment` хранится как текст с `\n` в конце. `env_file_path` по умолчанию `.env`. Каталог `run_directory` при создании не создаётся |
| `write/WriteStackFileContents {stack, file_path, contents}` | 200, ответ Update `WriteStackContents` с логом «File contents written to "<путь>"». Относительный путь берётся от `run_directory`, абсолютный пишется как есть. Недостающие каталоги создаются. Файлы получают `root:root 600`, каталоги `755` |
| **Periphery в контейнере (контроллер)** | Официальный compose Komodo монтирует с хоста только `/etc/komodo` (по тому же пути). Запись в `/opt/orbit-t0/...` ответила успехом, но файл оказался внутри контейнера Periphery, на хосте его нет. Bind-пути compose считаются на хосте, поэтому стек вне `/etc/komodo` на контроллере работать не будет. На серверах с Periphery в systemd вопроса нет. **Нужно решение заказчика** |
| `execute/DeployStack {stack}` | 200 сразу, Update со `status: "InProgress"`. Итог появляется только в Update: Orbit ждёт `read/GetUpdate {id}` до `status: "Complete"` и проверяет `success` |
| `.env` и секреты | Komodo пишет `.env` (`root 600`) из `environment`. `[[T0_SECRET]]` подставлен: в контейнере `APP_TOKEN` равен значению секретной Variable |
| `read/GetStack` | `info.remote_contents`: фактическое содержимое compose и всех `config_files` на сервере (`[{path, contents, services, requires}]`), `info.remote_errors`; `info.deployed_contents`: файлы на момент последнего деплоя. `deployed_hash` и `latest_hash` у стеков «файлы на сервере» `null`. План строится по `remote_contents` |
| `execute/DeployStackIfChanged` | Без изменений ничего не запускает (Update не создаётся). После `WriteStackFileContents` в файл из `config_files` запускает деплой |
| `config_files[].requires: "Redeploy"` | Деплой идёт (`compose up -d`), но контейнер не пересоздаётся: изменился только примонтированный файл, compose тот же. Новое содержимое не подхватывается |
| `config_files[].requires: "Restart"`, `services: ["web"]` | `DeployStackIfChanged` выполняет `RestartStackService` только для `web`, новое содержимое подхвачено. Для nginx Orbit вместо перезапуска делает `nginx -t` и `nginx -s reload` (ADR 0003) |
| `write/UpdateStack {id, config:{run_directory}}` и `write/DeleteStack {id}` | Через nginx стенда ответили 504 (таймаут 60 с), но изменения применились. Клиент Orbit считает таймаут исходом «неизвестно» и сверяет состояние через `GetStack`/`ListStacks`. Смена `config_files` через `UpdateStack` ответила быстро |
| `execute/DestroyStack {stack}` | Контейнеры стека удалены |
| `write/CreateVariable {name, value, description, is_secret:true}` | 200. Служебный пользователь через `GetVariable` видит `#########` |

### Права служебного пользователя (ТЗ 17, отложено из M1)

| Проверка | Итог |
| --- | --- |
| Права после мастера M1 | `ListUserTargetPermissions` пусто. `terminal/execute` и `GetStack` отвечают 500: «Must have at least Read permissions, as well as these specific permissions: [Terminal]» |
| `write/UpdatePermissionOnTarget {user_target:{type:"User", id}, resource_target:{type:"Server", id}, permission:{level:"Read", specific:["Terminal"]}}` | 200 `{}`. После этого терминал работает: `uid=0(root)`, есть `docker`, видны контейнеры хоста. На контроллере терминал открывается внутри контейнера Periphery |
| Права на сервер и стеки | `Read` на сервер не даёт `Read` на стеки этого сервера |
| Группа | `CreateUserGroup {name}`, `AddUserToUserGroup {user_group, user}` (имена принимаются), `UpdatePermissionOnTarget` с `user_target:{type:"UserGroup", id:<имя>}`: права группы действуют |
| `write/UpdatePermissionOnResourceType {user_target, resource_type:"Server"|"Stack", permission}` | Права на все ресурсы типа, в том числе будущие: терминал на любом сервере и `GetStack` работают без выдачи по каждому серверу |
| `DeployStack` от служебного пользователя с `Read` на стеки | 200 и Update, который завершается `success:false`: «Must have at least Execute permissions». Отказ виден только в Update |
| `DeleteUserGroup {id:<имя>}` | 500 «failed to query db for UserGroups»: нужен `_id` группы, а не имя |

Вывод для Orbit: служебный пользователь получает права через группу `orbit-service` на тип ресурса: Server `Read` + `Terminal` (перезагрузка nginx и фоновые команды) и Stack `Read` (чтение состояния). Изменения (деплой, запись файлов, Variables) Orbit делает от имени вошедшего администратора.

### Дополнительно: запросы, на которые опирается план (T5)

Временный стек `t0b`, Variable `T0B_SECRET` и группа `t0-orbit-svc` после проверки удалены (группа удалена `DeleteUserGroup {id: <_id>}`).

| Запрос | Итог |
| --- | --- |
| `CreateStack` с `server_id: "ctl"` (имя) | Принимается: Komodo сохраняет id сервера. `ListStacks` отдаёт `[{id, type, name, template, tags, info:{server_id, server_name, files_on_host, state, project_missing, missing_files, …}}]` |
| `config_files[].requires: "None"` | Принимается и хранится как значение по умолчанию: поле в ответе отсутствует |
| `ListVariables` (администратор) | `[{name, value, is_secret}]`, **значения секретных Variables открытым текстом**. Ответ нельзя логировать и писать в журнал. Для проверки наличия Orbit берёт только `name` |
| `GetVariable {name}` (администратор) | `{name, description?, value, is_secret}` со значением |
| `UpdateStack {id: <имя>, config: <полный config из GetStack>}` | 200 за ~1 с. Таймаут 504 был только при смене `run_directory` |
| `DeployStackIfChanged` без изменений | 200, тело похоже на Update (`operation: "DeployStack"`, `status: "InProgress"`), но **без `_id`**, а в `ListUpdates` записи не появляется. Отсутствие `_id` значит «деплой не нужен» |
| `DeployStackIfChanged` после смены только `environment` | Деплой не запускается: изменение `.env` не замечается. Нужен явный `DeployStack` |
| `DeployStack`, когда файла из `config_files` нет на диске | Update `success: false`, этап «Validate Files»: «A file doesn't exist after writing stack». Все файлы пишутся до деплоя |
| `ListUpdates {query}` | Элементы содержат `id` строкой; `GetUpdate` отдаёт `_id.$oid` |
| Пути в `remote_contents` | Относительные, как записаны в `file_paths`/`config_files` |
| `config.pre_deploy {path:"", command, shell_mode:true}` | Команда выполняется перед `compose up` при `DeployStack`, рабочий каталог `run_directory`, `&&`/`||` работают (временный стек `t0c`, удалён). Komodo добавляет к команде `\n` в конце |
| `config.post_deploy {path:"", command, shell_mode:true}` | Выполняется после `compose up` (этап «Post Deploy» в Update), рабочий каталог `run_directory`; `docker compose -p <проект> exec -T <сервис> …` из него работает (временный стек `t0f`, удалён) |
| Образ acme.sh `--entrypoint openssl` | `docker run --rm --entrypoint openssl <образ acme.sh с digest> req -x509 -newkey ec …` создаёт самоподписанную пару: в образе есть openssl |
| Разовый сбой деплоя | Первый `DeployStack` стека `t0e` завершился `success:false` с «Timed out waiting for message / deadline has elapsed» без этапов compose; повтор на таком же стеке прошёл. Это сбой связи Core с Periphery, Orbit показывает его как отказ шага с текстом и повтор применения его исправляет |
