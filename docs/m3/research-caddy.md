# Исследование: модуль ingress-caddy (Caddy как альтернатива ingress-nginx)

Дата: 14.12.2026. Статус: исследование по документации, на стенде ничего не запускалось. Ссылки на caddyserver.com без версии ведут на актуальную документацию (на дату проверки Caddy 2.11.x). Цитаты в оригинале; часть страниц получена через пересказ инструмента чтения, такие цитаты короткие и дословные, остальное помечено «пересказ».

Образец, который надо повторить: `modules/ingress-nginx` (module.yaml, compose.yaml.hbs, nginx.conf.hbs, sites.conf.hbs, certs.sh.hbs, README.md). Что делает nginx-модуль: host-сеть; 80 только ACME-webroot, остальное `return 444`; default_server на 443 с `ssl_reject_handshake on`; `allow/deny` на сайт; Komodo `/ws/periphery` в обход allow; `X-Forwarded-*`; `extra_config` на домен; `worker_shutdown_timeout 60s`; сертификаты acme.sh в `certs/<домен>/{fullchain,privkey}.pem`; перезагрузка скриптом `certs.sh`.

## 1. Версия, образ, запуск в Docker

Подтверждено.

- Последний релиз: v2.11.9, 05 Nov (год на странице релиза не показан). Источник: https://github.com/caddyserver/caddy/releases/latest . Docker Hub: «The latest version is 2.11.9. Shared tags include 2.11.9, 2.11, 2, and latest»; есть варианты alpine, builder, windows. https://hub.docker.com/_/caddy
- Официальный образ `caddy` (Docker Hub `_/caddy`). Тег для Orbit: `caddy:2.11.9` (+ digest при установке, по принципу ТЗ 5). Docs.rw в примерах использует `caddy:2.9` (устарел, см. п. 5).
- Тома: «This image provides for two mount-points for volumes: /data and /config». `/data` содержит сертификаты и ключи TLS и его нужно сохранять («very important to persist»); `/config` (автосохранение последней конфигурации) сохранять необязательно. https://hub.docker.com/_/caddy
- Caddyfile: каталог `/etc/caddy`, файл `/etc/caddy/Caddyfile`. Hub предупреждает: монтировать надо каталог, а не файл, иначе замена inode ломает изменения и graceful reload (та же причина, что в README ingress-nginx про каталог `conf`). https://hub.docker.com/_/caddy
- Dockerfile образа (2.11/alpine): `ENV XDG_CONFIG_HOME=/config`, `ENV XDG_DATA_HOME=/data`, `EXPOSE 80`, `443`, `443/udp`, `2019`, `WORKDIR /srv`, `CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]`; `VOLUME` и `USER` не заданы (контейнер работает от root). https://raw.githubusercontent.com/caddyserver/caddy-docker/master/2.11/alpine/Dockerfile
- Хранилище сертификатов: каталог данных = `$XDG_DATA_HOME/caddy`, значит в контейнере `/data/caddy` (в нём `certificates/`, `acme/`, `pki/`). Правило каталога данных: https://caddyserver.com/docs/conventions («If the XDG_DATA_HOME environment variable is set, it is $XDG_DATA_HOME/caddy»). Именно подкаталоги `/data/caddy/certificates/...` в доках поимённо не проверялись: не подтверждено.
- `network_mode: host`: на Docker Hub не упомянут («The page does not mention network_mode», пересказ). Официально показаны `-p 80:80 -p 443:443 -p 443:443/udp`. Host-сеть Caddy не запрещает, но это отклонение от официального примера, записать. Не подтверждено документацией Caddy; проверить на стенде.
- Пример compose с hub: монтирует `$PWD/conf` в `/etc/caddy`, тома `caddy_data` и `caddy_config`, добавляет `cap_add: NET_ADMIN` для настройки буфера UDP HTTP/3; перезагрузка: `docker compose exec -w /etc/caddy caddy caddy reload`. https://hub.docker.com/_/caddy
- HTTP/3 (UDP 443): по умолчанию включён (`servers { protocols }` по умолчанию `h1 h2 h3`). Для паритета с nginx-модулем (QUIC нет) можно отключить: `servers { protocols h1 h2 }`. https://caddyserver.com/docs/caddyfile/options («Default is h1 h2 h3»).

## 2. Сертификаты

### 2.1 Автоматический ACME

Подтверждено.

- Нужны оба порта: HTTP-челлендж «requires port 80 to be externally accessible», TLS-ALPN «requires port 443 to be externally accessible»; оба включены по умолчанию, DNS-челлендж портов не требует, но нужен провайдер. Для публичных доменов также нужны открытые 80 и 443 и DNS-записи на сервер до запуска. https://caddyserver.com/docs/automatic-https
- Достаточно одного из двух (Caddy пробует по очереди). Отключить: в `tls { issuer acme { disable_http_challenge / disable_tlsalpn_challenge } }` (подопции перечислены на https://caddyserver.com/docs/caddyfile/directives/tls ). Для Orbit: порт 80 по ТЗ 11 открыт только под ACME; значит оставить оба, либо только TLS-ALPN, если 80 закрыт (тогда редирект HTTP→HTTPS не нужен).
- HTTP-01 обрабатывается до пользовательских маршрутов. Исходник v2.11.9, `modules/caddyhttp/server.go`: «guarantee ACME HTTP challenges; handle them separately from any user-defined handlers: if s.tlsApp.HandleHTTPChallenge(w, r) { return }». Следствие: любой catch-all на :80 (в т. ч. `abort`) не ломает выпуск. https://raw.githubusercontent.com/caddyserver/caddy/v2.11.9/modules/caddyhttp/server.go
- Staging: глобальная опция `acme_ca <url>` («The docs recommend Let's Encrypt's staging endpoint for testing»). https://caddyserver.com/docs/caddyfile/options . URL staging Let's Encrypt (`https://acme-staging-v02.api.letsencrypt.org/directory`) в этих страницах дословно не проверялся, взят из общеизвестного; сверить на стенде. Страница automatic-https: «Let's Encrypt has a staging endpoint, and Caddy switches to it during retries» (пересказ; `test_dir` у issuer по умолчанию Let's Encrypt staging).
- Email: глобальная опция `email` («Your contact address, used when creating the ACME account with the CA») или `tls <email>` на сайте. По умолчанию CA: ZeroSSL и Let's Encrypt production (оба; ZeroSSL первым по умолчанию — детали порядка не проверены). Чтобы повторить поведение «только Let's Encrypt» нужно задать `acme_ca https://acme-v02.api.letsencrypt.org/directory` (URL production — общеизвестный, не сверен по доке на этом прогоне).
- Повторы при ошибке: «Caddy retries once after a brief pause just in case it was a fluke», дальше «it backs off exponentially», «Maximum of 1 day between attempts», «For up to 30 days». https://caddyserver.com/docs/automatic-https
- Домен не резолвится на сервер / нет публичного адреса: документация явно не описывает («does not say explicitly», пересказ). Выпуск идёт по описанным повторам. Блокирует ли это запуск остальных сайтов: по исходнику `modules/caddytls/tls.go` v2.11.9 управляемые сертификаты берутся через `Manage` → `ManageAsync` («call ManageAsync just once for the whole batch»), `ManageSync` не вызывается, то есть запуск не ждёт выпуска (вывод по коду, прямой фразы «не блокирует» нет). До выпуска рукопожатие для этого домена завершается ошибкой TLS (нет сертификата, п. 4.1), заглушки на 1 день, как у nginx-модуля (`prepare`), у Caddy не нужно. https://raw.githubusercontent.com/caddyserver/caddy/v2.11.9/modules/caddytls/tls.go
- Продление: «Caddy keeps all managed certificates renewed»; `renew_interval` по умолчанию 10m (проверка всех управляемых сертификатов). Перезагрузка не нужна, Caddy подхватывает сам. https://caddyserver.com/docs/automatic-https , https://caddyserver.com/docs/caddyfile/options . Это убирает суточный `reload-if-renewed` и контейнер acme.sh из модуля при режиме `acme`.
- Локальные/внутренние имена и IP: Caddy выпускает самоподписанные из своего CA (`tls internal`), без ACME. Для публичных доменов Orbit не нужно.

### 2.2 Свой сертификат

Подтверждено.

- Синтаксис: `tls <cert_file> <key_file>` (PEM; «Giving only one file is invalid»). https://caddyserver.com/docs/caddyfile/directives/tls
- Загруженные вручную сертификаты попадают в общий кэш всех сайтов; Caddy не управляет автоматически именами, которые они покрывают, если не задано `auto_https ignore_loaded_certs`; `force_automate` у сайта включает автоматизацию, даже если есть загруженные. Там же. Значит, в одном Caddyfile можно смешивать: одни сайты без `tls` (ACME), другие с `tls cert key`. «Automatic HTTPS never overrides explicit configuration, it only augments it.» https://caddyserver.com/docs/automatic-https
- Есть `load <paths...>` (каталоги с PEM-парами). Опции `load_files` в Caddyfile нет (в доках такого названия не найдено; в JSON-конфиге есть `load_files`, не проверялось).
- Отсутствующий файл сертификата: ошибка при загрузке конфига (в доках явно не описано; вывод из того, что `caddy validate` «loads and provisions all of its modules»). Проверить на стенде: при `custom` ждём файлы до перезагрузки, иначе `caddy reload` вернёт ошибку и прежняя конфигурация останется.
- Обновление файла на диске: «The page doesn't say whether Caddy watches certificate files», не подтверждено. Форум: Matt Holt (автор) пишет про обход `tls` на файлы и «you'll need to reload your config once every 90 days» https://caddy.community/t/default-certificate-when-no-matching-sni/19861 . Значит для своих сертификатов (и для acme.sh, см. п. 6) после смены файла нужен `caddy reload --force` (одинаковая конфигурация иначе пропускается, см. п. 3).

### 2.3 Варианты `auto_https` (глобальная опция)

Подтверждено, дословно с https://caddyserver.com/docs/caddyfile/options :

- `off`: «Disables both certificate automation and HTTP-to-HTTPS redirects.»
- `disable_redirects`: «Disable only HTTP-to-HTTPS redirects.»
- `disable_certs`: «Disable only certificate automation.»
- `ignore_loaded_certs`: «Automate certificates even for names which appear on manually-loaded certificates.»

Для режима `custom` (все сертификаты свои): достаточно `tls cert key` на каждом сайте; `auto_https disable_certs` страхует от попытки выпуска для имён без файла.

## 3. Перезагрузка

- `caddy reload`: «has the same effect as POSTing a document to the /load endpoint»; флаги `--config`, `--adapter`, `--address`, `--force`; «Because this command uses the API, the admin endpoint must not be disabled.» `--force`: «will cause a reload to happen even if the specified config is the same as what Caddy is already running». https://caddyserver.com/docs/command-line#caddy-reload
- Ошибка нового конфига: `POST /load` «blocks until the reload succeeds or fails»; «If the new config fails, the old one is restored» (пересказ); config changes «lightweight, efficient, and incur zero downtime» (пересказ). https://caddyserver.com/docs/api . Идентичный конфиг пропускается без `Cache-Control: must-revalidate` (то же в `--force`). Прямого слова «graceful» для reload в доке нет, поведение вытекает из этих формулировок.
- `caddy validate --config <f> --adapter caddyfile`: «loads and provisions all of its modules as if to start the config, but the config is not actually started»; «a stronger error check than merely serializing a config as JSON». Флаги `--config`, `--adapter`, `--envfile`. https://caddyserver.com/docs/command-line . Для Orbit: `caddy validate` аналог `nginx -t`. Но сам `caddy reload` тоже атомарен (старый конфиг остаётся), поэтому `validate` перед ним нужен для понятного кода выхода и текста ошибки до смены состояния.
- `caddy fmt`: `--overwrite` пишет в файл, `--diff` сравнивает; «will exit with code 1 if there are any differences». Нужен ли Orbit формат: не нужен, шаблон рендерится как надо; `fmt --diff` можно использовать как тест golden-файлов (необязательно). https://caddyserver.com/docs/command-line
- Admin endpoint: по умолчанию `localhost:2019` (переменная `CADDY_ADMIN` или опция конфига `admin` переопределяют). В host-сети контейнера это 127.0.0.1:2019 (и ::1) самого хоста: доступно любому локальному процессу и любому контейнеру в host-сети. Закрыть нельзя (`admin off` ломает reload). Варианты: `admin unix//run/caddy-admin.sock` («allowing access control via file permissions», процесс должен уметь создать сокет), тогда `caddy reload --address unix//run/caddy-admin.sock ...`; синтаксис `--address` для unix-сокета в доке команд не показан (там «needs to be used if the admin endpoint is not listening on the default address»): проверить на стенде. Либо сменить порт `admin 127.0.0.1:2019` (по умолчанию то же). https://caddyserver.com/docs/caddyfile/options , https://caddyserver.com/docs/api («bind the endpoint to a permissioned Unix socket»). Безопасный компромисс по принципу R3: сокет в томе внутри каталога стека (`/opt/orbit/ingress/run`), `0700`.
- Из `docker compose exec`: пример hub: `docker compose exec -w /etc/caddy caddy caddy reload`. Для Orbit по образцу `certs.sh`: `docker compose -p orbit-ingress exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` затем `... caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile --force`. Флаг `--force` нужен после смены только файлов сертификатов (Caddyfile не изменился).
- WebSocket при перезагрузке: «By default, WebSocket connections are forcibly closed when the config reloads, which stream_timeout and stream_close_delay can adjust.» `stream_close_delay <duration>`: «delays streaming requests such as WebSockets from being forcibly closed when the config is unloaded» (по умолчанию без задержки); пример значения в доке `5m`. `stream_timeout <duration>`: «after which streaming requests such as WebSockets will be forcibly closed at the end of the timeout» (по умолчанию без таймаута; не задавать, оборвёт долгие агенты). https://caddyserver.com/docs/caddyfile/directives/reverse_proxy . Это аналог `worker_shutdown_timeout 60s`. Старый конфиг (со старыми соединениями) живёт на время задержки. `grace_period` (глобальная опция) «Defines the grace period for shutting down HTTP servers (i.e. during config changes or when Caddy is stopping)», по умолчанию не ограничен. https://caddyserver.com/docs/caddyfile/options . Не подтверждено: как именно `grace_period` и `stream_close_delay` взаимодействуют на reload; проверить на стенде вместе с М0 С-П11 (разрыв и переподключение Periphery).

## 4. Эквиваленты nginx-шаблона Orbit

### 4.1 Заглушка для неизвестных доменов на 443

Частично (поведение по умолчанию подтверждено форумом, не официальной докой).

- Если для SNI нет сертификата, Caddy логирует «no certificate available for '<name>'», клиент видит «tlsv1 alert internal error». https://github.com/mholt/caddy-l4/issues/240 , https://caddy.community/t/ssl-error-internal-error-alert/16899 . Это эквивалент `ssl_reject_handshake on` по смыслу (рукопожатие не завершается, сервисы не раскрываются), но без «unrecognized_name».
- `default_sni`: «Sets a default TLS ServerName for when clients do not use SNI in their ClientHello.» Только для клиентов без SNI. Фолбэка на дефолтный сертификат для SNI с неизвестным именем нет: «there's currently nothing to fallback/retry to the default if no cert is found» (francislavoie). https://caddy.community/t/default-certificate-when-no-matching-sni/19861 . Не задавать `default_sni`, `fallback_sni` («experimental», options).
- Оговорка (в той же теме): «a statically configured cert is served regardless of SNI, but auto HTTPS certs are not» (пересказ). В режиме `custom` (все сайты с `tls cert key`) неизвестный SNI, возможно, получит один из загруженных сертификатов, а не отказ. Проверить на стенде (`openssl s_client -connect IP:443 -servername unknown.example`); при нужде страховка `servers { strict_sni_host }` («requires that a request's Host header matches the value of the ServerName», иначе 421).
- Официальный пример docs.rw другой: `:443 { tls internal; respond 204 }` (самоподписанный сертификат и пустой 204). Это ответ, а не отказ, и раскрывает наличие сервера. Для Orbit лучше отсутствие catch-all сайта.
- Если нужен именно закрытый коннект после рукопожатия: `:443 { tls internal; abort }` (`abort`: «Prevents any response to the client by immediately aborting the HTTP handler chain and closing the connection», https://caddyserver.com/docs/caddyfile/directives/abort ). Хуже: сертификат-заглушка.

### 4.2 Порт 80

Частично.

- ACME-челлендж Caddy обрабатывает сам до маршрутов (п. 2.1). Редирект HTTP→HTTPS для доменов сайтов Caddy добавляет автоматически; отключается `auto_https disable_redirects`. https://caddyserver.com/docs/automatic-https («redirects HTTP (default port 80) to HTTPS (default port 443) automatically»).
- Без явного маршрута запросы получают пустой 200: «By default, all unrouted requests receive a 200 OK response» (комментарий к полю `Routes` в server.go v2.11.9). Чтобы повторить `return 444`: сайт `http:// { abort }` (адрес с `http://` без хоста = catch-all по HTTP; «Auto-HTTPS does not activate when the scheme is explicitly http://», https://caddyserver.com/docs/caddyfile/concepts ) в паре с `auto_https disable_redirects`. Дословной проверки сочетания (catch-all `http://` + автоматический редирект остальных) нет: не подтверждено, проверить на стенде.
- Нужно ли оставлять редирект на 80: в nginx-модуле 80 закрыт (444) для всего, кроме ACME, поэтому для паритета `disable_redirects` + `http:// { abort }`.
- Если 80 закрыт совсем (UFW), HTTP-01 не пройдёт, но TLS-ALPN-01 пройдёт по 443; Caddy выберет сам (п. 2.1).

### 4.3 allow/deny по адресам для сайта

Подтверждено.

- `remote_ip <ranges...>`: «the IP address of the immediate peer or the address set via PROXY protocol»; точные IP или CIDR, IPv6 с зонами; `private_ranges` как сокращение. `client_ip <ranges...>`: «best used when the trusted_proxies global option is configured, otherwise it acts identically to the remote_ip matcher». https://caddyserver.com/docs/caddyfile/matchers . Так как Caddy смотрит в интернет напрямую (как nginx в модуле), использовать `remote_ip`; `trusted_proxies` не задавать («By default, no proxies are trusted», options).
- Шаблон для сайта контроллера (эквивалент `allow ...; deny all;`):
  ```
  @denied not remote_ip 203.0.113.0/24 2001:db8::/32
  respond @denied 403
  ```
  Пустой `allow` при restricted: `respond 403` без матчера. `not <matcher>` описан там же. `respond [<matcher>] <status>`; `close` закрывает соединение после ответа. https://caddyserver.com/docs/caddyfile/directives/respond . Вместо 403 можно `abort @denied` (аналог 444).
- Komodo `/ws/periphery` в обход ограничения (как `location /ws/periphery { allow all }`): `handle /ws/periphery* { reverse_proxy ... }` до общего `handle` с проверкой; только первый подходящий `handle` исполняется («only the first matching handle block will be evaluated»). https://caddyserver.com/docs/caddyfile/directives/handle . Порядок `respond`/`abort` относительно `handle` по умолчанию определяется порядком директив Caddy, поэтому проверку внутри каждого `handle` писать явно, либо всё внутри `route`. Проверить на стенде.
- Loopback для Orbit (`allow 127.0.0.1; ::1`): добавить `127.0.0.1 ::1` в список `remote_ip`.

### 4.4 Заголовки

Подтверждено (частично).

- Caddy по умолчанию: «passes incoming headers, including Host, to the backend unchanged, with three exceptions» (сам ставит или дополняет `X-Forwarded-For`, ставит `X-Forwarded-Proto` и `X-Forwarded-Host`) (пересказ). Без `trusted_proxies` «the proxy will ignore their values from incoming requests, to prevent spoofing» (клиентские значения отбрасываются) → эквивалент решения Orbit «`X-Forwarded-For $remote_addr`». https://caddyserver.com/docs/caddyfile/directives/reverse_proxy
- Не ставятся автоматически (в доке reverse_proxy не упомянуты): `X-Real-IP`, `X-Forwarded-Port`. Их нужно добавить `header_up`: `header_up X-Real-IP {remote_host}` и `header_up X-Forwarded-Port {server_port}`. Сокращения `{host}`, `{port}`, `{hostport}`, `{remote_host}`, `{client_ip}`, `{scheme}` подтверждены (https://caddyserver.com/docs/caddyfile/concepts#placeholders ); `{server_port}` в доках не найден: вместо него, возможно, `{http.request.local.port}`; не подтверждено, проверить на стенде (на 443 ingress порт всё равно 443, можно записать `header_up X-Forwarded-Port 443`).
- `Upgrade`/`Connection` для WebSocket не нужны (М0 П11 п. 4; доки: «performing the HTTP upgrade request then transitioning the connection to a bidirectional tunnel»).
- `Host` upstream: для `http://` передаётся без изменений; для `https://` upstream с v2.11.0 Caddy сам ставит Host. Orbit проксирует на 127.0.0.1 по http, не затрагивает.
- Сжатие: `encode` включают в примерах docs.rw (gzip, zstd по умолчанию — детали не проверены). Для паритета с gzip-настройкой nginx достаточно `encode`.

### 4.5 IPv6

- По умолчанию «sites bind on all network interfaces» (директива `bind` / глобальная `default_bind` задают иначе). https://caddyserver.com/docs/caddyfile/concepts (пересказ). Доки про IPv6 по умолчанию молчат. Следствие неясно: слушает ли Caddy `[::]:443` и стартует ли на хосте без IPv6 (аналог проблемы nginx при `listen [::]` без IPv6). Не подтверждено; проверить на стенде на VM с отключённым IPv6. Если упадёт: глобально `default_bind 0.0.0.0` (опция существует по тексту concepts) при `ipv6: false`.

### 4.6 Дополнительный фрагмент на домен

- Сниппеты и `import`: «A snippet is a named block in parentheses, such as (logging) { ... }, reused with import logging»; аргумент без сниппета пробуется как файл; глобы «import sites/*». https://caddyserver.com/docs/caddyfile/concepts
- Для `extra_config`: вставка прямо в блок сайта (как в nginx-модуле) с тем же запретом `{` и `}` в схеме; общая проверка `caddy validate`. Либо `import /etc/caddy/extra/<домен>.caddy` в сайте. Прямая вставка проще и совпадает с моделью nginx-модуля (поведение `import` при пустом глобе не проверялось: не подтверждено).
- Директивы Caddyfile внутри блока сайта упорядочиваются по внутреннему порядку, а не по расположению (кроме `route`): фрагмент пользователя может исполниться не там, где ожидается. Документировать.

## 5. Remnawave: официальный Caddy

Подтверждено (исходники https://github.com/remnawave/panel/tree/main/docs/install/reverse-proxies , файлы `angie.md, caddy.md, index.md, nginx.md, traefik.md, try-cloudflare.md`; страница на сайте https://docs.rw/docs/install/reverse-proxies/caddy ). Содержимое получено через инструмент чтения (может быть неточным в пробелах).

Панель, `docs/install/reverse-proxies/caddy.md`:

```caddy
https://REPLACE_WITH_YOUR_DOMAIN {
        encode
        reverse_proxy * http://remnawave:3000
}
:443 {
    tls internal
    respond 204
}
```

Подписка (`docs/install/subscription-page/separate-server.md`, `bundled.md` — тот же блок, `bundled` добавляет с `encode`):

```caddy
https://SUBSCRIPTION_PAGE_DOMAIN {
        reverse_proxy * http://remnawave-subscription-page:3010
}
:443 {
    tls internal
    respond 204
}
```

compose из docs.rw (панель и подписка одинаково):

```yaml
services:
  caddy:
    image: caddy:2.9
    container_name: 'caddy'
    hostname: caddy
    restart: always
    ports:
      - '0.0.0.0:443:443'
      - '0.0.0.0:80:80'
    networks:
      - remnawave-network
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile
      - caddy-ssl-data:/data
```

(сеть `remnawave-network` внешняя, bridge; том `caddy-ssl-data` для `/data`).

Отличия от nginx-варианта (`reverse-proxies/nginx.md`: `proxy_set_header Host $host; X-Real-IP $remote_addr; X-Forwarded-For $proxy_add_x_forwarded_for; X-Forwarded-Proto $scheme; Upgrade $http_upgrade; Connection $connection_upgrade`; `listen 443 ssl reuseport; http2 on;`; default server `ssl_reject_handshake on`):

| nginx (docs.rw) | Caddy (docs.rw) |
|---|---|
| Заголовки задаются вручную | Заголовки Caddy ставит сам (`Host` без изменений, `X-Forwarded-For/Proto/Host`); ничего дописывать не нужно; `X-Real-IP` не ставится |
| Один `location /` | `reverse_proxy * <upstream>` (матчер `*` = все пути, эквивалент без матчера) |
| default_server с `ssl_reject_handshake on` (отказ) | `:443 { tls internal; respond 204 }` (самоподписанный сертификат и 204) |
| gzip-блок в http | `encode` в сайте панели (в сайте подписки `separate-server.md` его нет) |
| Upstream `127.0.0.1:порт`/сеть | Upstream по имени контейнера в общей сети docker (`remnawave:3000`), в Orbit заменить на `127.0.0.1:<порт>` (R3, host-сеть) |

Пути специальные (кроме корня домена) не заданы: `index.md` страницы reverse-proxies: «Remnawave and its components does not support being server on a sub-path. It has to be served on the root path of a domain or subdomain.»

Защита панели: в `docs/install/panel-security/` есть `caddy-with-custom-path.md`, `caddy-with-minimal-setup.md` (Caddy с плагином Caddy Auth, MFA/OTP, портал `/r`, ключи `X-Api-Key`), `tinyAuth-for-nginx.md`, `zero-trust.md`. Нам нужен только базовый вариант; защиту отмечаем как возможное расширение, не требование. Файлы Caddyfile для неё по ссылкам, не в тексте страницы (содержимое не получено).

### Bedolaga

Официальный пример Caddy есть: https://github.com/BEDOLAGA-DEV/docs, `cabinet/proxy-config.mdx` («Caddy (рекомендуется)»):

```caddy
https://cabinet.example.com {
    encode gzip zstd

    handle /api/* {
        uri strip_prefix /api
        reverse_proxy remnawave_bot:8080
    }

    handle {
        root * /srv/cabinet
        try_files {path} /index.html
        file_server
        ...
    }
}
```

и вариант «Docker Compose»: `handle { reverse_proxy cabinet_frontend:80 }` вместо раздачи статики. Страница `getting-started/proxy-setup.mdx` про Caddy ничего не содержит (там про SOCKS-прокси для исходящих запросов). Пути вебхуков и порты бота в этих файлах не заданы: в разрезе ingress нужно взять из модуля bedolaga, не из этого примера. Особенность: префикс `/api` срезается (`uri strip_prefix /api`) — это путь через `handle` и `uri`, а не `proxy_pass` с косой чертой; шаблону ingress-caddy нужен вид сайта, где путь и срезаемый префикс задаются полями сайта (аналог nginx `location`). Статические файлы кабинета (`root`, `file_server`) в ingress без монтирования каталога не работают: решение за модулем bedolaga.

## 6. Переключение nginx → caddy и сертификаты acme.sh

- Оба слушают 80/443 в host-сети: одновременно нельзя. Порядок: остановить `orbit-nginx` (`docker compose -p orbit-ingress stop nginx` или `down`), запустить caddy, проверить `caddy validate` до остановки nginx (контейнер Caddy можно создать и валидировать без запуска сервера: `docker run --rm -v ... caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`). Окно простоя есть (оба порта заняты, нет параллельной работы). Из документации Caddy это не следует (общая логика портов); не подтверждено, проверить длительность простоя на стенде. Отдельная проблема: стек общий (`/opt/orbit/ingress`, проект `orbit-ingress`), смена модуля = смена compose; роль помечена `restart_dangerous: true`.
- Использовать уже выпущенные acme.sh сертификаты: да, через `tls /certs/<домен>/fullchain.pem /certs/<домен>/privkey.pem` на каждом сайте. Файлы nginx-модуля лежат ровно в `certs/<домен>/{fullchain.pem,privkey.pem}`, то есть можно смонтировать `./certs:/certs:ro` и ссылаться на них. Тогда Caddy сам для этих имён не выпускает («won't automatically manage certificates for those names unless auto_https ignore_loaded_certs», https://caddyserver.com/docs/caddyfile/directives/tls ). Условия: контейнер acme.sh остаётся и продлевает; после продления нужен `caddy reload --force` (Caddy не следит за файлами, п. 2.2, не подтверждено) — то есть суточный `reload-if-renewed` сохраняется.
- Альтернатива: при переходе дать Caddy выпустить сертификаты заново (ACME сам); acme.sh тогда не нужен вовсе, но у Let's Encrypt есть лимиты на выпуск для одних и тех же имён (в этом прогоне лимиты не проверялись); лучше на время переключения подключить старые сертификаты через `tls`, потом убрать `tls` и дать Caddy выпустить свои (Caddy при первом обращении выпустит сам). Хранилище Caddy `/data` отдельно от `certs/`.
- Импорт в хранилище Caddy (`/data/caddy/certificates/...`) руками не документирован: не подтверждено, не делать.

## 7. Лицензия

Apache License 2.0 («Apache License Version 2.0, January 2004»). https://github.com/caddyserver/caddy/blob/master/LICENSE . Образ может содержать ПО под другими лицензиями (Docker Hub: «responsible for complying with those licenses», пересказ). Источник: https://hub.docker.com/_/caddy

## Что меняется для модуля ingress-caddy

1. Состав стека: один сервис `caddy` (`caddy:2.11.9@sha256:...`), без отдельного контейнера acme при режиме `acme` (Caddy выпускает и продлевает сам). Файлы: `compose.yaml`, `conf/Caddyfile` (каталог `conf` монтируется целиком в `/etc/caddy`), `data/` или именованный том для `/data`. Скрипт `certs.sh` сильно упрощается: `prepare` (самоподписанные заглушки) не нужен для режима `acme`; `issue`, `issue-missing`, `.acme-server`-метки, регистрация учётной записи уходят. Остаются `validate`, `reload`.
2. Режимы `cert_mode`: `acme` (Caddy сам; HTTP-01 и TLS-ALPN, `email`, `acme_ca` staging/production), `custom` (`tls cert key` из `/opt/orbit/ingress/certs/<домен>/`). Режим `acme_dns01` по-прежнему отклонять (DNS-плагин не входит в образ: нужен кастомный `xcaddy`-образ; в этом прогоне не проверялось — отметка «не подтверждено»).
3. Перезагрузка: `validate` затем `reload --force` внутри контейнера (`docker compose exec -T caddy caddy ...`), без `-c`: `--config /etc/caddy/Caddyfile --adapter caddyfile`. Admin endpoint на хосте 127.0.0.1:2019 открыт всем локальным процессам: рекомендовано `admin unix//...` или порт в `servers`-доке, решение за заказчиком (отклонение записать).
4. Отклонения от официального запуска (записать в README модуля): `network_mode: host`; образ по digest; монтирование каталога `conf`; `auto_https disable_redirects` + `http:// { abort }` (порт 80 закрыт, ТЗ 11); без catch-all на 443 (отказ рукопожатия, а не `tls internal; respond 204` из docs.rw); upstream `127.0.0.1:порт` вместо имён контейнеров; `servers { protocols h1 h2 }` (без HTTP/3, паритет с nginx и не открывать UDP 443 в UFW) — решение заказчика; `stream_close_delay` (рекомендуем 5m по доке, а у nginx 60s: выбрать значение по тесту М0).
5. Контекст рендера `ingress.sites[]` подходит без изменений (domain, upstream, kind, allow, restricted). Шаблон сайта: `@denied not remote_ip ...` + `respond @denied 403`; для `ws`-сайта `handle /ws/periphery*` до общего; `header_up X-Real-IP {remote_host}`; `header_up X-Forwarded-Port 443`; `extra_config` встраивается (без блоков).
6. Переход nginx → caddy: оператор останавливает один и поднимает другой; нужна отдельная процедура модуля (опасное действие с подтверждением). Для нулевого перевыпуска смонтировать `certs/` и использовать `tls`.
7. IPv6: поведение `bind` по умолчанию на хосте без IPv6 не подтверждено; пока оставить параметр `ipv6` (при `false` задавать `default_bind 0.0.0.0`).
8. Лицензия Apache-2.0, ограничений для включения в Orbit нет.

## Что проверить на стенде

1. Старт `caddy:2.11.9` в host-сети, `caddy validate` и `caddy reload` внутри контейнера; ответ на невалидный Caddyfile (код выхода, старый конфиг остаётся).
2. Выпуск через staging (`acme_ca` staging) по HTTP-01 и TLS-ALPN; закрыт 80 (тогда выпуск только по TLS-ALPN); два домена, один из которых не резолвится: запускается ли второй сайт, как повторяется выпуск.
3. Неизвестный SNI и запрос без SNI: поведение при `acme` и при `custom` (не отдаётся ли загруженный сертификат); `openssl s_client -servername ...`.
4. Порт 80: `http:// { abort }` + `auto_https disable_redirects`; HTTP-01 всё равно проходит; неизвестный Host на 80.
5. Свои сертификаты: отсутствие файла при `reload` (ошибка), замена файла и необходимость `reload --force`; сертификаты acme.sh из `certs/`.
6. Admin: unix-сокет и `caddy reload --address unix//...`; доступ к 127.0.0.1:2019 с другого контейнера в host-сети.
7. WebSocket Komodo (`/ws/periphery`) через `reload` со `stream_close_delay`: разрыв и время переподключения; взаимодействие с `grace_period`.
8. Права: `remote_ip`-ограничение и `handle /ws/periphery*` в обход; порядок директив; ответ 403 против `abort`.
9. IPv6: хост без IPv6 (запуск без `default_bind`), хост с IPv6 (`curl -6`).
10. Заголовки на стороне upstream: `X-Forwarded-For/Proto/Host`, `X-Real-IP`, `X-Forwarded-Port`; плейсхолдер порта (`{server_port}` не подтверждён).
11. Переключение nginx → caddy: длительность простоя, повторное использование `certs/`.
12. `import`-глоб на пустой набор файлов (если решим выносить extra_config в файлы).
