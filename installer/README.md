# Установщик контроллера Orbit (M1, T5)

Ставит на чистый сервер Ubuntu 24.04+ или Debian 13 (amd64): Docker Engine, Komodo Core 2.3.4 с FerretDB и Periphery, Orbit, Gatus, nginx и сертификат. Основание: ТЗ 16.1, 10, 17; факты об официальных установках: docs/m1/installer-research.md; решения: ADR 0002.

## Использование

```bash
sudo ./installer/install.sh \
  --orbit-domain orbit.example.com --komodo-domain komodo.example.com \
  --admin-allow 203.0.113.5,198.51.100.0/24 \
  --acme-email admin@example.com --orbit-image <образ>
```

Запуск из клона репозитория (каталог `templates/` должен лежать рядом). Публикация образа и запуск «одной командой» из сети: M8.

| Параметр | Значение |
| --- | --- |
| `--orbit-domain`, `--komodo-domain` | домены (A/AAAA-записи должны указывать на сервер) |
| `--admin-allow` | IP/CIDR администратора через запятую; остальным nginx отвечает 403 |
| `--acme-email` | сертификат Let's Encrypt, проверка HTTP-01 через webroot (порт 80 открыт для всех) |
| `--tls-cert`, `--tls-key` | свой сертификат (fullchain PEM) и ключ вместо ACME; должен покрывать оба домена |
| `--tls-ca` | необязательно: корень PEM непубличного УЦ; монтируется в Orbit, `NODE_EXTRA_CA_CERTS=/ca/ca.pem`, чтобы Orbit доверял Komodo |
| `--orbit-image` | образ Orbit (по умолчанию плейсхолдер, TODO(M8): публикация в реестре) |
| `--orbit-image-file` | tar из `docker save`: после установки Docker выполняется `docker load -i`; образ берётся из `--orbit-image` или из вывода `docker load`. Для стенда, пока образ не опубликован |

Недостающие параметры спрашиваются в терминале. DNS-01 в M1 нет («будет позже»). В конце печатается `https://<orbit-domain>/setup#code=<код>`: код во фрагменте не попадает в access.log nginx. TODO(мастер, console/src/Setup*): читать код из `location.hash` и сразу убирать его из адресной строки (`history.replaceState`).

## Что ставится

Каталог `/opt/orbit` (переопределяется `ORBIT_INSTALL_ROOT`):

- `komodo/`: `ferretdb.compose.yaml`, `compose.env` (600), `secrets/` (пароль БД, секреты webhook и JWT, по `openssl rand`). Проект compose `komodo`.
- `orbit/`: `compose.yaml` (проект `orbit`: orbit, gatus, nginx, acme), `data/`, `secrets/` (`wizard-code`, `bootstrap-admin`, 600; каталоги `data/` и `secrets/` принадлежат выделенному uid 10001, с которым работает контейнер Orbit; `secrets/` монтируется в Orbit на запись), `gatus/config.yaml`, `nginx/{conf,certs,webroot}`, `acme/`.

Повторный запуск безопасен: секреты и выпущенный сертификат не перегенерируются, конфиги пересобираются, `nginx -t` перед каждым запуском и перезагрузкой.

Если порты 80/443 заняты, свой nginx не ставится: установщик показывает, какой процесс их держит, и печатает фрагмент конфигурации для Orbit и Komodo (проксирование на 127.0.0.1), который администратор применяет сам. Komodo, Orbit и Gatus при этом всё равно ставятся.

Учётная запись `orbit-bootstrap` (пароль в `orbit/secrets/bootstrap-admin`) временная: это init admin Komodo, то есть суперадмин, а суперадмина Komodo нельзя ни отключить, ни удалить. Поэтому мастер Orbit переименовывает её в имя администратора, задаёт его пароль и подключает TOTP, после чего файл `bootstrap-admin` удаляется. В `komodo/compose.env` остаётся уже недействительный временный пароль (`KOMODO_INIT_ADMIN_PASSWORD`): Core по нему пользователя заново не создаёт (проверено на стенде после перезапуска Core). Регистрация в Komodo закрыта (`KOMODO_DISABLE_USER_REGISTRATION=true`).

## Отклонения от официальных установок (ТЗ 5)

Каждое помечено в шаблонах комментарием `# Orbit: <причина>`.

| Компонент | Отклонение | Причина |
| --- | --- | --- |
| Komodo | образы postgres, ferretdb, core, periphery закреплены по digest (core и periphery 2.3.4 вместо плавающего `2`) | в официальном файле у postgres и ferretdb тегов нет; безопасность по умолчанию |
| Komodo | healthcheck у postgres, `depends_on: condition: service_healthy` у ferretdb | без него Core падает при первом старте (ТЗ 16.1). Core ждёт ferretdb без условия: у образа ferretdb healthcheck не проверялся |
| Komodo | `127.0.0.1:9120:9120` вместо `9120:9120` | R3: наружу только через nginx |
| Komodo | случайные пароль БД, JWT, webhook; `KOMODO_HOST`; `KOMODO_DISABLE_USER_REGISTRATION=true`; `KOMODO_INIT_ADMIN_USERNAME=orbit-bootstrap`; первый сервер = hostname | заглушки официального файла небезопасны; Orbit входит служебной учёткой |
| nginx | `network_mode: host`, конфиг каталогом, свой `nginx.conf` (`-c /etc/nginx/orbit/nginx.conf`), образ по digest | R3 (один ingress в host-сети); `worker_shutdown_timeout` задаётся только в main-контексте (M0, С-N-3) |
| nginx, сайт Komodo | интерфейс Komodo только с адресов администратора, `/ws/periphery` открыт всем | адреса серверов заранее неизвестны, агент проверяется своей парой ключей; входящий 443 по адресам серверов режет UFW (ТЗ 11, M4); обход по пути проверен в M0 (С-П11-5) |
| Gatus | образ по digest тега `stable`, порт `127.0.0.1:8081` | R3 |
| acme.sh | образ по digest, `--server letsencrypt` явно | по умолчанию у acme.sh ZeroSSL |
| Orbit | кэш проверки сессии 30 с | ТЗ 17 говорит о проверке через GET /user; без кэша каждый запрос консоли ходил бы в Komodo |
| Orbit | `extra_hosts: <домен Komodo>:127.0.0.1` и `allow 127.0.0.1; allow ::1` в сайте Komodo | Orbit в host-сети иначе приходит на публичный адрес и получает 403 от allow-списка. extra_hosts работает при host-сети (Docker дописывает записи в /etc/hosts контейнера), на стенде не проверено |
| acme.sh | `--install-cert --ecc` | ключ по умолчанию ec-256 (README acme.sh, таблица keylength); код 2 у `--issue` (пропуск) не ошибка; при расхождении SAN сертификата с доменами выпуск с `--force` |
| Docker | apt-репозиторий Docker, `hold` пакетов не ставится | официальная инструкция; решение о hold за заказчиком |

## Ограничения M1 и непроверенное

- Установщик не запускался: прогон на стенде делает оркестратор.
- Не подтверждено: форма `docker exec orbit-acme acme.sh ...` и сохранение параметров `--install-cert` для продления; наличие `pg_isready` в образе postgres-documentdb; создание `orbit-bootstrap` при закрытой регистрации (installer-research.md, п. 2).
- Перезагрузка nginx после продления сертификата: TODO M2 (ADR 0002).
- Сайт Komodo ограничен адресами администратора, агенты серверов доступа не имеют: TODO M4 (Orbit добавит адреса управляемых серверов).
- Проверка Gatus идёт на публичный домен и может получить 403 от allow-списка (запрос с адреса самого сервера): TODO M2.
- Orbit получает `ORBIT_SECRETS_DIR=/secrets`, `ORBIT_DOMAIN` и `ORBIT_ADMIN_ALLOW` (адреса из `--admin-allow`). Каталог secrets смонтирован в Orbit на запись (T6): мастер пишет `komodo-service.json` и удаляет `wizard-code` и `bootstrap-admin`.
- Образ Orbit по умолчанию плейсхолдер: сначала `docker build -t orbit .` из корня репозитория и `--orbit-image orbit`.
- Со своим сертификатом порт 80 не слушается (00-http.conf не создаётся). Свой сертификат непубличного УЦ: корень нужно положить в системное хранилище управляемых серверов (ТЗ 10).
