# Komodo 2.3.4: экспорт ресурсов в TOML и обратный импорт

Дата: 24.12.2026. Источники: исходники moghtech/komodo на теге `v2.3.4`, документация, issues. На стенде ничего не проверялось. Код читался через WebFetch (пересказ небольшой моделью с цитатами), поэтому номеров строк нет, указаны файл и функция. Перед решениями по коду стоит сверить цитаты с самими файлами.

База ссылок: `SRC` = https://github.com/moghtech/komodo/blob/v2.3.4

## Вывод

**Рекомендация (а): выгружать TOML только для истории, в импорте Orbit не использовать.** Восстановление конфигурации делать из `topology.yaml` через черновик и план.

| № | Подпункт | Итог |
| --- | --- | --- |
| 1 | Методы экспорта | подтверждено по коду |
| 2 | Секреты | частично: Variables подтверждены; остальные поля Komodo не маскирует, по коду экспорта |
| 3 | Стеки Orbit в TOML | подтверждено по коду Orbit и Komodo, вывод целиком не получен на стенде |
| 4 | Стабильность | частично |
| 5 | Обратный импорт | подтверждено по коду; одноразовый импорт из текста не проверен |
| 6 | Issues | найдены значимые открытые дефекты |

Доводы за (а):
1. В TOML нет того, что нужно для восстановления: содержимого файлов стеков `files_on_host`, значений секретов (если не выгружать их открытым текстом), ключей агентов, пользователей, API-ключей, учётных записей реестров и git.
2. Komodo производен от топологии Orbit: план Orbit создаёт и правит те же стеки и alerter. Второй писатель (ResourceSync) конфликтует с первым. ТЗ 5: «Источник истины это хранилище Orbit».
3. Импорт Variables в 2.3.4 опасен: маска из `####` записывается как значение, а пустое `value` стирает секрет (#1402).
4. Sync выполняется с полными правами и может удалять ресурсы (`delete`, `managed`), минуя «план перед действием».

Как выгружать (предложение):
- `ExportResourcesToToml` с явным списком `targets`: серверы и стеки из топологии Orbit, отсортированные по имени. Не `ExportAllResourcesToToml`: он захватит созданное вручную в Komodo, где секреты могут лежать открытым текстом.
- `include_variables: false`, `user_groups: []`.
- Служебным пользователем, не JWT администратора. Alerter в этот список не входит: у служебной группы права только на Server и Stack. Alerter Orbit восстанавливается планом из топологии.

## Доказательства

### 1. Методы API

Оба в read API. Ответ `TomlResponse` с одной строкой: `pub toml: String`.
[SRC/client/core/rs/src/api/read/toml.rs](https://github.com/moghtech/komodo/blob/v2.3.4/client/core/rs/src/api/read/toml.rs)

| Метод | Параметры |
| --- | --- |
| `ExportAllResourcesToToml` | `include_resources` (по умолчанию `true`), `tags`, `include_variables` (`false`), `include_user_groups` (`false`), `existing` |
| `ExportResourcesToToml` | `targets: Vec<ResourceTarget>`, `user_groups: Vec<String>`, `include_variables` (`false`), `existing` |

[SRC/bin/core/src/api/read/toml.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/api/read/toml.rs):
- Виды ресурсов (макрос `extend_targets!`): «Alerter, Builder, Server, Swarm, Stack, Deployment, Build, Repo, Procedure, Action, ResourceSync».
- ResourceSync попадает только при пустом `file_contents` и заданном `files_on_host`, `repo` или `linked_repo`.
- Права: каждый target проверяется на `PermissionLevel::Read` (`get_check_permissions`). Администратору доступно всё, остальным по правам; при `transparent_mode` Read есть у всех ([SRC/bin/core/src/permission.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/permission.rs)). У Orbit `KOMODO_TRANSPARENT_MODE=false` (installer/templates/komodo.compose.env:44).
- UserGroups: администратор получает все группы, остальные только свои.
- Теги выгружаются именами внутри ресурса (`convert_resource`, [SRC/bin/core/src/sync/toml.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/sync/toml.rs)). Отдельных блоков тегов в `ResourcesToml` нет ([entities/toml.rs](https://github.com/moghtech/komodo/blob/v2.3.4/client/core/rs/src/entities/toml.rs): ресурсы, `user_groups`, `variables`).

### 2. Секреты

Variable с `is_secret=true`, при `include_variables`:
- не администратор (в том числе служебный пользователь): `if !user.admin && variable.is_secret`, значение заменяется на `#` той же длины (`read/toml.rs`);
- администратор: значение открытым текстом;
- то же в `GetVariable` и `ListVariables` ([read/variable.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/api/read/variable.rs)), на стенде M2 служебный пользователь видел `#########` (server/src/komodo/client.ts:232).

Маска раскрывает длину секрета. Переменная без `is_secret` выгружается всем открытым текстом.

Прочие поля. В коде экспорта единственная маскировка это Variables выше; `webhook_secret`, `passkey`, url alerter не обрабатываются (`read/toml.rs`, `sync/toml.rs`). Значит всё, что записано в конфигурацию буквально, попадёт в TOML открытым текстом у любого, кому доступно чтение:

| Поле | Замечание | У Orbit |
| --- | --- | --- |
| `environment` стека, `file_contents`, `pre_deploy`, `post_deploy` | буквальный текст; ссылки `[[VAR]]` остаются ссылками | секреты ссылками `[[VAR]]` |
| `webhook_secret` стека, sync и др. | открытым текстом, по умолчанию пуст | не задаётся |
| URL Custom alerter | открытым текстом | секрет ссылкой: `/hooks/komodo/[[...]]` (server/src/monitoring/collect.ts:206) |
| `passkey` Server | «Deprecated. Use private / public keys instead» ([entities/server.rs](https://github.com/moghtech/komodo/blob/v2.3.4/client/core/rs/src/entities/server.rs)); если задан, выгрузится | не задаётся (grep по server/src, installer, modules пуст) |
| содержимое Action, переменные Procedure | открытым текстом (вывод из отсутствия маскировки) | не создаются |

Не ресурсы, в `ResourcesToml` отсутствуют: токены реестров и git providers (в стеке только имя `registry_account`), onboarding keys, API-ключи, пользователи, ключи Core и агентов.

Документация komo.do о том, что открытым текстом секреты получают пользователи с правом Write ([Sync Resources](https://komo.do/docs/automate/sync-resources)), описывает, по всей видимости, уже 2.4 ([релиз v2.4.0](https://docs.mogh.tech/komodo/docs/releases/v2.4.0): «a file exported by a user without `Write` can be synced as it is»). Для 2.3.4 верно правило из кода: по признаку администратора.

### 3. Что окажется в TOML для стеков Orbit

- Стеки модулей (server/src/plan/plan.ts:158-180): `files_on_host: true`, `run_directory`, `file_paths`, `project_name`, `config_files` (пути, `services`, `requires`), `environment`, `pre_deploy`, `post_deploy`, сервер по имени (`server_id` переименован в `server`, `sync/toml.rs`).
- **Содержимого compose и конфигов не будет.** В `files_on_host` файлы лежат на сервере; Komodo держит их в `StackInfo.remote_contents`, а экспортируется `config`. `file_contents` это «for management in the UI» ([entities/stack.rs](https://github.com/moghtech/komodo/blob/v2.3.4/client/core/rs/src/entities/stack.rs)).
- `environment`: секреты только как `ИМЯ=[[VARIABLE]]` (server/src/render/render.ts:113-126, чужие ссылки отклоняются). Несекретные значения из `env_template` буквально.
- `pre_deploy` ingress: fullchain своего сертификата в base64 (публичная часть), приватный ключ ссылкой `[[...]]` (modules/ingress-nginx/module.yaml:36-41).
- Принятые стеки (server/src/adoption/stacks.ts:132-134): `environment: ''`, только пути.
- Значения по умолчанию опускаются (`minimize_partial`, `skip_empty_string`, `sync/toml.rs`).

### 4. Стабильность вывода

- Порядок видов ресурсов фиксирован; внутри `ExportResourcesToToml` идёт по порядку `targets` (вывод из описания кода), поэтому Orbit сортирует список сам.
- Variables отсортированы по имени (`sort(doc! { "name": 1 })`).
- UserGroups не сортируются (`find_collect` без sort); `users` и `permissions` внутри группы сортируются, карта `all` нет ([sync/user_groups.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/sync/user_groups.rs)).
- Времени, статусов и ID в выводе быть не должно: экспортируется `config` с заменой ID на имена. Побайтовое совпадение двух выгрузок подряд **не подтверждено** (стенд).
- После смены версии Komodo diff возможен без изменений в конфигурации (другие значения по умолчанию и поля). Это предположение.

### 5. Обратный импорт

- Источники ResourceSync: `repo` / `linked_repo`, `files_on_host` («on the Komodo Core host»), UI (`file_contents`). Поля и умолчания: `managed=false`, `delete=false`, `include_resources=true`, `include_variables=false`, `include_user_groups=false`, `match_tags`, `resource_path` ([entities/sync.rs](https://github.com/moghtech/komodo/blob/v2.3.4/client/core/rs/src/entities/sync.rs)).
- `CommitSync` это обратное направление (UI в файл) и требует managed: «Cannot commit to sync. Enabled 'managed' mode.» ([write/sync.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/api/write/sync.rs)). Применяет файл `RunSync`.
- `let delete = sync.config.managed || sync.config.delete;` (там же): managed всегда удаляет отсутствующее в файле. Группы при `delete` удаляются даже при пустом списке (`sync/user_groups.rs`).
- Ресурсы сопоставляются по имени; незаданные в TOML поля приводятся к умолчаниям, в update уходит diff ([sync/execute.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/sync/execute.rs)).
- Одноразовый импорт из текста: по модели это `CreateResourceSync` с `file_contents`, затем `RunSync` и удаление sync. Отдельного метода «import» не найдено. **Не подтверждено** (стенд).
- Секретные Variables: `update_value: original.value != variable.value`, `run_updates` пишет `value: variable.value`, проверки на маску нет ([sync/variables.rs](https://github.com/moghtech/komodo/blob/v2.3.4/bin/core/src/sync/variables.rs)). **Импорт маски перезапишет секрет строкой из `#`.** Исправление есть только в 2.4.0: «Secrets set to `##############` in a sync file keep their current value» (по заметкам о релизе).
- Конфликт с Orbit: sync изменит стеки, следующий план Orbit вернёт их к топологии; при `delete` может удалить принятые и служебные ресурсы. Стеки `files_on_host`, созданные из TOML на чистом Komodo, не получат файлов. Серверы из TOML не получат ключей агентов (вывод по составу `ServerConfig`: ключ в `ServerInfo`).

### 6. Issues (состояние на 24.12.2026)

| Issue | Суть | Касается Orbit |
| --- | --- | --- |
| [#1402](https://github.com/moghtech/komodo/issues/1402), открыт | «ResourceSync wipes secret variable values when include_variables = true»: `is_secret` без `value` очищает значение | импорт Variables |
| [#1775](https://github.com/moghtech/komodo/issues/1775), открыт, 2.3.4 | экспортированный TOML с `\` в regex Procedure невалиден | только Procedures |
| [#1718](https://github.com/moghtech/komodo/issues/1718), открыт, 2.3.4 | Alerter с `resources`/`except_resources`: вечный pending | Orbit этих полей не задаёт |
| [PR #1743](https://github.com/moghtech/komodo/pull/1743), не слит | «sync files still store secret values in plaintext» даже в 2.4 | аргумент не выгружать Variables |
| [PR #1582](https://github.com/moghtech/komodo/pull/1582), открыт | UserGroup sync молча теряет права (по заголовку, содержимое не читал) | аргумент не выгружать группы |

Замечание вне вопроса: вышел Komodo 2.4.0 (декабрь 2026): шифрование секретов в БД, откат на 2.3 только из дампа, другая маскировка. Orbit закреплён на 2.3.4; выводы выше для 2.4 нужно перепроверить.

## Что это меняет в ТЗ

- 4.4 (`komodo/ экспорт ресурсов Komodo (TOML)`) менять не нужно.
- A16 и F13: «импорт восстанавливает конфигурацию» читать как импорт `topology.yaml` и остального экспорта Orbit; `komodo/` в импорте не участвует. Это стоит записать в ADR этапа; если заказчик считает формулировку ТЗ неоднозначной, оформить уточняющий CR.
- Состав `komodo/`: только серверы и стеки из топологии, без Variables и групп.

## Запасной вариант

В таблице 21.1 отдельного запасного варианта для этого пункта нет (П1 касается `ResourceSync delete=false`). Если стенд покажет нестабильный вывод или секреты в нём: **(в)**, убрать `komodo/` через CR. Восстановление не пострадает, так как опирается на топологию Orbit и бэкап БД Komodo (ТЗ 14).

## Что проверить на стенде

Нужны orbit-ctl и хотя бы один подключённый сервер с применённой топологией (с Bedolaga или Remnawave, мониторингом, своим сертификатом и принятым стеком, если есть).

1. `ExportResourcesToToml` служебным ключом по серверам и стекам Orbit: успех при правах Read(Server) и Write(Stack).
2. В выводе нет ни одного значения секрета: сверить со значениями Variables (сравнение на стенде, значения не печатать).
3. Две выгрузки подряд, затем после рестарта Core и повторного применения без изменений: файлы идентичны побайтово.
4. `environment` и `pre_deploy` содержат `[[...]]`, а не подставленные значения.
5. Только если заказчик выберет (б): одноразовый sync из `file_contents` с `delete=false` на копии стенда, поведение серверов и стеков `files_on_host` на чистом Core.

Не проверялось и не нужно при (а): пункт 5, поведение `existing`, `match_tags`.
