# Модуль ingress-caddy

Альтернатива `ingress-nginx` (R4, ADR 0004): Caddy в host-сети слушает 80/443 и проксирует на службы на `127.0.0.1`. Тип выбирается полем `servers[].ingress: caddy`. Шаблон один для 1 и для 10 серверов: сайты, upstream и `allow` приходят в контексте рендера (`ingress.sites[]`, `server/src/render/README.md`). Стек: `/opt/orbit/ingress-caddy`, проект `orbit-ingress-caddy`. Факты проверены на стенде (caddy 2.11.9, `docs/m3/stand-results.md`, C1-C10) и по `docs/m3/research-caddy.md`.

## Что ставится и по какой документации

- `caddy`: официальный образ `caddy:2.11.9` по digest (Docker Hub, 15.12.2026). Тома по документации образа: `./data:/data` (сертификаты ACME и состояние, сохранять обязательно), `./config:/config`, `./conf:/etc/caddy`. Директивы: https://caddyserver.com/docs/caddyfile (global options, `reverse_proxy`, `handle`, `handle_path`, `tls`, `remote_ip`), автоматический HTTPS: https://caddyserver.com/docs/automatic-https.

Файлы стека: `compose.yaml`, `conf/Caddyfile`. Каталог `conf` монтируется целиком: однофайловый bind-mount не видит замену файла (другой inode).

## Отклонения от официальных инструкций (записываются)

| Отклонение | Причина |
|---|---|
| Образ по digest | безопасность по умолчанию (ТЗ 5) |
| `network_mode: host` | R3: один ingress на сервер, службы только на 127.0.0.1 |
| `admin unix//run/caddy/admin.sock` | порт 2019 открыт всем локальным процессам; на стенде порт не слушается (C1) |
| `servers { protocols h1 h2 }` | HTTP/3 выключен: паритет с nginx, UDP 443 в UFW не нужен (C2) |
| `auto_https disable_redirects` и `http:// { abort }` | порт 80 закрывает соединение без ответа (ТЗ 11, C4); в режиме custom порт 80 тоже слушается и закрывается (в nginx при custom его нет), на стенде проверена только эта комбинация |
| `grace_period 10s` | без него `caddy reload` с ошибочной конфигурацией виснет (C10) |
| Свой каталог сертификатов `/opt/orbit/ingress/certs:/certs:ro` | общий с ingress-nginx: сертификаты установщика и форма `custom_certs` переиспользуются при смене типа ingress |
| Upstream `127.0.0.1:порт` | R3, вместо имён контейнеров |
| Без catch-all на 443 | неизвестный SNI и запрос без SNI отклоняются рукопожатием сами (C3), как `ssl_reject_handshake` у nginx |
| `header_up X-Real-IP {remote_host}`, `X-Forwarded-Host {host}`, `X-Forwarded-Port 443` | паритет с `proxy_headers` nginx; `X-Forwarded-For` (поддельный заменяется) и `X-Forwarded-Proto` Caddy ставит сам, Host не меняет (C5) |

## Поведение

- Порт 80: соединение закрывается без ответа.
- Сайты контроллера (`restricted`): `@denied not remote_ip <allow...>` и `respond @denied 403` внутри `handle` (C7). Пустой `admin_allow_from`: `respond 403` (сайт закрыт, а не открыт). Komodo (`kind: ws`) дополнительно пускает loopback (`127.0.0.1 ::1`, обращения Orbit) и обходит ограничение на `handle /ws/periphery*` (агенты с любых адресов, M0 С-П11-5). У сайта Orbit loopback не добавляется (как в nginx).
- `routes` (кабинет Bedolaga): `handle <путь>*` без `strip_prefix` и `handle_path <путь>*` со срезанием префикса (C6), длинные пути раньше, общий `handle` последним; ограничение по адресам действует и на маршруты.
- `kind: ws`: `stream_close_delay 5m` в `reverse_proxy` (агенты Komodo не рвутся при reload). nginx держит 60 с (`worker_shutdown_timeout`); значение 5m взято из примера документации. Взаимодействие с `grace_period 10s` не проверено (см. открытые вопросы).
- IPv6: без `bind` Caddy слушает `*:443` и принимает IPv6 (C8); на хосте без IPv6 проблем на стенде не наблюдалось, поэтому поля `ipv6`, как у nginx, нет.
- `extra_config` не вводится: директивы nginx к Caddy не подходят.
- Значения из топологии попадают в Caddyfile только в проверенном виде: домены (схема топологии, hostname), адреса `allow` (IP или CIDR, R6), пути маршрутов (схема манифеста запрещает пробелы, `{}`, кавычки), `acme_email` (узкий pattern без кавычек, скобок и пробелов), `acme_ca` (enum).

## Сертификаты

- `cert_mode: acme` (по умолчанию): Caddy выпускает и продлевает сертификаты сам (HTTP-01 и TLS-ALPN-01), `acme_email` (директива `email`), `acme_ca`: `letsencrypt` (`https://acme-v02.api.letsencrypt.org/directory`) или `letsencrypt_test` (staging, `https://acme-staging-v02.api.letsencrypt.org/directory`; сертификаты не доверенные). Без `acme_ca` Caddy по умолчанию пробует ZeroSSL и Let's Encrypt, поэтому Orbit задаёт `acme_ca` всегда. URL взяты из документации Let's Encrypt, в `research-caddy.md` не сверялись дословно.
- `cert_mode: custom`: на сайте `tls /certs/<домен>/fullchain.pem /certs/<домен>/privkey.pem`, файлы лежат в `/opt/orbit/ingress/certs/<домен>/` (раскладка ingress-nginx). Домены Orbit и Komodo: файлы кладёт установщик. Остальные: форма `custom_certs`: цепочка PEM и ключ (секретное поле, после сохранения не показывается, пусто = не менять). Ключ уходит в секретную Variable `INGRESS_CADDY_CUSTOM_CERTS_<ДОМЕН>_KEY`; `stack.pre_deploy` (`admin_secrets: true`) пишет файлы в подоболочке с `umask 077` (`printf %s [[VARIABLE]] | base64 -d`), домены без ключа не трогаются. Смена сертификата: деплой стека и `reload` без перезапуска контейнера.
- DNS-01 не поддерживается: нужна сборка Caddy с плагином DNS-провайдера (`xcaddy`), схема отклоняет значение.
- Продление ACME делает Caddy без перезагрузки: `scheduled_reload` в манифесте не задан.

## Перезагрузка

`conf/Caddyfile` объявлен с `on_change: reload`; команда в `stack.reload.host_command`: `caddy validate` (код 1 при синтаксической ошибке или отсутствующем файле сертификата, C9), затем `caddy reload --address unix//run/caddy/admin.sock --force` (оба через `docker compose -p orbit-ingress-caddy exec -T caddy ...`). `validate` обязателен перед `reload` (C10). Если `validate` отказал, процедура завершается `failed`, ядро возвращает файлы.

Роль помечена `restart_dangerous: true`. Смена типа ingress (nginx -> caddy) выполняется шагом `ingress.switch` ядра; свои сертификаты переиспользуются из общего каталога, ACME Caddy выпускает заново.

## Открытые вопросы

- ACME проверен на VPS 15.12.2026 (docs/m3/stand-results.md, раздел VPS): при смене nginx -> caddy Caddy выпустил боевые сертификаты Let's Encrypt на 5 доменов, `http:// { abort }` выпуску не мешает. Проверка сайтов в `ingress.switch` (из процесса Orbit, K11) дождалась выпуска, весь план занял около 60 с при запасе ~2 мин. Какой вызов использовал Caddy (HTTP-01 или TLS-ALPN-01), не выяснялось.
- Reload Caddy на контроллере агентов Komodo не обрывает (A4, docs/m3/stand-results.md).
- Лимиты Let's Encrypt при повторных сменах nginx -> caddy -> nginx -> caddy: Caddy выпускает заново, данные `./data` сохраняются между перезапусками, но при пересоздании каталога выпуск повторится.
- Проверка синтаксиса Caddyfile только на стенде (`caddy validate`), в тестах не выполняется.

## Открытые пути контроллера (M5)

Сайт контроллера отдаёт путь `/hooks/` (expose.open_paths) без allow/deny тому же upstream; в журнале доступа всё после префикса заменяется на `***` (секрет приёмника лежит в пути, ТЗ 4.2). allow-список сайтов контроллера: адреса администратора и IP серверов топологии (ТЗ 17).
Проверяется на приёмке M5 (на стенде не проверено). Журнал ошибок Caddy фильтруется так же глобальной директивой `log`. Открытым считается только путь, который начинается с префикса и до нормализации: `/api/x/..%2f..%2fhooks/y` идёт под allow-список. Маскировка и обход проверены локально на Caddy 2.11.9 (23.12.2026).
