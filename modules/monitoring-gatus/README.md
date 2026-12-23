# Модуль monitoring-gatus

Gatus (проверки и оповещения) и проба каскада. Основание: ADR 0006, CR-28 п. 2, 4, 6, 7, 8; проверенные факты стенда: docs/m5/stand-results.md (G1–G5, B2, X1–X3).

## Роли

| Роль | Где | Что ставит |
| --- | --- | --- |
| `monitoring` | точка наблюдения (`monitoring.points`; на контроллере её ставит установщик) | стек `/opt/orbit/gatus` (проект `orbit-gatus`): Gatus (host-сеть, `web.address: 127.0.0.1`, порт `gatus_port`, по умолчанию 8081) и проба в режиме `point` (C2 и сервис IP). Файрвол: порт `ip_port` (8083/tcp) с `from: link-exit` |
| `monitoring-ui` | сервер с `monitoring`, ingress и `domains.monitoring` | ничего не ставит: публикует веб Gatus через ingress (`expose.admin_only`: сайт открыт только адресам администратора и серверов топологии, ТЗ 17). Без этой роли веб Gatus не публикуется. Отдельная роль нужна, потому что `expose` с `domain_key` делает домен обязательным (R6) для каждой точки, а публиковать веб нужно не везде |
| `cascade-probe` | `placement: link-from`: ядро ставит на серверы `links[].from` | стек `/opt/orbit/probe` (проект `orbit-probe`): проба в режиме `entry` (C1). Статус слушает на адресе сервера (`requires_address`); файрвол: `probe_port` (8082/tcp) с `from: role:monitoring` |

Параметры (`config_schema.json`, модуль целиком): `gatus_port` 8081, `probe_port` 8082, `ip_port` 8083, `probe_interval_seconds` 60. R5 проверяет конфликты портов; `gatus_port` занят ролью `monitoring-ui` (expose), а у `monitoring` не объявлен, чтобы R5 не считал двойное занятие.

## Конфигурация Gatus

`config/00-core.yaml` (шаблон модуля): sqlite в томе `/data`, `skip-invalid-config-update: true`, `web`, `alerting.custom` на приёмник `https://<domains.controller>/hooks/gatus/<сервер-точка>/${ORBIT_HOOK_GATUS}` (секрет подставляет Gatus из env, G1) и один endpoint `orbit-core/probe-local` без алертов (Gatus без единого endpoint не стартует; он же показывает, что проба точки жива). Тело алерта: только `[ALERT_TRIGGERED_OR_RESOLVED]`, `[ENDPOINT_GROUP]`, `[ENDPOINT_NAME]`, `[ALERT_DESCRIPTION]` (G2). Остальные файлы каталога `config/` пишет ядро (`server/src/monitoring/gatus.ts`): по файлу `config/<модуль>.yaml` на каждый модуль с полем `checks` у роли (у модуля без проверок `endpoints: []`: удаление файла Gatus не замечает) и `config/outside.yaml` (проверка снаружи). Каждому endpoint ядро добавляет `name` (id проверки), `group` (id модуля), `interval` (`monitoring.interval_seconds`, по умолчанию 60s) и `alerts: [{type: custom, failure-threshold, success-threshold, send-on-resolved: true, description: <id>}]`; пороги из `monitoring.thresholds` (3/2), для проверок связи `links[].thresholds`. Файлы входят в стек точки как `config_files` (`requires: None`, перезапуск не нужен), поэтому план показывает их diff, а применение пишет их тем же `file.write`. Пока по проверке открыт инцидент, порог в файле остаётся прежним (смена порога при открытом алерте теряет RESOLVED), план предупреждает «порог отложен». Конфигурация проверяется до записи (разбор YAML, поля, уникальность ключей `<group>_<name>` с заменой `/ _ . , пробел # + &` на `-`), при ошибке план не строится. Невалидная конфигурация останавливает и проверки, и веб (G5).

Каталог `config/` монтируется целиком (однофайловый bind-mount теряет обновления). При изменении `00-core.yaml` перезапускается только сервис `gatus` (`on_change: restart`).

## Секреты стеков

Объявлены в `stack.secrets` и `stack.core_secrets` (значения записывает ядро Orbit, хука у модуля нет). Variables Komodo:

| Variable | Роль | В env стека | Содержимое |
| --- | --- | --- | --- |
| `MONITORING_GATUS_HOOK_GATUS` | monitoring | `ORBIT_HOOK_GATUS` | секрет приёмника `/hooks/gatus/<точка>/<секрет>` |
| `MONITORING_GATUS_PROBE_TARGETS` | monitoring | `PROBE_TARGETS` | цели C2 (контракт ниже) |
| `MONITORING_GATUS_PROBE_C1_TARGETS` | cascade-probe | `PROBE_TARGETS` | цели C1 |

Значения пишет шаг плана `monitoring.secrets` (значений в плане нет): `HOOK_GATUS` генерируется (32 байта, base64url), если Variable нет; установщик контроллера Variable не создаёт, поэтому первый план генерирует секрет и передеплоивает стеки точек (в том числе Gatus контроллера: контейнер читает env при старте). Если Variable уже есть, а хеша в хранилище нет (например, потеряна БД Orbit), Orbit принимает существующее значение и пишет только хеш, без передеплоя. Смена целей пробы или секрета тоже даёт принудительный деплой затронутых стеков (имена секретов берутся из поля `monitoring` манифеста). Цели пробы (`PROBE_TARGETS`, `PROBE_C1_TARGETS`: base64 от JSON) ядро собирает из топологии и хука `checks` панели; `subscription_url` лежит только в Variable (в плане шаг показывает «цели пробы изменены», без значений). Если панель не ответила, прежние цели сохраняются.

Имя Variable задаёт ядро (`<МОДУЛЬ>_<ИМЯ>`), а не `ORBIT_*`: рендер пропускает `[[...]]` только на секреты своего стека. Компоновка с ТЗ ADR 0006 («`ORBIT_HOOK_GATUS`») сохранена на уровне env внутри контейнера.

## Проба: контракт

Образ: `probe/Dockerfile` (`FROM node:26-slim@digest`, `COPY --from=ghcr.io/xtls/xray-core@digest /usr/local/bin/xray`), скрипты `probe/lib.ts`, `probe/probe.ts` (Node 26 исполняет .ts напрямую, зависимостей нет). Dockerfile использует `COPY --chmod`, поэтому нужен BuildKit (его использует `docker compose build`; на стенде с Komodo 2.3.4 сборка прошла). Стек Komodo: `image: orbit-probe:<первые 12 знаков sha256>`, `pull_policy: build`, `build.context: ./probe`, метка `orbit.probe.sha256` = полный sha256 файлов `probe/Dockerfile`, `probe/lib.ts`, `probe/probe.ts` (helper `file_sha256`: содержимое файлов подряд, после каждого байт 0). Orbit сверяет метку образа на сервере с этим хешем.

**Вход: переменная окружения `PROBE_TARGETS`**: JSON-массив или его base64 (для `.env` безопаснее base64). Пусто: целей нет. Элемент:

```json
{ "link": "n1-n2", "from": "node1", "protocol": "vless", "entry_address": "203.0.113.21",
  "bridge_host": "203.0.113.22", "bridge_port": 10444,
  "subscription_url": "https://sub.example.com/<shortUuid>", "expected_exit_ip": "203.0.113.22" }
```

- `link` (`^[a-z0-9][a-z0-9-]{0,62}$`, id связи), `protocol` (`vless` или `hysteria2`, `links[].outbound`): всегда.
- Режим `entry` (C1) требует `from` (id сервера-входа; проба берёт только цели со своим `PROBE_SERVER`), `bridge_host` (адрес ноды-выхода), `bridge_port`.
- Режим `point` (C2) требует `entry_address` (адрес ноды-входа, как он указан в outbound профиля), `subscription_url` (подписка служебного пользователя; `/json` дописывается, если его нет в пути), `expected_exit_ip`.
- В секрет цели C1 (`..._PROBE_C1_TARGETS`) подписку класть не нужно: у ноды-входа её быть не должно.
- Неверная запись: проба пишет в лог `PROBE_TARGETS[i]: поле X отсутствует или неверно` (без значений) и работает без целей.

Остальные переменные (задаёт шаблон стека): `PROBE_MODE` (`point` или `entry`), `PROBE_SERVER`, `PROBE_INTERVAL_S`, `PROBE_STATUS_HOST`, `PROBE_STATUS_PORT`, `PROBE_IP_HOST` (адрес точки, как его видит нода-выход; из `server.address`), `PROBE_IP_PORT`, `PROBE_XRAY`, `PROBE_C1_TIMEOUT_MS` (3000), `PROBE_C2_TIMEOUT_MS` (15000).

**Выход: `GET /status`**: JSON, ключ по `link`; на ноде-входе в нём только `c1`, на точке только `c2`:

```json
{ "n1-n2": { "c2": { "status": "ok", "message": "vless: выходной IP 203.0.113.22", "latency_ms": 24, "checked_at": "2026-12-16T13:00:00.000Z" } } }
```

`status`: `ok`, `fail`, `skipped`; `latency_ms` бывает `null`. До первого цикла все записи `skipped` с сообщением «ожидание первого цикла». `GET /ip` (только на точке, `0.0.0.0:ip_port`, а если адрес точки IPv6, то `[::]:ip_port`): адрес клиента текстом. Ни URL подписки, ни секреты не попадают в лог и ответ.

**Проверки.**
- C1: TCP до `bridge_host:bridge_port` с ноды-входа; `hysteria2` (UDP) даёт `skipped`.
- C2 (каждый цикл): подписка `/json` (UA `Xray-core`), из массива остаются конфиги, где outbound ведёт на `entry_address` (плоская форма, `vnext`, `servers`), в каждом inbounds заменены одним socks на `127.0.0.1:<свободный порт>`, логи выключены, маршрут только в outbound входа; перед запуском TCP-проверка узла-входа (по UDP её нет): недоступен, значит `skipped`; затем `xray run -c <файл>` (перечитывания конфигурации у Xray нет), запрос к `PROBE_IP_HOST:PROBE_IP_PORT/ip` через socks, сравнение с `expected_exit_ip`, остановка Xray. Тайм-аут 15 с: `fail`; при частном адресе точки сообщение содержит готовое правило `{"action":"allow","network":"tcp","ip":["<адрес>/32"],"port":<ip_port>}` для freedom профиля ноды-выхода (X3). Если у связи несколько подходящих конфигов, итог `fail` при отказе любого, `skipped`, только когда пропущены все. Нет подходящих конфигов или подписка недоступна: `fail`. Нет `PROBE_IP_HOST` (у точки не задан адрес): `skipped`.

## Файл checks роли `monitoring` (`templates/checks.yaml.hbs`)

Шаблон Handlebars. Результат: YAML-список элементов `{id, object, depends, title, endpoint}`; пустой список это `[]`.

- `id`: `[a-z0-9.-]`, `cascade.<link>.c1` и `cascade.<link>.c2`.
- `object`: `link:<link>`; `depends`: `["server:<from>", "server:<to>"]`.
- `title`: человекочитаемое название на русском.
- `endpoint`: объект endpoint Gatus **без** `name`, `group`, `interval`, `alerts` (их добавляет ядро: имя и группу из id, интервал и пороги из топологии). Заполнены `url` и `conditions`: `[STATUS] == 200` и `[BODY].<link>.c1|c2.status == any(ok, skipped)`. Условие позитивное: `skipped` инцидента не открывает, а отсутствующий ключ связи даёт строку с пометкой `(INVALID)` и условие падает (при `!= fail` оно было бы истинным, и связь, которую никто не проверяет, выглядела бы «ок»; по исходникам Gatus v5.38.0, `config/endpoint/placeholder.go` и `condition.go`). Дефис в id связи безопасен: путь JSON `jsonpath.Eval` режется только по точкам и скобкам, id связи точек не содержит.
- C2: `http://127.0.0.1:<probe_port>/status` (проба этой же точки). C1: `http://<адрес сервера from>:<probe_port>/status`; без адреса сервера-входа C1 не создаётся.

Контекст шаблона: контекст рендера роли (`buildContext` для сервера-точки: `links`, `module.config`, ...) плюс **`server_addresses`**: `{<id сервера>: <адрес или null>}` для всех серверов топологии (в контексте рендера адресов других серверов нет; их добавляет ядро при сборке checks).

Проверки связей рендерятся на каждой точке с одинаковым id; в таблице `checks` это одна строка, а колонка `points` хранит точки, где проверка есть (кворум движка считается по ним). C2 идёт с адреса точки (сервис IP), поэтому на точке без адреса она не рендерится: она была бы всегда skipped. Проверки «снаружи» шаблон не содержит: их собирает ядро (раздел ниже).

## Проверка снаружи

Для серверов с `manage` в UFW ядро добавляет в `config/outside.yaml` каждой точки endpoint `outside.<сервер>.<порт>-tcp`: `tcp://<адрес>:<порт>`, `client.timeout: 3s`, условие `[CONNECTED] == false`, без алертов. Список портов тот же, что у `check.sh` firewall-ufw (`expectations`: закрытые для точки TCP-порты, порт, открытый адресу точки, и свой сервер пропускаются). В таблицу `checks` они не попадают: инцидентов не открывают, результат читает экран Файрвол из `statuses`.

## Отклонения от официальных установок (ТЗ 5)

| Отклонение | Причина |
| --- | --- |
| Образы Gatus, Node и Xray по digest | безопасность по умолчанию |
| Gatus в host-сети, `web.address: 127.0.0.1` | R3; проверки идут с адреса сервера, запрос к собственному домену проходит allow-список |
| Образ пробы собирается на сервере (`image` + `pull_policy: build` + `build`) | до публикации образов в реестре (M8); `image` + `build` без `pull_policy: build` падает на `compose pull` (B2) |
| `build.context: ./probe` вместо `.` | в контекст не попадают `.env` и `config/`; на стенде проверен `.`, а `./probe` не проверялся |
| Монтирование bundle `/etc/ssl/certs/ca-certificates.crt` хоста файлом (ro) в Gatus и пробу точки, `NODE_EXTRA_CA_CERTS` у пробы | подписка и приёмник Orbit с сертификатом частного УЦ. Каталог целиком не монтируется: в Ubuntu `.pem` там ссылки в `/usr/share/ca-certificates`, в контейнере они битые. Go читает этот путь первым; на стенде не проверено. Замена файла на хосте видна контейнеру после пересоздания |
| Монтирование того же bundle в Komodo Core | вынужденное отклонение compose Komodo, записано в `installer/README.md` (alerter Komodo, K1) |
| Gatus контроллера ставит установщик по шаблону этого модуля, Orbit берёт его под управление | CR-28 п. 8 |
| `read_only`, `cap_drop: ALL`, `no-new-privileges`, `tmpfs /tmp` у пробы | безопасность по умолчанию; не проверено на стенде |

## Не проверено на стенде

путь sqlite `/data/data.db` в образе Gatus (том `gatus-data`); сертификат частного УЦ для запросов Gatus к приёмнику Orbit.

## Секреты для фоновых проверок

При применении ядро записывает секреты ролей с хуком `checks` в `secrets/roles/<сервер>.<модуль>.<роль>.json` (600) каталога секретов контроллера: служебный пользователь Komodo видит секретные Variables маской. Планировщик читает файл, при его отсутствии Variables. Файл роли, убранной из топологии, удаляется.
