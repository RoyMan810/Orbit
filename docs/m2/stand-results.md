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

## 14.12.2026. ACME и контроллер на временном VPS (Ubuntu 24.04, 2 vCPU / 4 ГБ, публичный IPv4)

Временный VPS заказчика с тестовыми доменами Orbit и Komodo (A-записи на VPS). Не боевой сервер; после проверки заказчику рекомендовано удалить VPS или сменить пароль root. Образ Orbit собран на VPS из `feat/m2` (e7f9245) через `git archive`; Docker поставлен функцией `install_docker` установщика (официальный apt-репозиторий Docker 29.10.2, Compose v5.8.1). Мастер пройден через HTTP API Console.

| Проверка | Результат |
| --- | --- |
| Установщик с `--acme-email … --acme-staging` | Код 0. acme.sh в режиме daemon, HTTP-01 через webroot: оба домена выпущены на staging Let's Encrypt (`(STAGING) … YE1/YE2`), nginx отдаёт их |
| Повторный запуск установщика без `--acme-staging` | Код 0, но **сертификат не перевыпущен**: `acme.sh --issue --server letsencrypt` ответил «Skipping. Next renewal time is …» (код 2), осталась staging-пара. acme.sh хранит CA домена, продление тоже пошло бы через staging. **Ошибка M2, найдена на VPS**: при смене `acme_server` нужен `--force` (исправление в fix-c2, пункт 26) |
| Боевой выпуск (`--issue --server letsencrypt --force`) | Оба домена: «Cert success», издатель `Let's Encrypt YE1`, снаружи `ssl_verify_result=0`. Сразу после `nginx -s reload` новые соединения ещё ненадолго получали старый сертификат от завершающихся воркеров (плавная перезагрузка) |
| Ограничение доступа `allow`/`deny` | Сканер с чужого адреса получил 403. Gatus контроллера (`https://<домен Orbit>/api/health` из docker-сети 172.20.0.2) тоже получает 403: известный открытый вопрос M1 (`TODO(M2)` в конфигурации Gatus, решается в модуле monitoring-gatus) |
| Мастер | Пройден; разовый 502 `telegram_unreachable` на тестовом сообщении, повтор прошёл (Telegram с VPS доступен) |
| Захват ingress контроллера (первый план) | План: `stack.create` (`files_on_host`, `run_directory /opt/orbit/ingress`, `project_name orbit-ingress`, `pre_deploy sh ./certs.sh prepare`, `post_deploy sh ./certs.sh issue`), 4 × `file.write`, `stack.deploy {force:true}`. Применено, процедура `succeeded` за 10 с. **`DeployStack` уже запущенного проекта контейнеры не пересоздал**: ID и `StartedAt` у `orbit-nginx` и `orbit-acme` те же. `post_deploy` переустановил сертификаты (действительные, выпуск пропущен) |
| Повторный план после применения | Пуст (`steps: []`): `deployed_contents` совпал с желаемыми файлами |
| Принудительное продление `acme.sh --renew --ecc --force` | «Cert success», acme.sh сам выполнил сохранённый `--install-cert`: `fullchain.pem` обновлён, nginx до перезагрузки отдаёт старый серийный номер |
| Суточная перезагрузка планировщиком | Первый проход через 5 минут после старта Orbit: терминал Komodo от имени служебного пользователя (`komodo-service.json`), `certs.sh reload-if-renewed` → `reloaded`, процедура `ingress.reload succeeded` (автор `scheduler`), nginx отдаёт новый серийный номер. Без нового сертификата `reload-if-renewed` печатает `unchanged` и журнал не пишет. Права служебного пользователя (Terminal на сервер) достаточны |
