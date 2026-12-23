# Модуль ingress-nginx

Один ingress на сервер (R3): nginx в host-сети слушает 80/443 и проксирует на службы на `127.0.0.1`. Шаблоны одни для 1 и для 10 серверов: сайты, upstream и `allow` приходят в контексте рендера (`ingress.sites[]`, см. `server/src/render/README.md`). Стек: `/opt/orbit/ingress`, проект `orbit-ingress`.

## Что ставится и по какой документации

- `nginx`: официальный образ `nginx:1.30.9` (тот же тег и digest, что у установщика, `installer/templates/orbit.compose.yaml`); TLS-параметры, gzip и заголовки прокси взяты из docs.rw `reverse-proxies/nginx` (`docs/m2/remnawave-official.md`, раздел 5).
- `acme`: образ `ghcr.io/acmesh-official/acme.sh` (тот же digest), `command: daemon`; только при `cert_mode` acme_*.

Файлы стека: `compose.yaml`, `conf/nginx.conf`, `conf/conf.d/sites.conf`, `certs.sh` (сертификаты и перезагрузка, см. ниже). Каталог `conf` монтируется целиком: однофайловый bind-mount не видит замену файла (другой inode).

## Отклонения от официальных инструкций (записываются)

| Отклонение | Причина |
|---|---|
| Образы по digest | безопасность по умолчанию (ТЗ 5) |
| `network_mode: host` | R3: один ingress на сервер, службы только на 127.0.0.1 |
| Свой `nginx.conf`, запуск с `-c` | `worker_shutdown_timeout` живёт в main-контексте (WebSocket агентов Komodo, M0) |
| Webroot (HTTP-01) вместо standalone TLS-ALPN-01 из docs.rw | 443 занят общим nginx (R4); порт 8443 из docs.rw не нужен |
| Один сертификат на домен, `/etc/nginx/certs/<домен>/` | топология произвольна, домены добавляются независимо |
| Без `docker.sock` в acme | ADR 0003: перезагрузку nginx делает скрипт `certs.sh` по команде Orbit (после применения и раз в сутки планировщиком) |
| `X-Forwarded-For $remote_addr` вместо `$proxy_add_x_forwarded_for` | nginx смотрит в интернет напрямую; клиентский заголовок не доверяем. Добавлены `X-Forwarded-Host/Port` (нужны подписке, docs.rw) для всех сайтов: общий набор, отдельного механизма для Remnawave не потребовалось |
| Нет `http2 on`, OCSP stapling, `reuseport` из docs.rw | не проверено на стенде для WebSocket Komodo; вернуть после проверки |

## Поведение

- Порт 80 слушается только при `acme_http01`: `/.well-known/acme-challenge/` из webroot, остальное `return 444` (ТЗ 11).
- Default_server на 443: `ssl_reject_handshake on` (nginx 1.19.4+): рукопожатие отклоняется без сертификата и без раскрытия сервисов; `return 444` потребовал бы сертификат-заглушку.
- Сайты с `allow` (интерфейсы контроллера, ТЗ 17): `allow <адрес>; deny all;`. Сайт Komodo (`kind: ws` с `allow`) дополнительно: `allow 127.0.0.1; ::1` (обращения Orbit) и `location /ws/periphery { allow all; }` (агенты с любых адресов, M0, С-П11-5).
- Дополнительная конфигурация домена (`extra_config`) вставляется в конец его server-блока (кроме сайтов контроллера); проверяется общим `nginx -t`.
- IPv6: `listen [::]` при `ipv6: true` (по умолчанию); установщик передаёт `ipv6: false` на хосте без IPv6 (`/proc/net/if_inet6`), иначе nginx не стартует.

## Сертификаты и перезагрузка: `certs.sh`

Файл стека `certs.sh` (POSIX sh, `set -eu`, шаблон `templates/certs.sh.hbs`) хранит внутри себя список доменов, `cert_mode`, `acme_email` и `acme_server`. Команды стека поэтому постоянны, и смена доменов даёт только `file.write` и перезагрузку, а не `stack.update` с опасным перезапуском ingress (замечание ревью):

| Где | Команда |
|---|---|
| `stack.pre_deploy` | `sh ./certs.sh prepare` |
| `stack.post_deploy` | `sh ./certs.sh issue` |
| `stack.reload.host_command` (изменение `conf/*` или `certs.sh`) | `sh ./certs.sh reload` |
| суточный планировщик Orbit | `{ sh ./certs.sh issue-missing \|\| echo issue-failed; }; sh ./certs.sh reload-if-renewed` |

Режимы:
- `prepare`: для каждого домена без `certs/<домен>/fullchain.pem` и `privkey.pem` самоподписанная пара на 1 день (`docker run --rm --entrypoint openssl` образа acme.sh, тот же digest, что в compose). При `custom` ничего: отсутствие своего сертификата не маскируется заглушкой.
- `issue` (только `acme_http01`): регистрация учётной записи (`acme.sh --register-account -m <acme_email> --server <acme_server>`) выполняется один раз на пару сервер+email (отметка `acme/.orbit-account` в томе acme.sh, ради неё лишних регистраций при каждом reload нет), по каждому домену `--issue -w /webroot` (код 2 «ещё действителен» не ошибка) и `--install-cert --ecc -d <домен> --key-file /certs/<домен>/privkey.pem --fullchain-file /certs/<домен>/fullchain.pem`, затем перезагрузка nginx, если что-то установлено. Отказ выпуска одного домена не мешает остальным, итоговый код ненулевой.
- `issue-missing`: то же, но только для доменов без отметки `certs/<домен>/.acme-server` с текущим `acme_server` (первый выпуск не удался и стоит заглушка). Вызывается суточным планировщиком перед `reload-if-renewed`: неудачный первый выпуск повторяется, сбой не роняет проход.
- `reload`: `prepare`, `nginx -t` и `nginx -s reload` (`-c /etc/nginx/orbit/nginx.conf`), затем мягкий `issue missing` для новых доменов. Код выхода определяют только `nginx -t` и reload; сбой выпуска печатается предупреждением в stderr и не роняет шаг (иначе ядро откатило бы файлы при уже перезагруженном nginx).
- `reload-if-renewed`: перезагрузка, только если какой-либо `certs/*/fullchain.pem` новее метки `.orbit-reloaded` (или метки нет); метка ставится после каждой успешной перезагрузки. Вывод: `reloaded` или `unchanged`.

`cert_mode`:
- `acme_http01` (по умолчанию): порт 80, webroot. `acme_server`: `letsencrypt` (по умолчанию) или `letsencrypt_test` (staging для проверки на VPS).
- `acme_dns01`: пока не поддерживается, схема модуля отклоняет значение (иначе заглушка на 1 день ломала бы HTTPS через сутки). Шаблоны и поле `dns_provider` оставлены для будущей реализации.
- `custom`: Orbit ждёт файлы `/opt/orbit/ingress/certs/<домен>/fullchain.pem` и `privkey.pem`. Установщик контроллера копирует свой сертификат в каталог каждого домена (домены Orbit и Komodo) и их не перезаписывает. Остальные домены загружаются из интерфейса (ниже). Каталог `/opt/orbit/ingress/certs` будущий ingress-caddy монтирует только на чтение.

### Свой сертификат из интерфейса (`cert_mode: custom`)

В форме модуля при `custom` добавьте домен в «custom_certs»: вставьте цепочку PEM (многострочное поле) и закрытый ключ PEM (поле секрета, после сохранения не показывается; пустое поле при правке = «не менять»). Ключ нельзя сделать обязательным в форме, поэтому домен с цепочкой без ключа пропускается: файлы не перезаписываются. `custom_certs` при других `cert_mode` схема отклоняет; ключ словаря: имя домена (латиница, цифры, точка, дефис).
- Ключ уходит в секретную Variable `INGRESS_NGINX_CUSTOM_CERTS_<ДОМЕН>_KEY` (base64 PEM, `writeOnly`, `contentEncoding: base64`); в топологии и плане остаётся маркер.
- `stack.pre_deploy` (`admin_secrets: true`) для каждого домена с ключом пишет в подоболочке с `umask 077` `certs/<домен>/fullchain.pem` (base64 в самой команде, это не секрет) и `privkey.pem` (`printf %s [[VARIABLE]] | base64 -d`: Komodo подставляет значение при выполнении, в логах оно маскируется), затем `sh ./certs.sh prepare`. Домены без ключа не трогаются.
- Смена цепочки меняет команду pre_deploy (`stack.update`), смена ключа меняет `rev` маркера. В обоих случаях план даёт деплой стека без перезапуска контейнера (compose и .env не меняются, K6; не опасно) и `reload` nginx. Отклонений от A18 больше нет.

Отметка `.acme-server` (проверено на живом acme.sh на VPS): acme.sh хранит CA домена, поэтому после смены `acme_server` (letsencrypt_test → letsencrypt) повторный `--issue` отвечает «Skipping. Next renewal time is…» с кодом 2, остаётся staging-сертификат и продлевается он тоже через staging. После успешной установки `certs.sh` пишет `certs/<домен>/.acme-server` с текущим `acme_server`; если отметки нет или она отличается, выпуск идёт с `--force`. Повтор неудачного выпуска без отметки каждый раз идёт с `--force` (лимиты Let's Encrypt на ошибки, TODO(стенд): оценить частоту).

`--ecc` обязателен (ключ по умолчанию ec-256). Продление делает acme.sh по cron в контейнере; перезагрузку nginx после него выполняет суточный планировщик Orbit (`reload-if-renewed`, ADR 0003, права Server `Read` + `Terminal`). Команды выполняются в терминале Komodo на хосте (на контроллере терминал открывается внутри контейнера Periphery: поэтому установщик монтирует `/opt` в Periphery).

## Перезагрузка

Файлы `conf/*` и `certs.sh` объявлены с `on_change: reload`, команда задана в `stack.reload.host_command` манифеста (`cd <run_directory> && sh ./certs.sh reload`). Если `nginx -t` отказал, скрипт завершается с ошибкой, ядро возвращает файлы к прежнему содержимому (если на сервере их не меняли мимо Orbit), процедура завершается `failed` с текстом nginx; новые файлы остаются на диске.

Роль ingress помечена `restart_dangerous: true`: перезапуск ingress контроллера отрезает администратора, нужно отдельное подтверждение.

## Ограничения доступа и extra_config

- Сайты контроллера (`restricted`) всегда получают `deny all;`, `allow` печатается по `firewall.admin_allow_from`. Пустой список запрещён проверкой топологии (R6), а шаблон при пустом списке всё равно закрывает сайт.
- `extra_config`: только директивы без блоков (схема запрещает `{` и `}`), чтобы фрагмент не мог закрыть server-блок; для сайтов контроллера не применяется (шаблон пропускает). Проверяется общим `nginx -t`.

## Открытые вопросы

- Секрет `DNS_API_TOKEN` для DNS-01 не объявлен: секреты стека безусловны (нужна Variable даже при http01), а как передавать ключ разных провайдеров (`CF_Token` и т. д.) acme.sh, неизвестно. Нужно решение: условные секреты или поле config с именем переменной.
- Среда `acme_dns01` в compose не получает окружения (TODO в шаблоне).
- Как ядро применяет значения по умолчанию из `config_schema.json`: шаблон требует `module.config.cert_mode` и `module.config.extra_config` (strict).
- Проверка синтаксиса nginx только на стенде (`nginx -t`), в тестах не выполняется.

## Открытые пути контроллера (M5)

Сайт контроллера отдаёт путь `/hooks/` (expose.open_paths) без allow/deny тому же upstream; в журнале доступа всё после префикса заменяется на `***` (секрет приёмника лежит в пути, ТЗ 4.2). allow-список сайтов контроллера: адреса администратора и IP серверов топологии (ТЗ 17).
Проверяется на приёмке M5 (на стенде не проверено). Ограничение: ошибки в `error_log` nginx могут содержать путь запроса.
