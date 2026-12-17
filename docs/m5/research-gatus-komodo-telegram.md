# M5: исследование Gatus, Komodo 2.3.4 Alerter, Telegram Bot API

Дата: 2026-12-16. Автор: researcher.

## Как читать источники

- Context7 не использован: его инструменты в этой сессии не были загружены. Всё сверено по официальным источникам.
- Исходники Gatus и Komodo читались через WebFetch (raw.githubusercontent.com на конкретном теге). Инструмент возвращает пересказ, а не текст с номерами строк. Поэтому ссылки даны как файл на теге плюс имя функции, номера строк не получены. Короткие цитаты приведены там, где инструмент их вернул.
- Утверждения из пересказа инструмента отмечены как «по коду». Критичные из них внесены в «Что проверить на стенде».
- Известное из docs/m0/П4.md, П10.md, stand-results.md не перепроверялось, кроме явно названных мест.

Базовые URL:
- G = https://raw.githubusercontent.com/TwiN/gatus/v5.38.0/
- K = https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/

---

## Вывод (сводка)

| № | Подпункт | Статус |
|---|---|---|
| 1.1 | Версия `stable` и последний релиз | подтверждено: оба v5.38.0 |
| 1.2 | Изменения после v5.38.0 | нет изменений: v5.38.0 последний релиз |
| 1.3 | Экранирование плейсхолдеров custom alerting | опровергнуто (экранирования нет, кроме `"` в `[RESULT_ERRORS]`) |
| 1.4 | Форма `GET /api/v1/endpoints/statuses`, key, пагинация | подтверждено по коду; ConditionResult не найден |
| 1.5 | Признак открытого алерта в API | не найден (по коду его нет в JSON) |
| 1.6 | `disable-monitoring-lock`, `concurrency` | подтверждено |
| 1.7 | `maintenance` в Gatus | подтверждено: гасит только алерты, проверки идут |
| 1.8 | External endpoints: push из Orbit | подтверждено |
| 1.9 | Перечитывание конфигурации | без изменений; найден новый риск (проверить на стенде) |
| 1.10 | `ui`, `web`, базовый путь | базовый путь не поддерживается (подтверждено документацией) |
| 1.11 | Условия, `client.*`, `ui.hide-*` | подтверждено |
| 1.12 | Зависимости между endpoint | нет (не найдено в коде и README); есть suites, это другое |
| 2.1 | Alerter API Komodo | подтверждено |
| 2.2 | Окна обслуживания Komodo | подтверждено; окно гасит и resolved |
| 2.3 | `ListAlerts` / `GetAlert` | подтверждено |
| 2.4 | `monitoring_interval` | подтверждено |
| 2.5 | Состояния StackStateChange | подтверждено; уровень всегда Warning, всегда resolved:true |
| 2.6 | Права для ListAlerts | подтверждено; создание alerter только админом |
| 3 | Telegram Bot API | подтверждено; `message_thread_id` главной темы General не проверялось |

---

## Доказательства

### 1. Gatus

#### 1.1 Версии

- Последний релиз v5.38.0, опубликован 2026-10-28T20:44:28Z. Источник: https://api.github.com/repos/TwiN/gatus/releases/latest (на 2026-12-16 других релизов новее нет).
- Тег `stable` ставится на каждый релиз. Источник: G.github/workflows/publish-release.yml, шаг `Docker meta`: `type=raw,value=stable` и `type=raw,value=latest`, образы публикуются и в Docker Hub, и в GHCR.
- Страница пакета https://github.com/TwiN/gatus/pkgs/container/gatus показывает `stable` = v5.38.0, digest `sha256:085ed63da963728965d00a3c78aa6167e3bf135218485b893201758e079e8415`. Этот digest получен через пересказ страницы, не через registry API. Сверить на стенде: `docker buildx imagetools inspect ghcr.io/twin/gatus:stable`.
- Тег `latest` отдельный: на странице пакета у него другой digest (`sha256:6bde4cf3...`, опубликован «3 days ago» по состоянию на чтение страницы). Есть отдельный workflow `publish-latest.yml`. Содержимое этого workflow не читалось, поэтому что именно собирает `latest`, не подтверждено. Закреплять по digest от тега релиза, не `latest`.

Релизы 5.27.0 ... 5.38.0 (https://api.github.com/repos/TwiN/gatus/releases). Только то, что касается нашего вопроса:
- v5.27.0: поддержка `(`, `)`, `+`, `&` в name/group; v5.27.1 откатил поддержку скобок в key.
- v5.28.0: `endpoints[].ui.hide-errors`.
- v5.30.0: окна обслуживания для external endpoints.
- v5.31.0: экранирование ключей endpoint в raw API URL.
- v5.35.0: `endpoints[].ui.resolve-successful-conditions`.
- v5.36.0: «rejects invalid security configs».
- v5.38.0: валидация maintenance windows для external/DNS/SSH; минимальный reminder interval учитывается для external endpoints; токен Telegram вырезается из ошибок отправки; Matrix с экранированием.
- В заметках релизов нет изменений по плейсхолдерам custom alerting и по перечитыванию конфигурации. «Нет в заметках» не означает «нет в коде»; поведение проверено по коду v5.38.0 ниже.

#### 1.2 Custom alerting, плейсхолдеры

Источник: G alerting/provider/custom/custom.go (по коду).
- Подстановка через `strings.ReplaceAll` в body и URL. URL-кодирования и JSON-экранирования нет.
- Единственное экранирование: в `[RESULT_ERRORS]` двойные кавычки заменяются на `\"` (`strings.ReplaceAll(strings.Join(result.Errors, ","), "\"", "\\\"")`). Обратные слэши и переводы строк не экранируются.
- `[ENDPOINT_NAME]`, `[ENDPOINT_GROUP]`, `[ENDPOINT_URL]`, `[ALERT_DESCRIPTION]` вставляются как есть.
- `[RESULT_CONDITIONS]` формируется как `` ✅ - `condition` `` / `` ❌ - `condition` `` через запятую, заполняется только если есть в body.
- `[ALERT_TRIGGERED_OR_RESOLVED]` = `TRIGGERED` или `RESOLVED`, переопределяется через `placeholders`.
- Успех: статус ответа ≤ 399 (`if response.StatusCode > 399` = ошибка). Редирект 3xx считается успехом. Тело успешного ответа не читается.
- Метод по умолчанию GET, заголовки через `request.Header.Set`.
- README (список плейсхолдеров): https://raw.githubusercontent.com/TwiN/gatus/v5.38.0/README.md, раздел «Configuring custom alerts»: `[ALERT_DESCRIPTION]`, `[ENDPOINT_NAME]`, `[ENDPOINT_GROUP]`, `[ENDPOINT_URL]`, `[RESULT_ERRORS]`, `[RESULT_CONDITIONS]`, `[ALERT_TRIGGERED_OR_RESOLVED]`.

Жизненный цикл алерта, по коду G watchdog/alerting.go (`HandleAlerting`):
- Флаг `Triggered` на алерте endpoint. Пороги читаются из объекта алерта при каждом результате.
- Отправка TRIGGERED не удалась: `Triggered` остаётся false, повтор при следующем неуспешном результате.
- Достигнут `success-threshold`: `Triggered = false`, запись удаляется, RESOLVED отправляется только при `send-on-resolved`. Комментарий в коде: «Even if the alert provider returns an error, we still set the alert's Triggered variable to false.» Значит, неудавшийся RESOLVED не повторяется.
- Напоминания (`minimum-reminder-interval`) только на пути отказа.
- Triggered-алерты сохраняются в хранилище (`UpsertTriggeredEndpointAlert`) и поднимаются при старте.
- Алерт отключён (`enabled: false`) при открытом инциденте: RESOLVED не придёт, `Triggered` остаётся true. Алерт убран из конфигурации: инцидент не закрывается этим кодом.
- Пороги по умолчанию: failure-threshold 3, success-threshold 2, minimum-reminder-interval 0, send-on-resolved false (README, таблица `alerts[]`).

Семафор: G watchdog/endpoint.go (`executeEndpoint`). Слот concurrency удерживается до конца функции, включая отправку алерта. Медленный приёмник алертов занимает слот проверок. Джиттера интервалов нет, одинаковые интервалы стартуют синхронно.

#### 1.3 Группы, API statuses, key

- `endpoints[].group` (README: «Group name. Used to group multiple endpoints together on the dashboard.»). G config/endpoint/endpoint.go: `Key()` вызывает `key.ConvertGroupAndNameToKey(e.Group, e.Name)`.
- G config/key/key.go: `sanitize(group) + "_" + sanitize(name)`. `sanitize`: нижний регистр, обрезка пробелов по краям, замена символов `/`, `_`, `.`, `,`, пробел, `#`, `+`, `&` на `-` (по коду). README: «`{key}` has the pattern `<GROUP_NAME>_<ENDPOINT_NAME>`», в обоих компонентах часть символов заменяется на `-`. Обратного преобразования нет. Разные имена могут дать один key; Gatus отклоняет дубликаты (G config/endpoint, `ValidateEndpointsConfig`, `ValidateUniqueKeys`: ключи endpoint, external endpoint, suites). Без группы key начинается с `_`.
- Маршруты (G api/api.go): `GET /api/v1/endpoints/statuses`, `GET /api/v1/endpoints/:key/statuses`, `GET /api/v1/suites/statuses`, `GET /api/v1/suites/:key/statuses`. Они закрыты middleware безопасности, только если задан `security`; без него открыты. Остальное без авторизации: `/api/v1/config`, бейджи, `uptimes`, `response-times`, `POST /api/v1/endpoints/:key/external` (проверяет токен сам), `/health`, `/metrics` (если включены метрики).
- Пагинация (G api/util.go, `extractPageAndPageSizeFromRequest`): `page` по умолчанию 1, `pageSize` по умолчанию 50 (`DefaultPage = 1`, `DefaultPageSize = 50`). Ограничение `pageSize` значением `storage.maximum-number-of-results` (по умолчанию 100) действует только при `page == 1`. Параметры `ev`/`er` в этом файле не найдены.
- Ответ списка: JSON-массив `endpoint.Status` (G api/endpoint_status.go). Поля Status (G config/endpoint/status.go): `name` (omitempty), `group` (omitempty), `key`, `results`, `events` (omitempty). Поле Uptime в JSON не выводится.
- Поля Result (G config/endpoint/result.go, json-теги): `status` (HTTP, omitempty), `hostname`, `duration` (наносекунды, time.Duration), `errors` (omitempty), `conditionResults` (omitempty), `success`, `timestamp`, `name` (omitempty). Не выводятся: IP, Connected, Body, сертификат. Структура ConditionResult: не найдено (файл не прочитан), поля `condition`/`success` предполагаются, не подтверждены.
- События (G config/endpoint/event.go): `type` ∈ {`START`, `HEALTHY`, `UNHEALTHY`}, `timestamp`.
- Признак открытого алерта/инцидента в Status и Result: не найден. Есть только `events` (смена здоровья). `Triggered` хранится внутри Gatus и в API не отдаётся (по коду). Метрики `/metrics` на предмет метрики алерта не просматривались: не проверено.
- Одиночный статус: key берётся из пути и декодируется `url.QueryUnescape`, ошибка → 400, не найден → 404.

#### 1.4 concurrency, disable-monitoring-lock

README (https://raw.githubusercontent.com/TwiN/gatus/v5.38.0/README.md, таблица конфигурации): `concurrency` «Maximum number of endpoints/suites to monitor concurrently. Set to `0` for unlimited», по умолчанию `3`. `disable-monitoring-lock`: «**Deprecated**: Use `concurrency: 0` instead.» Раздел Concurrency: «The `disable-monitoring-lock` parameter is deprecated but still supported for backward compatibility.»

#### 1.5 Maintenance

- Глобальный блок `maintenance` и `maintenance-windows` на endpoint и external endpoint (G config/endpoint/endpoint.go: `MaintenanceWindows []*maintenance.Config yaml:"maintenance-windows,omitempty"`; external_endpoint.go то же).
- Формат (README + G config/maintenance/maintenance.go): `start` в формате `hh:mm` (обязательно), `duration` (>0 и ≤ 24h, обязательно), `timezone` (IANA, по умолчанию UTC), `every` (имена дней недели; пусто = каждый день), `enabled` (по умолчанию true).
- Окно через полночь: если текущий час раньше начала, окно считается начатым вчера; день недели для `every` берётся от дня начала окна. Границы строгие (после start и до end).
- Эффект (G watchdog/endpoint.go): проверки не пропускаются, результаты сохраняются, подавляется только алертинг. То же для external endpoints (G api/external_endpoint.go: результат записывается до проверки окна). Следствие: в UI и статусах во время окна будут красные результаты; Orbit должен учитывать это сам.
- Комментарий в коде: «During this maintenance period, no alerts will be sent.»

#### 1.6 External endpoints

- README: «Unlike regular endpoints, external endpoints are not monitored by Gatus, but they are instead pushed programmatically.»
- Конфиг `external-endpoints[]`: `name` (обязательно), `group`, `token` (обязательно, «Bearer token required to push status to.»), `alerts`, `heartbeat.interval` (0 = выключено; минимум 10 с по G config/endpoint/external_endpoint.go), `maintenance-windows`, `enabled`.
- Push: `POST /api/v1/endpoints/{key}/external?success={success}&error={error}&duration={duration}` с заголовком `Authorization: Bearer <token>` (README; G api/external_endpoint.go).
- Ответы: 200 (тело пустое), 400 (нет или неверное `success`, неверный `duration`), 401 (нет заголовка, пустой или неверный токен), 404 (неизвестный key), 500.
- `success` обязателен (`true`/`false`); `duration` формат Go (`150ms`); `error` записывается только при `success=false`.
- Алерты и пороги обрабатываются тем же `watchdog.HandleAlerting`, что у обычных endpoint. То есть пороги failure/success-threshold и send-on-resolved общие. Счётчики подряд идущих отказов и время последнего напоминания переносятся обратно на external endpoint между push.
- Токен у каждого endpoint свой; `ToEndpoint` токен не копирует. Ответ push не содержит состояния алерта.
- Подстановка переменных окружения в конфиге: README говорит «When your configuration parameter contains a `$` symbol, you have to escape `$` with `$$`». Это указывает на подстановку `${VAR}`, но синтаксис явно не прочитан: не подтверждено.

#### 1.7 Перечитывание конфигурации

- G main.go (`listenToConfigurationFileChanges`): опрос раз в 30 с, `cfg.HasLoadedConfigurationBeenModified()`. При изменении: `stop(cfg)`, пауза 1 с, `save()`, `loadConfiguration()`. При ошибке: если `SkipInvalidConfigUpdate`, лог и `cfg.UpdateLastFileModTime()` и `continue`; иначе `panic(err)`.
- G config/config.go: `HasLoadedConfigurationBeenModified`: при ошибке `stat` возвращает false; для каталога обходит `.yml`/`.yaml` и возвращает true, если какой-то из существующих файлов новее `lastFileModTime`. Удалённый файл не замечается. Обнаружения удаления нет, изменение относительно ранее известного: нет (подтверждает П4).
- `UpdateLastFileModTime` ставит `time.Now()`, а не mtime файла.
- Слияние каталога: `deepmerge.YAML` в порядке обхода.
- README: «Gatus automatically reloads the configuration on the fly if the loaded configuration file is updated while Gatus is running.»
- Новое по сравнению с П4 (по пересказу кода, не проверено): на ветке `SkipInvalidConfigUpdate` `stop(cfg)` уже выполнен до `loadConfiguration()`, а повторного `start` нет. Возможно, после невалидной правки проверки остановлены до следующей правки файла. Нужна проверка на стенде.

#### 1.8 UI, web, базовый путь

- `web.address` (по умолчанию `0.0.0.0`), `web.port` (`8080`), `web.tls.certificate-file`, `web.tls.private-key-file` (README, таблица `web`). `ui` (например `ui.default-filter-by`: `none`/`failing`/`unstable`).
- README, FAQ «Exposing Gatus on a custom path»: «it does not support path-based routing, which means you cannot expose it through a URL like `example.org/status/`.» Подтверждено поиском (коммит «docs: Specify that exposing Gatus through a subpath is not supported (#507)», issue #88). Опции базового пути `web.base-path` не найдено.
- Следствие: интерфейс Gatus публикуется только на отдельном (под)домене: `web.address: 127.0.0.1`, nginx проксирует `server_name status.<домен>` на 127.0.0.1:8080.
- `endpoints[].ui`: `hide-conditions`, `hide-hostname`, `hide-port`, `hide-url` («Useful if the URL contains a token»), `hide-errors`, `resolve-successful-conditions` (все по умолчанию false).

#### 1.9 Условия, client

README: `[CONNECTED]` «Resolves into whether a connection could be established»; `[RESPONSE_TIME]` «in ms»; `[BODY]` «Supports JSONPath»; `len()` «If the given path leads to an array, returns its length»; `has()` «Returns `true` or `false` based on whether a given path is valid. Works only with the `[BODY]` placeholder». `client.insecure` по умолчанию false: «Whether to skip verifying the server's certificate chain and host name»; `client.timeout` по умолчанию `10s`. В v5.38.0 исправлены JSONPath-ключи с точками (заметки релиза).

#### 1.10 Зависимости между endpoint

- В struct Endpoint поля `dependencies` нет. В валидации конфигурации нет проверки зависимостей (G config/endpoint/endpoint.go, G config/config.go). README: раздел о зависимостях не найден.
- Ближайшее: suites (G config/suite/suite.go): endpoints выполняются последовательно в общем контексте; после падения шага остальные пропускаются, если у них нет `always-run`. Интервал suite по умолчанию 10 мин. Это не «не проверять, если зависимость упала» для независимых endpoint.
- В G watchdog/endpoint.go есть глобальная проверка связности (`connectivity checker`): при отсутствии связи проверка пропускается целиком. Имя ключа конфигурации не найдено, не проверено.
- Вывод: «не проверять, если зависимость упала» в Gatus нет. Подавление шума (сервер упал, значит все проверки на нём красные) делает Orbit.

### 2. Komodo 2.3.4

#### 2.1 Alerter API

- K client/core/rs/src/entities/alerter.rs. `AlerterConfig`: `enabled` (bool), `endpoint` (`AlerterEndpoint`, по умолчанию Custom `http://localhost:7000`), `alert_types` (`Vec<AlertDataVariant>`, «If empty, will send all alert types.»), `resources` (`Vec<ResourceTarget>`, «If empty, will send alerts for all resources.»), `except_resources` («DON'T send alerts on these resources.»), `maintenance_windows` (`Vec<MaintenanceWindow>`).
- Варианты `AlerterEndpoint`: `Custom`, `Slack`, `Discord`, `Ntfy`, `Pushover` (сериализация с тегами `type` и `params`). Telegram нативно нет.
- `CustomAlerterEndpoint` содержит одно поле `url` (String). Заголовков и метода в структуре нет.
- Отправка (K bin/core/src/alert/mod.rs, `send_custom_alert`): URL проходит `interpolate_string` (переменные и секреты, `[[SECRET]]`), затем `reqwest::Client::new().post(url).json(alert)`. Заголовков не добавляется. Повторов нет. Ошибки логируются; тело ответа при ошибке не очищается от секретов.
- Фильтры (там же): `Test` обходит фильтры; остальные: `alert_types` (если не пусто), `except_resources` (чёрный список), `resources` (белый список). Проверка maintenance идёт до фильтров.
- `AlertDataVariant` (K entities/alert.rs): None, Test, SwarmUnhealthy, ServerUnreachable, ServerCpu, ServerMem, ServerDisk, ServerVersionMismatch, ContainerStateChange, DeploymentImageUpdateAvailable, DeploymentAutoUpdated, StackStateChange, StackImageUpdateAvailable, StackAutoUpdated, AwsBuilderTerminationFailed, ResourceSyncPendingUpdates, BuildFailed, RepoBuildFailed, ProcedureFailed, ActionFailed, ScheduleRun, Custom.
- Write API (K client/core/rs/src/api/write/alerter.rs): `CreateAlerter {name, config?: PartialAlerterConfig}`, `UpdateAlerter {id, config: PartialAlerterConfig}` (обновляются только заданные поля), `DeleteAlerter {id}` (id или имя), `CopyAlerter`, `RenameAlerter`. Поля PartialAlerterConfig в этом файле не определены; предположительно те же, что у AlerterConfig (не подтверждено; сверить на стенде).
- Создание alerter: «Only admins can create alerters. The `user_can_create` function returns `user.admin`» (K bin/core/src/resource/alerter.rs). Права на Update/Delete/TestAlerter: не найдено.

#### 2.2 Окна обслуживания

- K client/core/rs/src/entities/mod.rs, `MaintenanceWindow`: `name` (обязательно), `description`, `schedule_type` (`Daily` по умолчанию, `Weekly`, `OneTime`), `day_of_week` (строка, например `Monday`; для Weekly), `date` (`YYYY-MM-DD`, для OneTime), `hour` (0-23), `minute` (0-59), `duration_minutes` (u32, обязательно), `timezone` («If empty, the Core timezone is used»), `enabled` (по умолчанию true).
- K bin/core/src/helpers/maintenance.rs (по коду): `timezone` парсится как `chrono_tz::Tz` (IANA); при ошибке парсинга окно считается неактивным (warning в логе). Невалидный `date` у OneTime: окно неактивно. Границы включительные. Окно через полночь для Daily работает; для Weekly/OneTime послеполуночная часть проверяется по текущему дню, поэтому окно «понедельник 23:00, 120 мин» не действует во вторник 00:30.
- Действует ли окно на resolved: да. В `send_alert_to_alerter` проверка `is_in_maintenance(&alerter.config.maintenance_windows, komodo_timestamp())` стоит до фильтров и не смотрит на уровень или `resolved`. Подавленное уведомление не копится и не повторяется.
- Окна на ресурсе: у `ServerConfig` есть `maintenance_windows` («Scheduled maintenance windows during which alerts will be suppressed.», K entities/server.rs). По K bin/core/src/monitor/alert/server.rs окно сервера блокирует только открытие `ServerUnreachable`; закрытие и resolved не блокируются. У `StackConfig` поля maintenance не найдено. В коде `alert_stacks` (K bin/core/src/monitor/alert/stack.rs) проверки окна не видно. Окна по ресурсам для остальных типов: не проверено.

#### 2.3 ListAlerts, GetAlert

- K client/core/rs/src/api/read/alert.rs. `ListAlerts {query?: MongoDocument, page: U64 (по умолчанию 0)}`; ответ `ListAlertsResponse {alerts: Vec<Alert>, next_page: Option<I64>}`. Параметра `limit` нет.
- Реализация (K bin/core/src/api/read/alert.rs): `NUM_ALERTS_PER_PAGE = 100`, сортировка по `ts` по убыванию, `next_page` = `page + 1`, если вернулось 100 записей (то есть возможна лишняя пустая страница).
- Фильтр открытых: через `query` как документ Mongo, например `{"resolved": false}`. В doc-комментарии есть пример с открытым CRITICAL на двух серверах. Работа фильтра на стенде не проверена. Поля Alert, по которым есть индексы: `ts`, `resolved`, `level`.
- `GetAlert {id: String}` → `Alert`. Права: админ или `transparent_mode` без проверок; иначе нужен `Read` на цель алерта.
- Структура `Alert` (K entities/alert.rs): `_id`, `ts` (мс), `resolved`, `level` (`OK`/`WARNING`/`CRITICAL`), `target`, `data`, `resolved_ts`. JSON-вид `_id` (строка или `{"$oid": ...}`): не подтверждено.
- Хранение: `keep_alerts_for_days` по умолчанию 14, `0` отключает очистку (K entities/config/core.rs).

#### 2.4 monitoring_interval

K entities/config/core.rs: `monitoring_interval: Timelength`, по умолчанию `15-sec`, env `KOMODO_MONITORING_INTERVAL`, «How often server stats are collected and any alerts are sent». Значения `Timelength` (K entities/mod.rs): `1-sec`, `2-sec`, `3-sec`, `5-sec`, `10-sec`, `15-sec`, `30-sec`, `1-min`, `2-min`, `3-min`, `5-min`, `10-min`, `15-min`, `30-min`, `1-hr`, `2-hr`, `3-hr`, `6-hr`, `8-hr`, `12-hr`, `1-day`, `2-day`, `3-day`, `1-wk`, `2-wk`, `30-day`. Сужается ли набор допустимых для этого поля: не подтверждено (в комментарии у `resource_poll_interval` названы 15-sec ... 1-hr).

#### 2.5 Состояния и StackStateChange

- `StackState` (K entities/stack.rs): `Deploying` («currently re/deploying»), `Running` («All containers are running.»), `Paused`, `Stopped`, `Created`, `Restarting`, `Dead`, `Removing`, `Unhealthy` («The containers are in a mix of states»), `Down` («The stack is not deployed»), `Unknown` («Server not reachable for status»).
- K bin/core/src/monitor/alert/stack.rs (`alert_stacks`):
  - алерт создаётся при любом изменении `curr.state != prev`;
  - пропуск: `prev == None`, любое из состояний `Unknown` (сервер недоступен), стек в процессе действия (deploying), `send_alerts` стека выключен;
  - `level` всегда `SeverityLevel::Warning`;
  - `resolved: true` и `resolved_ts` задаются сразу (одно событие, без жизненного цикла open/resolved);
  - затем `send_alerts` и запись в БД.
- Следствия: `ListAlerts` с `resolved=false` StackStateChange не покажет никогда; восстановление приходит как новый StackStateChange `to: Running`. Состояние «открыт/закрыт» Orbit должен вести сам по значению `to`.
- `ServerUnreachable` имеет жизненный цикл (K monitor/alert/server.rs): открытие Critical, `resolved:false`; закрытие отправляет клон с `resolved=true`, `level=Ok`. Через буфер (`buffer.ready_to_open`); число проверок не прочитано.
- Для контейнеров Deployment есть `ContainerStateChange` с `from`/`to` (`DeploymentState`); значения `DeploymentState` не читались.

#### 2.6 Права

- `ListAlerts`: админ или `transparent_mode` без фильтрации. Иначе фильтр по правам: `Read` на каждый тип (Swarm, Server, Stack, Deployment, Build, Repo, Procedure, Action, Builder, Alerter, ResourceSync) через `user_resource_target_query` (K bin/core/src/permission.rs). Цели `System` не видны. Достаточно: служебный пользователь с `Read` на нужные Server/Stack (или на все ресурсы типа).
- `CreateAlerter`: только администратор (см. 2.1).

### 3. Telegram Bot API

Источник: https://core.telegram.org/bots/api (чтение страницы по частям).

- `sendMessage`: `chat_id` (Integer или String), `message_thread_id` (Integer, тема форума), `text` обязателен, «1-4096 characters after entities parsing», `parse_mode`, `link_preview_options` (тип LinkPreviewOptions; его поля не прочитаны), `disable_notification`. Параметры перечислены по пересказу таблицы; точные значения `parse_mode`, перечень полей LinkPreviewOptions (в боте обычно `is_disabled`) не подтверждены.
- Ответ: «Every response is a JSON object with a Boolean `ok` field»; при `ok: False` в `description` пояснение, также Integer `error_code`; опционально `parameters` типа ResponseParameters. «Its contents may change» про `error_code`: по тексту он нестабилен как контракт, опираться на HTTP-статус.
- ResponseParameters: `migrate_to_chat_id` (группа стала супергруппой), `retry_after` (секунды ожидания при flood control).
- HTML: литералы `<`, `>`, `&` вне тегов нужно экранировать как `&lt;`, `&gt;`, `&amp;`. Именованные сущности: `&lt;`, `&gt;`, `&amp;`, `&quot;` (в блоке «rich messages» ещё `&apos;`); числовые поддерживаются все. Ссылки `<a href>`; теги: bold, italic, underline, strikethrough, spoiler, code, pre, blockquote, `tg-emoji`, `tg-time`.
- `getMe`: без параметров, в этой редакции документа возвращает тип `BotFullInfo` (у предыдущих редакций был User; поля `BotFullInfo` не прочитаны).
- Лимиты (https://core.telegram.org/bots/faq): в один чат не более одного сообщения в секунду («Short bursts may be tolerated, but eventually you'll begin receiving 429 errors»), в группу не более 20 сообщений в минуту, при рассылке около 30 сообщений в секунду. Про `retry_after` FAQ ничего не говорит; он есть в API (ResponseParameters).
- Получение `chat_id` и `message_thread_id`: `getUpdates` («Receives updates via long polling»; `offset` — идентификатор первого обновления, на единицу больше максимального полученного; `getUpdates` не работает, пока настроен webhook). В объекте Message поле `message_thread_id` («the ID of the thread or forum topic the message belongs to») и признак `is_topic_message`. Прочитано по тексту страницы; цепочка «написать в тему, прочитать getUpdates» следует из этих описаний, но целиком на странице не описана. Для общей темы General значение `message_thread_id`: не найдено (в Bot API обычно отсутствует), не подтверждено.
- Приватность бота в группе (privacy mode) и права: не исследовались.

---

## Что это меняет в ТЗ

(формулировки для CR; решение за заказчиком)

1. Закрепить Gatus по digest тега релиза (`v5.38.0`), а не `stable`/`latest`. `stable` = последний релиз и сдвинется при следующем.
2. В ТЗ про custom alerting: JSON-body формируется Orbit без `[RESULT_ERRORS]` и `[ENDPOINT_URL]`; значения `name`, `group`, `description` генерирует Orbit из безопасного алфавита (`a-z0-9-` и пробел, без `"` и `\`). Детали ошибок получает приёмник через `GET /api/v1/endpoints/{key}/statuses`.
3. Статус «открытый инцидент» Gatus не отдаёт: ТЗ не должно обещать чтение алертов Gatus из API. Состояние инцидента ведёт Orbit по входящим событиям и сверке со статусами.
4. Интерфейс Gatus только на отдельном домене (базовый путь не поддерживается). Экран Orbit может давать ссылку или iframe на этот домен; публикация под `/status/` невозможна.
5. Окна обслуживания: у Gatus окно гасит только алерты (проверки идут, красные результаты остаются в истории и UI); у Komodo окно alerter гасит и resolved. Необходимо одно окно в Orbit (источник истины) и решение, куда его проецировать (см. «Выводы для ADR»).
6. Komodo: `CreateAlerter` только админом. Orbit при разворачивании создаёт alerter ключом админа, а чтение `ListAlerts` может идти служебным пользователем с `Read`.
7. Telegram: лимит 20 сообщений в минуту в группу и 4096 символов; Notifier обязан группировать и обрезать.

## Запасной вариант (таблица 21.1)

Таблица 21.1 в этом исследовании не читалась (Grep по ТЗ не выполнялся), поэтому привязка к её строкам не сделана. Запасные варианты из фактов:
- Нет экранирования плейсхолдеров: безопасные значения из Orbit или не включать поля в body; крайний вариант: Gatus не шлёт напрямую, а приёмник Orbit опрашивает `GET /api/v1/endpoints/statuses` и сам вычисляет переходы.
- Нет признака открытого алерта в API: вычислять по `results[].success` с порогами Orbit или вести состояние по приходящим TRIGGERED/RESOLVED.
- Нет базового пути: отдельный поддомен.
- Нет зависимостей между endpoint: подавление в Notifier по правилам Orbit (сервер недоступен → подавить проверки его служб).

---

## Что проверить на стенде

1. `docker buildx imagetools inspect ghcr.io/twin/gatus:stable` и `...:v5.38.0`: совпадают ли digest (`sha256:085ed63d...`).
2. `GET /api/v1/endpoints/statuses` с группой и именем со спецсимволами (`/ _ . , # + & ( )`, верхний регистр, пробелы): фактический `key`, наличие/форма `conditionResults`, отсутствие поля алерта. Пагинация (`page`, `pageSize`).
3. Custom alert с body из `[ENDPOINT_NAME]` с кавычкой и `[RESULT_ERRORS]` с обратным слэшем/переводом строки: подтвердить невалидный JSON.
4. Приёмник отвечает 500 на TRIGGERED, затем 200: повторяется ли отправка при следующем отказе; приёмник отвечает 500 на RESOLVED: повторяется ли (по коду нет).
5. Невалидный конфиг при `skip-invalid-config-update: true`: продолжают ли идти проверки после отказа загрузки (по коду, `stop(cfg)` уже выполнен).
6. External endpoint: push `success=false` трижды → алерт по общему порогу; `heartbeat.interval` без push; `maintenance-windows` на external endpoint.
7. Gatus `maintenance` во время окна: результаты в API красные, алерт не уходит; что происходит с открытым инцидентом на выходе из окна.
8. Komodo: `UpdateAlerter` с `maintenance_windows` и `alert_types`; приходит ли resolved в окне (по коду нет); `ListAlerts` с `query: {"resolved": false}`; JSON-вид `_id`; права служебного пользователя без admin.
9. `StackStateChange`: остановка одного контейнера в стеке из нескольких (какое `to`: Unhealthy или другое), задержка относительно `monitoring_interval`; поведение при недоступном сервере (Unknown пропускается).
10. Telegram: `getMe` на токен; `getUpdates` после сообщения в теме форума, значение `message_thread_id`; ответ 429 (`retry_after`) при нагрузке; сообщение с `<`/`&` в HTML-режиме; обрезка 4096.

## Выводы для ADR

1. Приёмник Gatus-вебхуков и Komodo-вебхуков (общий endpoint Orbit) только принимает и ставит в очередь (одна запись в SQLite), быстро отвечает 2xx: слот concurrency Gatus занят на время ответа, а неудавшийся RESOLVED не повторяется.
2. Только вебхуков недостаточно: потерянный RESOLVED не восстановится в Gatus. Нужна периодическая сверка Orbit с `GET /api/v1/endpoints/statuses` (по ключам, которые Orbit сам знает) и с Komodo `ListAlerts`/состояниями стеков; несовпадение «открыт в Orbit, зелёный в Gatus» закрывает Orbit.
3. Модель инцидента ведёт Orbit. Gatus не отдаёт «открытый алерт», Komodo присылает StackStateChange как одиночное событие с `resolved:true`, `level` всегда Warning. Правило: открыть при `to ≠ Running`, закрыть при `to = Running`. `Unknown`/`Down` обрабатывать отдельно («нет данных»/«не развёрнут»), не как «ок».
4. Идентификаторы в Gatus: имена и группы endpoint генерирует Orbit из безопасного алфавита; `key` Orbit хранит рядом (вычисляется по `sanitize`, но надёжнее читать из `statuses`); в `description` алерта класть внутренний id проверки Orbit (безопасные символы), по нему приёмник сопоставляет событие.
5. Body алерта: только безопасные плейсхолдеры (`[ALERT_TRIGGERED_OR_RESOLVED]`, `[ENDPOINT_GROUP]`, `[ENDPOINT_NAME]`, `[ALERT_DESCRIPTION]`); `[RESULT_ERRORS]` и `[ENDPOINT_URL]` не использовать. Детали ошибки Notifier получает из API Gatus.
6. Единый путь событий: проверки Orbit (C3, health модулей) можно пушить в Gatus через external endpoints с токеном на каждый endpoint; тогда пороги, `send-on-resolved` и напоминания общие. Цена: токены в конфигурации Gatus (секреты вне Git, генерируются Orbit), конфиг external endpoints пересобирается теми же механизмами, что обычные. Альтернатива: Orbit считает пороги сам и шлёт в Notifier, минуя Gatus. Решение за заказчиком.
7. Конфигурация Gatus: каталог `GATUS_CONFIG_PATH`; удаление файла не подхватывается, поэтому вместо удаления файла менять содержимое (пустой список endpoints) и учитывать, что изменение и в mtime, и в содержимом перечитывается раз в 30 с. Применение конфигурации проверять валидацией до записи (невалидный конфиг: panic или остановка проверок, см. стенд п.5), `skip-invalid-config-update` не считать защитой.
8. Окна обслуживания: источник истины в Orbit; Notifier сам гасит уведомления в Orbit (единая семантика для обоих источников). Проецировать окна в Gatus (`maintenance-windows`) и Komodo (`maintenance_windows` на alerter) не обязательно; если проецировать, то помнить, что Komodo гасит и resolved (потеря закрытия), а Gatus оставляет красные результаты. Предпочтительно не проецировать и подавлять в Notifier; тогда resolved внутри окна не теряется.
9. Подавление зависимых: у Gatus зависимостей нет. Правило «сервер недоступен → подавить проверки его служб» реализуется в Notifier (группировка по server). Нужно сопоставление проверка → сервер в хранилище Orbit.
10. Komodo-alerter создаётся админским ключом при установке: один alerter типа Custom, `url` вида `https://<orbit>/hooks/komodo/[[SECRET]]` (секрет в URL, заголовков нет; секрет не должен попадать в логи nginx). Фильтры `alert_types`: StackStateChange, ServerUnreachable, ServerDisk/Cpu/Mem, ContainerStateChange, при необходимости ServerVersionMismatch. Ответ 2xx быстро: повторов у Komodo нет.
11. Чтение Komodo: служебный пользователь Orbit с `Read` на Server/Stack достаточен для `ListAlerts`/`GetAlert`; постранично по 100, без параметра `limit`; хранение 14 дней по умолчанию.
12. Telegram Notifier: очередь с учётом 1 сообщения/с на чат и 20/мин на группу; на 429 ждать `retry_after`; на `migrate_to_chat_id` обновить сохранённый chat_id; текст в HTML с обязательным экранированием `<`, `>`, `&` во всех подставляемых значениях; сообщения длиннее 4096 символов резать или группировать (дайджест при шторме); `getMe` для проверки токена в мастере; chat_id и thread_id получать мастером через `getUpdates` (недоступно, если у бота стоит webhook). Токен не выводить в логи и в ошибки (Gatus v5.38.0 делает то же для своего провайдера Telegram).
13. Telegram у самого Gatus (встроенный провайдер) в этом исследовании не рассматривался: единый Notifier в Orbit предпочтительнее, т.к. Gatus-алерты и Komodo-алерты должны идти одним каналом с дедупликацией и окнами.
14. Интерфейс Gatus: отдельный поддомен, `web.address: 127.0.0.1`, при публикации включить `security` (иначе `statuses` открыт любому, у кого есть доступ к порту), nginx в host-сети (R3).
15. Версии: образ Gatus по digest v5.38.0; обновление проверять по списку релизов.
