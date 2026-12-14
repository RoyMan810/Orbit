# Модуль ingress-nginx

Один ingress на сервер (R3): nginx в host-сети слушает 80/443 и проксирует на службы на `127.0.0.1`. Шаблоны одни для 1 и для 10 серверов: сайты, upstream и `allow` приходят в контексте рендера (`ingress.sites[]`, см. `server/src/render/README.md`). Стек: `/opt/orbit/ingress`, проект `orbit-ingress`.

## Что ставится и по какой документации

- `nginx`: официальный образ `nginx:1.30.9` (тот же тег и digest, что у установщика, `installer/templates/orbit.compose.yaml`); TLS-параметры, gzip и заголовки прокси взяты из docs.rw `reverse-proxies/nginx` (`docs/m2/remnawave-official.md`, раздел 5).
- `acme`: образ `ghcr.io/acmesh-official/acme.sh` (тот же digest), `command: daemon`; только при `cert_mode` acme_*.

Файлы стека: `compose.yaml`, `conf/nginx.conf`, `conf/conf.d/sites.conf`. Каталог `conf` монтируется целиком: однофайловый bind-mount не видит замену файла (другой inode).

## Отклонения от официальных инструкций (записываются)

| Отклонение | Причина |
|---|---|
| Образы по digest | безопасность по умолчанию (ТЗ 5) |
| `network_mode: host` | R3: один ingress на сервер, службы только на 127.0.0.1 |
| Свой `nginx.conf`, запуск с `-c` | `worker_shutdown_timeout` живёт в main-контексте (WebSocket агентов Komodo, M0) |
| Webroot (HTTP-01) вместо standalone TLS-ALPN-01 из docs.rw | 443 занят общим nginx (R4); порт 8443 из docs.rw не нужен |
| Один сертификат на домен, `/etc/nginx/certs/<домен>/` | топология произвольна, домены добавляются независимо |
| Без `docker.sock` в acme | ADR 0003: перезагрузку nginx делает планировщик Orbit |
| `X-Forwarded-For $remote_addr` вместо `$proxy_add_x_forwarded_for` | nginx смотрит в интернет напрямую; клиентский заголовок не доверяем. Добавлены `X-Forwarded-Host/Port` (нужны подписке, docs.rw) для всех сайтов: общий набор, отдельного механизма для Remnawave не потребовалось |
| Нет `http2 on`, OCSP stapling, `reuseport` из docs.rw | не проверено на стенде для WebSocket Komodo; вернуть после проверки |

## Поведение

- Порт 80 слушается только при `acme_http01`: `/.well-known/acme-challenge/` из webroot, остальное `return 444` (ТЗ 11).
- Default_server на 443: `ssl_reject_handshake on` (nginx 1.19.4+): рукопожатие отклоняется без сертификата и без раскрытия сервисов; `return 444` потребовал бы сертификат-заглушку.
- Сайты с `allow` (интерфейсы контроллера, ТЗ 17): `allow <адрес>; deny all;`. Сайт Komodo (`kind: ws` с `allow`) дополнительно: `allow 127.0.0.1; ::1` (обращения Orbit) и `location /ws/periphery { allow all; }` (агенты с любых адресов, M0, С-П11-5).
- Дополнительная конфигурация домена (`extra_config`) вставляется в конец его server-блока (кроме сайтов контроллера); проверяется общим `nginx -t`.
- IPv6: `listen [::]` всегда.

## Сертификаты

`cert_mode`:
- `acme_http01` (по умолчанию): порт 80, webroot.
- `acme_dns01`: порт 80 закрыт, нужен `dns_provider` (имя хука acme.sh, например `dns_cf`) и ключ провайдера.
- `custom`: Orbit ждёт файлы `/opt/orbit/ingress/certs/<домен>/fullchain.pem` и `privkey.pem`. Загрузка своего сертификата отдельной процедурой в M3+, в M2 файлы кладутся вручную.

Команды выпуска (как в `installer/install.sh`; в M2 их выполняет хук модуля через терминал Komodo после деплоя стека; сам хук пишут T7/T8):

```
docker exec orbit-acme acme.sh --register-account -m <acme_email> --server letsencrypt
docker exec orbit-acme acme.sh --issue --server letsencrypt -d <домен> -w /webroot      # HTTP-01
docker exec orbit-acme acme.sh --issue --server letsencrypt -d <домен> --dns <dns_provider>   # DNS-01
docker exec orbit-acme acme.sh --install-cert --ecc -d <домен> \
  --key-file /certs/<домен>/privkey.pem --fullchain-file /certs/<домен>/fullchain.pem
```

`--ecc` обязателен (ключ по умолчанию ec-256). Код 2 у `--issue` значит «ещё действителен», не ошибка. Продление делает acme.sh по cron в контейнере; перезагрузку nginx после него выполняет планировщик Orbit (ADR 0003).

## Перезагрузка

Команда: `nginx -c /etc/nginx/orbit/nginx.conf -t && nginx -c /etc/nginx/orbit/nginx.conf -s reload` в сервисе `nginx`. Без `-c` проверка `nginx -t` смотрит не наш конфиг. Файлы `conf/*` объявлены с `on_change: reload`, команда задана в `stack.reload` манифеста. Если `nginx -t` отказал, ядро возвращает файлы к прежнему содержимому, процедура завершается `failed` с текстом nginx; новые файлы остаются на диске.

Роль ingress помечена `restart_dangerous: true`: перезапуск ingress контроллера отрезает администратора, нужно отдельное подтверждение.

## Первый запуск при ACME (`pre_deploy`)

При `acme_http01`/`acme_dns01` блоки 443 ссылаются на сертификаты, которых ещё нет: nginx не стартует, HTTP-01 невозможен. Поэтому `stack.pre_deploy` (Komodo выполняет его на хосте в `run_directory` перед `compose up`) для каждого домена из `ingress.sites`, у которого нет `certs/<домен>/fullchain.pem` и `privkey.pem`, создаёт самоподписанную пару на 1 день: `docker run --rm --entrypoint openssl` образа acme.sh (тот же digest, что в compose). Домены экранируются кавычками shell. При `custom` команды нет: отсутствие своего сертификата не маскируется заглушкой. Дальше хук выпуска (T7) заменяет пару настоящим сертификатом (`acme.sh --install-cert` перезаписывает файлы) и перезагружает nginx.

## Ограничения доступа и extra_config

- Сайты контроллера (`restricted`) всегда получают `deny all;`, `allow` печатается по `firewall.admin_allow_from`. Пустой список запрещён проверкой топологии (R6), а шаблон при пустом списке всё равно закрывает сайт.
- `extra_config`: только директивы без блоков (схема запрещает `{` и `}`), чтобы фрагмент не мог закрыть server-блок; для сайтов контроллера не применяется (шаблон пропускает). Проверяется общим `nginx -t`.

## Открытые вопросы

- Секрет `DNS_API_TOKEN` для DNS-01 не объявлен: секреты стека безусловны (нужна Variable даже при http01), а как передавать ключ разных провайдеров (`CF_Token` и т. д.) acme.sh, неизвестно. Нужно решение: условные секреты или поле config с именем переменной.
- Среда `acme_dns01` в compose не получает окружения (TODO в шаблоне).
- Как ядро применяет значения по умолчанию из `config_schema.json`: шаблон требует `module.config.cert_mode` и `module.config.extra_config` (strict).
- Проверка синтаксиса nginx только на стенде (`nginx -t`), в тестах не выполняется.
