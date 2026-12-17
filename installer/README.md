# Установщик контроллера Orbit (M1, T5)

Ставит на чистый сервер Ubuntu 24.04+ или Debian 13 (amd64): Docker Engine, Komodo Core 2.3.4 с FerretDB и Periphery, Orbit, Gatus с пробой каскада (модуль monitoring-gatus), ingress (nginx и acme.sh модуля ingress-nginx) и сертификат. Основание: ТЗ 16.1, 10, 17; факты об официальных установках: docs/m1/installer-research.md; решения: ADR 0002.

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
| `--acme-staging` | выпуск на staging Let's Encrypt (`acme_server: letsencrypt_test`, проверка на VPS; сертификат не доверенный) |
| `--tls-cert`, `--tls-key` | свой сертификат (fullchain PEM) и ключ вместо ACME; должен покрывать оба домена; копируется в `ingress/certs/<домен>/` каждого домена |
| `--tls-ca` | необязательно: корень PEM непубличного УЦ; монтируется в Orbit, `NODE_EXTRA_CA_CERTS=/ca/ca.pem`, чтобы Orbit доверял Komodo |
| `--orbit-image` | образ Orbit (по умолчанию плейсхолдер, TODO(M8): публикация в реестре) |
| `--orbit-image-file` | tar из `docker save`: после установки Docker выполняется `docker load -i`; образ берётся из `--orbit-image` или из вывода `docker load`. Для стенда, пока образ не опубликован |

Недостающие параметры спрашиваются в терминале. DNS-01 в M1 нет («будет позже»). В конце печатается `https://<orbit-domain>/setup#code=<код>`: код во фрагменте не попадает в access.log nginx. TODO(мастер, console/src/Setup*): читать код из `location.hash` и сразу убирать его из адресной строки (`history.replaceState`).

## Что ставится

Каталог `/opt/orbit` (переопределяется `ORBIT_INSTALL_ROOT`):

- `komodo/`: `ferretdb.compose.yaml`, `compose.env` (600), `secrets/` (пароль БД, секреты webhook и JWT, по `openssl rand`). Проект compose `komodo`.
- `orbit/`: `compose.yaml` (проект `orbit`: orbit), `data/`, `secrets/` (`wizard-code`, `bootstrap-admin`, 600; каталоги `data/` и `secrets/` принадлежат выделенному uid 10001, с которым работает контейнер Orbit; `secrets/` монтируется в Orbit на запись).
- `gatus/`: стек модуля monitoring-gatus (проект `orbit-gatus`, `run_directory` модуля `/opt/orbit/gatus`, роль `monitoring`): `compose.yaml` (Gatus и проба точки), `config/00-core.yaml` (каталог конфигурации Gatus монтируется целиком), `probe/` (Dockerfile и скрипты пробы), `.env` (600: секрет приёмника событий `ORBIT_HOOK_GATUS` и пустые цели пробы). Файлы рендерит образ Orbit (`docker run --rm --user 0:0 -e ORBIT_HOOK_GATUS <образ> node server/src/cli/render-controller-gatus.ts`), секрет приёмника создаётся в `orbit/secrets/hook-gatus` (600). Variable `MONITORING_GATUS_HOOK_GATUS` установщик не создаёт: секрет есть только в `.env` стека и в `secrets/hook-gatus`. Первый план Orbit генерирует свой секрет приёмника (шаг «секреты мониторинга»), записывает Variable и хеш в хранилище Orbit и передеплоивает стек Gatus контроллера, чтобы контейнер получил новый секрет; значение из `secrets/hook-gatus` после этого не используется. Файл `orbit/secrets/hook-gatus` после первого применённого плана Orbit больше не нужен (источник секрета теперь Variable в Komodo и хеш в Orbit); установщик его не удаляет, администратор может убрать его сам. Так же, как ingress, стек после первого входа Orbit берёт под управление (черновик контроллера получает роль `monitoring`); повторный запуск установщика при метке `gatus/.orbit-installed` файлы не рендерит. Образ пробы собирается на сервере (`pull_policy: build`), поэтому установщику нужен выход к Docker Hub и ghcr.io.
- `ingress/`: стек модуля ingress-nginx (проект `orbit-ingress`, `run_directory` модуля `/opt/orbit/ingress`): `compose.yaml`, `conf/`, `certs/<домен>/{fullchain,privkey}.pem`, `certs.sh`, `acme/`, `webroot/`. Файлы рендерит образ Orbit (`docker run --rm --user 0:0 <образ> node server/src/cli/render-controller-ingress.ts`, те же шаблоны и тот же `renderTopology`, что у Orbit), поэтому после первого входа Orbit берёт стек под управление (ТЗ 4.1): создаёт черновик топологии контроллера (сервер, роли `controller` и `ingress`, `ingress: nginx`, домены, `admin_allow_from` из мастера), а план покажет `stack.create` и запись тех же файлов без пересоздания контейнеров. Переопределение `ORBIT_INSTALL_ROOT` годится только для проверок: Orbit ждёт стек в `/opt/orbit/ingress`.

Последовательность: проверки и параметры, Docker, загрузка образа Orbit, каталоги и секреты, конфиги Komodo, Orbit и Gatus, запуск Komodo, рендер ingress образом Orbit, копирование своего сертификата, `sh ./certs.sh prepare` (самоподписанная пара на 1 день для доменов без сертификата), `docker compose -p orbit-ingress up -d`, `sh ./certs.sh reload` (`nginx -t`, перезагрузка и при ACME выпуск настоящего сертификата), запуск Orbit, рендер и запуск Gatus с пробой (сборка образа пробы). Скрипт `certs.sh` тот же, что потом использует Orbit. После `reload` вызывается строгий `sh ./certs.sh issue` (в `reload` сбой выпуска лишь предупреждение), чтобы установщик сообщил об ошибке ACME.

**Повторный запуск.** После успешной установки ingress установщик пишет метку `ingress/.orbit-installed`. Если метка есть, ingress считается принадлежащим Orbit (он добавляет сайты панели и др.): файлы не рендерятся заново (иначе сайты пропали бы), выполняется только `docker compose -p orbit-ingress up -d`. Первый запуск, прерванный до метки, повторяется целиком. Чтобы переустановить ingress с нуля, удалите метку.

**IPv6.** Если на хосте нет `/proc/net/if_inet6`, установщик передаёт рендеру `--no-ipv6` и Orbit получает `ORBIT_IPV6=0`: параметр модуля `ipv6: false` убирает `listen [::]` (черновик контроллера совпадает с файлами установщика).

Повторный запуск безопасен: секреты и выпущенный сертификат не перегенерируются (acme.sh возвращает код 2 «ещё действителен»), конфиги пересобираются, `nginx -t` перед каждой перезагрузкой. Контейнеры `orbit-nginx` и `orbit-acme` проекта `orbit` от установки M1 удаляются (имена те же), сертификат M1 не переносится: при ACME выпускается заново, со своим сертификатом копируется из `--tls-cert`.

Если порты 80/443 заняты, свой nginx не ставится: установщик показывает, какой процесс их держит, и печатает фрагмент конфигурации для Orbit и Komodo (проксирование на 127.0.0.1), который администратор применяет сам. Komodo, Orbit и Gatus при этом всё равно ставятся (Gatus ходит на 127.0.0.1 и к домену Orbit); ingress и черновик контроллера не создаются (Orbit получает пустой `ORBIT_CERT_MODE`).

Учётная запись `orbit-bootstrap` (пароль в `orbit/secrets/bootstrap-admin`) временная: это init admin Komodo, то есть суперадмин, а суперадмина Komodo нельзя ни отключить, ни удалить. Поэтому мастер Orbit переименовывает её в имя администратора, задаёт его пароль и подключает TOTP, после чего файл `bootstrap-admin` удаляется. В `komodo/compose.env` остаётся уже недействительный временный пароль (`KOMODO_INIT_ADMIN_PASSWORD`): Core по нему пользователя заново не создаёт (проверено на стенде после перезапуска Core). Регистрация в Komodo закрыта (`KOMODO_DISABLE_USER_REGISTRATION=true`).

## Отклонения от официальных установок (ТЗ 5)

Каждое помечено в шаблонах комментарием `# Orbit: <причина>`.

| Компонент | Отклонение | Причина |
| --- | --- | --- |
| Komodo | образы postgres, ferretdb, core, periphery закреплены по digest (core и periphery 2.3.4 вместо плавающего `2`) | в официальном файле у postgres и ferretdb тегов нет; безопасность по умолчанию |
| Komodo | healthcheck у postgres, `depends_on: condition: service_healthy` у ferretdb | без него Core падает при первом старте (ТЗ 16.1). Core ждёт ferretdb без условия: у образа ferretdb healthcheck не проверялся |
| Komodo | `127.0.0.1:9120:9120` вместо `9120:9120` | R3: наружу только через nginx |
| Komodo | случайные пароль БД, JWT, webhook; `KOMODO_HOST`; `KOMODO_DISABLE_USER_REGISTRATION=true`; `KOMODO_INIT_ADMIN_USERNAME=orbit-bootstrap`; первый сервер = hostname | заглушки официального файла небезопасны; Orbit входит служебной учёткой |
| nginx | `network_mode: host`, конфиг каталогом, свой `nginx.conf` (`-c /etc/nginx/orbit/nginx.conf`), образ по digest; ставится по шаблонам модуля `modules/ingress-nginx` (отклонения модуля: его README) | R3 (один ingress в host-сети); `worker_shutdown_timeout` задаётся только в main-контексте (M0, С-N-3); Orbit берёт nginx под управление как экземпляр модуля |
| Komodo, Periphery | том `/opt:/opt` (тот же путь внутри и снаружи) сверх `/etc/komodo` | стеки по официальным каталогам (`/opt/remnawave`, `/opt/orbit/ingress`): на стенде M2 запись вне `/etc/komodo` уходила внутрь контейнера Periphery, а bind-пути compose считаются на хосте (docs/m2/stand-results.md). Решение заказчика. Периферия получает чтение и запись всего `/opt` хоста |
| nginx, сайт Komodo | интерфейс Komodo только с адресов администратора, `/ws/periphery` открыт всем | адреса серверов заранее неизвестны, агент проверяется своей парой ключей; входящий 443 по адресам серверов режет UFW (ТЗ 11, M4); обход по пути проверен в M0 (С-П11-5) |
| Gatus | образ по digest тега `stable`; host-сеть и `web.address: 127.0.0.1`, порт 8081 (на контроллере 8080 занимает Orbit); каталог конфигурации `GATUS_CONFIG_PATH=/config` целиком; ставится по шаблонам модуля `modules/monitoring-gatus` (отклонения модуля: его README) | R3; однофайловый монтаж терял обновления конфигурации, а запрос Gatus к домену Orbit шёл не с адреса сервера (ТЗ 4.1, ADR 0006) |
| Gatus, проба | образ пробы (`orbit-probe`) собирается на сервере из Dockerfile модуля (`image` + `pull_policy: build`), базовые образы по digest | до публикации образов в реестре (M8); Orbit сверяет метку `orbit.probe.sha256` (CR-28 п. 7) |
| Komodo, Core | том `/etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro` (только bundle файлом: в Ubuntu `.pem` в каталоге это ссылки в `/usr/share/ca-certificates`, в контейнере битые) сверх официального compose | Core проверяет сертификат приёмника Orbit по системному хранилищу своего контейнера (стенд M5, K1): без корней хоста, в том числе частного УЦ контроллера, alerter не доставит события. Решение ADR 0006; на стенде проверено добавлением УЦ в хранилище контейнера, монтирование самого файла не проверялось; замену bundle на хосте контейнер видит после пересоздания |
| acme.sh | образ по digest, `--server letsencrypt` явно | по умолчанию у acme.sh ZeroSSL |
| Orbit | кэш проверки сессии 30 с | ТЗ 17 говорит о проверке через GET /user; без кэша каждый запрос консоли ходил бы в Komodo |
| Orbit | `KOMODO_URL: http://127.0.0.1:9120` (loopback, мимо ingress) и `KOMODO_PUBLIC_URL: https://<домен Komodo>` для агентов; `allow 127.0.0.1; allow ::1` в сайте Komodo оставлен | смена ingress контроллера (M3) не должна отрезать Orbit от Komodo; Komodo Core опубликован только на `127.0.0.1:9120`. Orbit принимает `http://` в KOMODO_URL лишь для loopback и требует KOMODO_PUBLIC_URL; на стенде не проверено |
| acme.sh | `--install-cert --ecc`, отдельный сертификат на каждый домен (`certs/<домен>/`), выпуск скриптом `certs.sh` | ключ по умолчанию ec-256 (README acme.sh, таблица keylength); код 2 у `--issue` (пропуск) не ошибка; раскладка модуля: домены добавляются независимо |
| Docker | apt-репозиторий Docker, `hold` пакетов не ставится | официальная инструкция; решение о hold за заказчиком |

## Ограничения M1 и непроверенное

- Установщик (в том числе новая схема с ingress из модуля и `/opt:/opt` в Periphery) не запускался: прогон на стенде делает оркестратор. `templates/nginx-sites.conf` остался только для фрагмента, когда порты 80/443 заняты чужим nginx.
- Не подтверждено: форма `docker exec orbit-acme acme.sh ...` и сохранение параметров `--install-cert` для продления; наличие `pg_isready` в образе postgres-documentdb; создание `orbit-bootstrap` при закрытой регистрации (installer-research.md, п. 2).
- Перезагрузка nginx после продления сертификата: суточный планировщик Orbit (`certs.sh reload-if-renewed`, ADR 0003).
- Сайт Komodo ограничен адресами администратора, агенты серверов доступа не имеют: TODO M4 (Orbit добавит адреса управляемых серверов).
- Gatus контроллера работает в host-сети, его проверки идут с адреса сервера, а сайт Orbit закрыт allow-списком администратора и серверов топологии (ТЗ 17): запрос с адреса самого сервера проходит, только если адрес контроллера задан в топологии. Базовая проверка Gatus контроллера ходит на `127.0.0.1` пробы, а не на домен. Не проверено на стенде: сертификат домена Orbit от частного УЦ для запросов Gatus к приёмнику (клиент Gatus не знает УЦ; нужна опция клиента `insecure` или корень УЦ в образе), TODO T6.
- Orbit получает `ORBIT_SECRETS_DIR=/secrets`, `ORBIT_DOMAIN`, `ORBIT_ADMIN_ALLOW` (адреса из `--admin-allow`), `ORBIT_CONTROLLER_SERVER` (имя сервера в Komodo: hostname в нижнем регистре, символы вне `a-z0-9-` заменены на `-`; то же имя в `KOMODO_FIRST_SERVER_NAME`), `ORBIT_CERT_MODE` (`acme_http01` или `custom`), `ORBIT_ACME_EMAIL`, `ORBIT_ACME_SERVER`. Каталог secrets смонтирован в Orbit на запись (T6): мастер пишет `komodo-service.json` и удаляет `wizard-code` и `bootstrap-admin`.
- Образ Orbit по умолчанию плейсхолдер: сначала `docker build -t orbit .` из корня репозитория и `--orbit-image orbit`.
- Со своим сертификатом порт 80 не слушается (00-http.conf не создаётся). Свой сертификат непубличного УЦ: корень нужно положить в системное хранилище управляемых серверов (ТЗ 10).
