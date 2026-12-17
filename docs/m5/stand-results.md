# M5: журнал стенда

## Подготовка (16.12.2026)

- deb убран из топологии экраном Топология («Убрать сервер», план пуст: ролей у deb не было) и удалён из Komodo экраном Серверы (подтверждение именем). VM deb выключена.
- Снимок `pre-M5` снят со всех шести выключенных VM (конец M4, deb уже удалён из Komodo).
- mon откачена на `lab-base`. На неё установлены лабораторный УЦ и `/etc/hosts` стенда (окружение стенда, как на остальных VM), затем выполнена команда подключения A2 из Console. mon в сети, агент 2.3.4. `get.docker.com` поставил Docker 29.10.2: остальные VM Ubuntu на Docker 28.
- После холодного старта ctl и main зависли в initramfs, помог `controlvm reset`. Время VM выставлено с хоста.
- Каскад node1 → node2 настроен в панели через API администратора панели. Это настройка Remnawave, отступление от A18 как в M2–M3:
  - профиль `orbit-exit`: `SS_EXIT` :1234 и `BRIDGE` VLESS raw без TLS :10444; в freedom `finalRules: [{action: allow, network: tcp, ip: [192.168.56.10/32, 192.168.56.30/32]}]`;
  - сквад `orbit-cascade` с `BRIDGE` и пользователь `cascade` в нём;
  - профиль `orbit-entry`: `SS_ENTRY` :1234 и `VLESS_IN` raw без TLS :8443, outbound `TO_NODE2` (`vnext`, UUID `cascade`), маршрут обоих inbound в `TO_NODE2`;
  - inbound входа добавлены в сквад `orbit-monitor`, хосты `node1`, `node1-vless`, `node2` переведены на новые профили.
- Профили нод выбраны в Console (форма роли node), черновик сохранён, но **план пуст** (дефект D1 ниже). Ноды переключены на профили через API панели, обе `connected`. Следующий план из Console открыл правила новых inbound (node1 +1, node2 +1), повторный план пуст.

## Этап 0

| ID | Итог | Доказательство |
| --- | --- | --- |
| X1 | подтверждено | `ghcr.io/xtls/xray-core:26.11.9` = `sha256:9812e382e229e9ed63fd179bf1a4e3fe244c12ff3ae4fd8128745d79c87575ab` (совпадает с исследованием), linux/amd64, ENTRYPOINT `/usr/local/bin/xray`, CMD `-confdir /usr/local/etc/xray/`, пользователь 65532 |
| X2 (C2) | **подтверждено** | mon: подписка monitor `https://sub.m2.lab.internal/<shortUuid>/json` (UA `Xray-core`) отдаёт 2 конфига с адресом node1 (`shadowsocks`, `vless`). На каждый поднят inbound socks, запрос к сервису IP на mon (`nginx`, `return 200 $remote_addr`) через каскад вернул `192.168.56.22` = `expected_exit_ip` за 17–28 мс |
| X3 | **подтверждено** | ключ `finalRules` в freedom профиля принимает Xray ноды 3.4.6: адрес из правила allow (192.168.56.30) проходит, адрес не из правила (10.10.0.30) блокируется, соединение висит до тайм-аута клиента (15 с) |
| G1 | подтверждено | Gatus `stable@sha256:085ed63d…` (v5.38.0) в host-сети, `GATUS_CONFIG_PATH=/config` каталогом, `web.address 127.0.0.1:8081`, sqlite. `${HOOK_SECRET}` из env подставляется в `alerting.custom.url` |
| G2 | подтверждено | тело с безопасными плейсхолдерами — валидный JSON: `{"state":"TRIGGERED","group":"test","name":"tcp-down","id":"t.tcp-down"}`, `Content-Type: application/json`. RESOLVED отдельным POST через ~5 с после восстановления (порог success 1) |
| G3 | подтверждено | `statuses`: `key` = `<group>_<name>` (`test_closed-port`), `results[]` с `success`, `timestamp`, `duration`, `errors`, `conditionResults[{condition, success}]` |
| G4 | подтверждено | `tcp://<IP>:22` с `[CONNECTED] == false` и `client.timeout: 3s` на порт, закрытый UFW (DROP): успех за 3 с, без алерта |
| G5 | **подтверждено, важно** | после невалидного файла в каталоге (`skip-invalid-config-update: true`) Gatus остановил **и проверки, и веб-сервер** («Server has shut», «Canceling current execution», «Failed to load new configuration»). API не отвечал до следующего валидного изменения (через ~60 с), затем всё восстановилось, открытый алерт загружен из sqlite («Loaded 1 persisted»). Orbit обязан проверять конфигурацию до записи |
| K1 | подтверждено | Core резолвит `orbit.m2.lab.internal` (extra_hosts установщика). **Core не доверяет лабораторному УЦ**: `InvalidCertificate(UnknownIssuer)`. Секрет в тексте ошибки замаскирован (`<ORBIT_HOOK_TEST>`). Core (Debian 13) берёт корни из системного хранилища контейнера: после добавления УЦ в `/etc/ssl/certs/ca-certificates.crt` TLS прошёл (временно, в слое контейнера) |
| K2 | **подтверждено, важно** | Core приходит к ingress контроллера с адреса моста Docker: allow-список сайта Orbit отвечает 403. Путь `/hooks/` должен быть открыт всем (CR-28 п. 9) |
| K3 | подтверждено | тела (приёмник в сети `komodo_default`): `Test` (`resolved:true`, `OK`); `StackStateChange` через 16 с после `docker stop remnanode` на node2 (`WARNING`, `resolved:true`, `data.data: {id, name: node2-node, server_id, server_name: node2, from: running, to: stopped}`, без `_id`), восстановление отдельным событием `from: stopped, to: running`; `ServerUnreachable` mon через 31 с после остановки periphery (`CRITICAL`, `resolved:false`, `_id.$oid`, `data.data.err.error`), закрытие тем же `_id` с `resolved:true`, `OK`, `resolved_ts`. `ContainerStateChange` не приходил |
| K4 | подтверждено | служебный пользователь `orbit-service` (ключ из `secrets/komodo-service.json`) читает `ListAlerts`: `{query: {}, page: 0}` 25 записей, `next_page: null`; `{query: {resolved: false}}` фильтрует |
| B1 | **опровергнуто** для `image:` + `build:` | Komodo DeployStack выполняет `compose pull`, pull падает на образе, который собирается локально («pull access denied»), деплой не идёт |
| B2 | **подтверждено** | работает `image: orbit-probe:<метка> ` + `pull_policy: build` + `build: {context: .}`: pull «Skipped», `compose up` собирает. Смена Dockerfile и тега пересобирает образ и пересоздаёт контейнер. В образе Xray 26.11.9 (`COPY --from=xray@digest`) и метка `orbit.probe.sha256`. Сервис без `image:` тоже работает, но без пересборки при изменениях |
| R1 | подтверждено | `PATCH /api/users` требует `username` (или `uuid`; у пользователя 3.4.11 поле `id` числовое, `uuid` нет). `expireAt` в прошлом: 400 «Expiration date cannot be in the past» |
| R2 | подтверждено | `expireAt` = now+2 мин: статус EXPIRED не позже 15 с после срока. C2 через каскад сразу падает (curl rc=52, 0,2–1 с). Возврат `expireAt` сразу даёт ACTIVE, C2 снова проходит |
| R3 | подтверждено | `by-username` отдаёт `id, shortUuid, username, status, trafficLimitBytes, trafficLimitStrategy, expireAt, …, vlessUuid, ssPassword, trojanPassword, subscriptionUrl, activeInternalSquads, userTraffic{usedTrafficBytes, …}`. Токен Orbit читает пользователей, но не пишет профили (403): профили и сквады пишет только администратор панели |
| T1 | подтверждено | тестовый бот из .env: `getMe` ok; `sendMessage` с `parse_mode: HTML`, экранированными `&lt; &amp; &gt;`, `link_preview_options` ok (message_id 90). Неэкранированный `<` даёт 400 «can't parse entities» |

## Найдено

- **D1 (дефект с M2).** План не замечает изменения параметров роли, которые читает только хук (например, `config_profile` ноды): стек не меняется, и шаг wire не появляется. Смена профиля ноды в Console молча не применяется. Исправление: шаг wire и health при изменении `role_config` или параметров модуля относительно применённой топологии.
- Core доверяет только своему системному хранилищу. Со своим сертификатом от частного УЦ alerter Komodo не доставит события. Нужно доверие к УЦ контроллера в Core (вынужденное отклонение compose Komodo, ADR 0006).

## Подготовка к приёмке (16.12.2026)

| Шаг | Итог |
| --- | --- |
| R4 | подтверждено: `GET /api/users?start=0&size=2` отдаёт `{response: {total, users: [...]}}` (хук options `service_user`). В `by-username` есть `userTraffic.usedTrafficBytes` (лимит трафика C3 проверяется) |
| Образ | `orbit:m5-71f0e36` на ctl; копия `data/` до обновления в `/opt/orbit/orbit-data-pre-m5-202612161653`. Миграции 0005 и 0006 прошли при старте |
| Миграция стенда | ingress ctl на Caddy (`orbit-caddy`). Старый контейнер `orbit-gatus-1` убран (`docker compose rm -sf gatus`, блок удалён из `/opt/orbit/orbit/compose.yaml`, копия `compose.yaml.pre-m5`). В Core добавлен `/etc/ssl/certs/ca-certificates.crt:ro` (ferretdb.compose.yaml, копия `.pre-m5`), Core пересоздан: лабораторный УЦ в bundle хоста есть, все 5 агентов `Ok`. Это шаги обновления стенда, не A18 (ADR 0006) |

## Применение мониторинга (16.12.2026)

Снимок `pre-A7` снят с выключенных ctl, main, node1, node2, mon. После холодного старта ctl, node1 и node2 зависли в initramfs, помог `reset`. Часы выставлены с хоста. План собран и применён из Console (образ `orbit:m5-e97414e`): секреты приёмников и целей пробы, файлы ролей (4), Custom alerter `orbit`, Caddyfile ctl (allow-список с адресами серверов, `/hooks/` открыт и маскируется в логе), стеки ctl-monitoring, mon-monitoring, node1-cascade-probe, UFW ctl +1 (8083 от node2), node1 +2 (8082 от ctl и mon).

| № | Наблюдение | Решение |
|---|---|---|
| S1 | Проба падала в цикле с `EACCES /app/probe.ts`: Komodo пишет файлы стека с правами 600 от root, `COPY` сохраняет права, проба работает от `node` | `COPY --chmod=0444` в Dockerfile пробы (Docker 29, BuildKit). Хеш файлов пробы включает Dockerfile, новый тег образа пересобрал пробы планом. Пока проба падала, открылись и закрылись инциденты стеков ctl-monitoring и mon-monitoring (честно) |
| S2 | subscription-page 8.0.1 рвёт соединение (пустой ответ, Caddy пишет EOF и отдаёт 502) на любом пути без действующего shortUuid, включая `/`; `/internal/health` отвечает 200 только изнутри контейнера | Проверка подписки снаружи через `tls://<домен>:443` с `[CONNECTED]` и `[CERTIFICATE_EXPIRATION]` (README Gatus: `[STATUS]` для TLS не поддерживается). Работу приложения проверяют C2 и healthcheck контейнера в Komodo |
| S3 | Корень панели через ingress проходит `[STATUS] < 500` | Допуск шаблона подтверждён |
| S4 | HTTPS-проверки Gatus к сайтам с сертификатом частного УЦ проходят с примонтированным bundle хоста, ошибок x509 нет | Монтирование bundle подтверждено |
| S5 | Gatus перечитал изменённый файл каталога без перезапуска (`Configuration file has been modified`); план изменил только файлы, стек не перезапускался | Подтверждено |
| S6 | В журнале Gatus нет секрета приёмника; TRIGGERED и RESOLVED доставлены в Orbit | Подтверждено |
| S7 | Повторный план сразу после применения (через ~5 с) показывает «Применить изменения стека», через минуту план пуст: Komodo пересобирает стек асинхронно | Не дефект плана; при приёмке повторный план читается после завершения деплоя |
| S8 | Ложный инцидент «API панели Remnawave» (до исправления) пришёл в Telegram, после применения закрылся (файлы ролей записаны); тестовые сообщения из Настроек дошли (подтвердил заказчик) | — |

## A7 (16–17.12.2026)

Две точки наблюдения (ctl, mon), интервал 60 с, пороги Gatus 3/2. Время отказа и устранения ставилось на хосте, время открытия и закрытия взято из Orbit (`/api/incidents`, наблюдатель раз в 15 с). Ночью хост выключался, все VM перезапущены 17.12 (ctl, node1, node2, main зависали в initramfs, помог `reset`); инциденты старта #8–#13 честные, службы поглощены инцидентами своих серверов.

| Шаг | Отказ | Инцидент | Открыт через | Устранение | Закрыт через | Прочих инцидентов |
|---|---|---|---|---|---|---|
| 1 | `poweroff` VM node2, 17:56:50 | #6 `server:node2` «Сервер недоступен (Komodo)» | 28 с | VM поднята (после `reset`), Komodo видит сервер 18:07:31 | 0 с | нет |
| 2 | `expireAt` пользователя cascade now+2 мин, EXPIRED 18:11:14 | #7 `link:link-1` «C3 … служебный пользователь cascade» | 1 мин 38 с | `expireAt` 2999, ACTIVE 18:14:18 | 1 мин 34 с | нет |
| 3 | UFW deny 10444/tcp от node1 на node2, 05:39:12 (повтор на исправленном образе) | #14 `link:link-1` «C1: TCP до bridge-порта каскада link-1» | 2 мин 56 с | deny удалён 05:43:19 | 1 мин 49 с | нет |
| 4 | `docker stop orbit-probe` на node1, 05:45:25 | #15 `service:node1:monitoring-gatus.cascade-probe` «Стек node1-cascade-probe» | 6 с | `docker start` 05:50:19 | 12 с | нет: C1 обеих точек прикреплён как «пропущено» |
| 5 | `poweroff` VM main, 06:10:46 (повтор на исправленном образе) | #16 `server:main` (переоткрыт по дребезгу: закрыт 06:03:33, та же причина) | ≤ 23 с | VM включена 06:15:52 | 59 с | нет за 7 мин после закрытия; все проверки обеих точек зелёные |

Найдено и исправлено по ходу:

| № | Наблюдение | Исправление |
|---|---|---|
| A7-1 | Шаг 3 в первый раз (16.12, 18:16): через 3 мин после закрытия #7 (C3) закрытие bridge-порта переоткрыло #7 с прежним заголовком «служебный пользователь cascade». ТЗ 12.2: объединяется повторное открытие «того же инцидента» | b4e12ef: дребезг объединяет только при той же причине (`cause_check`). Повтор шага 3 через 1 мин после закрытия #7 открыл новый #14 с причиной C1 |
| A7-2 | Шаг 5 в первый раз (17.12): main после `poweroff` завис в initramfs, Komodo кратко видел его до `reset` (#16 закрыт 06:00:36, переоткрыт 06:01:13). Когда #16 закрылся (06:03:33), через 1 с открылись #18 панель, #19 кабинет, #20 подписка, #17 C2 (поглощён #18): сверка засчитала неудачи, накопленные при лежащем сервере, у сигналов, сброшенных при первом закрытии или ещё не дошедших до порога | 0617079: в сверке Gatus и для TRIGGERED учитываются только результаты позже последнего закрытия инцидента на объекте-предке. Повтор шага 5: зависимых инцидентов нет |
| A7-3 | Bridge-порт 10444/tcp на node2 был открыт всем (`Anywhere`) вместе с правилом для node1: bridge-inbound входит в активные inbound профиля выхода, хук `firewall` открывал его как клиентский. ТЗ 11, 8.5: только IP ноды-входа | 5c52cbb: для порта bridge входящего каскада правило «всем» не строится. На стенде не применено (изменение UFW node2 ждёт подтверждения) |
| A7-4 | UFW `insert` с тем же набором полей, что у правила allow, пропускается («Skipping inserting existing rule») | Для теста deny ставился с адресом назначения |

### A7: Hysteria 2 (17.12.2026)

В панели (настройка Remnawave, отступление как в M2–M3; скрипты сессии `hy-*.mjs`) в профиль `orbit-exit` добавлен inbound `BRIDGE_HY` (`protocol: hysteria`, `settings.version: 2`, UDP 10444, `streamSettings.network: hysteria`, TLS с самоподписанным сертификатом в `tlsSettings.certificates`), он включён в сквад `orbit-cascade`. Outbound `TO_NODE2` входа переведён на `protocol: hysteria` (`settings {version: 2, address, port}`, `hysteriaSettings.auth`, `tlsSettings.pinnedPeerCertSha256`). Формы сверены с документацией Xray (inbounds/hysteria, transports/hysteria, transports/tls). В Console протокол связи link-1 сменён на hysteria2, план применён: UFW node2 10444/udp от node1 вместо tcp, цели пробы обновлены.

| № | Наблюдение | Итог |
|---|---|---|
| H1 | Remnawave 3.4.11 кладёт в `auth` hysteria inbound `vlessUuid` пользователя: `auth` в подписке `/json` служебного пользователя cascade (временный хост на `BRIDGE_HY`) равен его `vlessUuid`, не `ssPassword` и не `trojanPassword` | Подтверждено (в исследовании было «не найдено»). e3ca766: сверка C3 учётных данных и для hysteria2 |
| H2 | Новый inbound профиля не активен на ноде, пока его нет в `configProfile.activeInbounds` ноды (`PATCH /api/nodes`); до этого Xray node2 не слушал UDP 10444, C2 падал | Настройка панели; Orbit строит правила файрвола тоже только по активным inbound |
| H3 | C1 «пропущено» на обеих точках (`[BODY].link-1.c1.status (skipped) == any(ok, skipped)`, успех), C2 ок через Hysteria 2, C3 ок. Инцидентов нет | **A7 для Hysteria 2 пройден** |
| H4 | После смены протокола экран Каскады показывал прежнее «ок» сверки, которую хук для hysteria2 тогда не отдавал | b5f50cb: проверки хуков, о которых полный успешный цикл не сообщил, удаляются |

Затем всё возвращено: протокол vless в Console (план применён), outbound входа VLESS, `BRIDGE_HY` убран из профиля, сквада и активных inbound, временный хост удалён. C1 и C2 ок, повторный план пуст.

## A8 (17.12.2026)

| Шаг | Что сделано | Итог |
|---|---|---|
| 1 | Экран Инциденты: окно «A8» на 15 мин, объекты «всё» (06:52–07:07 UTC) | Окно действует сразу; ревизия «Окно обслуживания #1 добавлено» |
| 2 | В окне `docker stop orbit-probe` на node1 (06:53:07), 5 мин наблюдения | StackStateChange от Komodo получен (06:53:17, таблица `events`), инцидента нет, в очереди уведомлений ничего |
| 3 | Проба запущена (06:58:32), окно удалено кнопкой «Удалить» на экране Инциденты | «Окон нет», `GET /api/maintenance/windows` = `[]`, ревизия «Окно обслуживания #1 удалено»; инцидентов нет |
| 4 | Вне окна `docker stop orbit-probe` (07:04:11) | #21 «Стек node1-cascade-probe» открыт через 5 с, одно сообщение `incident.open` в тот же чат, отправлено через 1 с |
| 5 | Последнее событие Komodo из `events` дважды отправлено в `/hooks/komodo/<секрет>` | Оба ответа 200 `{"ok":true}`; инцидентов и сообщений не прибавилось (дедупликация по ключу события) |
| 6 | Проба запущена (07:05:19) | #21 закрыт, одно сообщение `incident.close` |

**A8 пройден.** Сообщения в чате (открытие, закрытие с длительностью, без дублей) подтвердил заказчик по A7; по A8 очередь Notifier показывает по одному сообщению на открытие и закрытие.
