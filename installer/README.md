# Установщик контроллера Orbit

Ставит на чистый сервер Ubuntu 24.04+ или Debian 13 (amd64): Docker Engine, Komodo Core 2.4.0 с FerretDB и Periphery, Orbit, Gatus с пробой каскада (модуль monitoring-gatus), ingress (nginx и acme.sh модуля ingress-nginx) и сертификат.

## Использование

```bash
curl -fsSL https://github.com/RoyMan810/Orbit/releases/latest/download/get.sh | sudo bash
```

Параметры передаются так: `... | sudo bash -s -- --orbit-domain orbit.example.com --komodo-domain komodo.example.com --acme-email admin@example.com`. Без терминала (cloud-init, автоматизация) все параметры обязательны. Предварительная версия (`rc`) ставится по адресу своего тега: `.../releases/download/v<версия>/get.sh`.

`get.sh` скачивает файлы своей версии, проверяет подпись `SHA256SUMS` (рабочим или запасным ключом) и сумму архива установщика, только потом распаковывает его во временный каталог и запускает `install.sh`. **При первой установке подпись не защищает от подмены самого `get.sh`:** кто может подменить скрипт, тот подменит и ключ внутри него. Здесь защищают только HTTPS и GitHub. Подпись полезна там, где ключ получен раньше: при обновлении из Orbit и при ручной проверке файлов.

Из клона репозитория (каталог `templates/` должен лежать рядом) образ нужно указать явно:

```bash
sudo ./installer/install.sh --orbit-image <образ>   # или --orbit-image-file <tar>
```

Выпуск релиза: [docs/release.md](../docs/release.md).

| Параметр | Значение |
| --- | --- |
| `--orbit-domain`, `--komodo-domain` | домены (A/AAAA-записи должны указывать на сервер) |
| `--acme-email` | сертификат Let's Encrypt, проверка HTTP-01 через webroot (порт 80 открыт для всех) |
| `--acme-staging` | выпуск на staging Let's Encrypt (`acme_server: letsencrypt_test`, для проверок; сертификат не доверенный) |
| `--tls-cert`, `--tls-key` | свой сертификат (fullchain PEM) и ключ вместо ACME; должен покрывать оба домена, установщик это проверяет; копируется в `ingress/certs/<домен>/` каждого домена |
| `--tls-ca` | необязательно: корень PEM непубличного УЦ; монтируется в Orbit, `NODE_EXTRA_CA_CERTS=/ca/ca.pem`, чтобы Orbit доверял Komodo. Положите корень и в системное хранилище сервера (`/usr/local/share/ca-certificates`, `update-ca-certificates`) до установки: ему доверяют Gatus и Core |
| `--orbit-image` | образ Orbit; по умолчанию образ этого релиза по digest (`orbit-image.ref` из архива), в клоне репозитория обязателен |
| `--orbit-image-file` | tar из `docker save`: после установки Docker выполняется `docker load -i`; образ берётся из `--orbit-image` или из вывода `docker load`. Для установки без реестра (`orbit-image-<версия>.tar.gz` из релиза) |

Недостающие параметры спрашиваются в терминале. В конце печатается `https://<orbit-domain>/setup#code=<код>`: код во фрагменте не попадает в access.log nginx.

## Проверка подписи релиза

Каждый релиз подписан ключом владельца. Установщик проверяет подпись перед установкой. Вы можете проверить файлы сами:

```bash
gh release download v1.0.0 -R RoyMan810/Orbit -p SHA256SUMS -p SHA256SUMS.sig
openssl pkeyutl -verify -pubin -inkey installer/keys/release.pub.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig
sha256sum -c --ignore-missing SHA256SUMS
```

Команда `openssl` должна вывести `Signature Verified Successfully`, а `sha256sum` строки с `OK`. Открытый ключ `installer/keys/release.pub.pem` возьмите из репозитория, которому вы доверяете.

**Важно.** При первой установке подпись не защищает от подмены самого установщика. `get.sh` вы получаете по HTTPS с GitHub. Тот, кто может подменить `get.sh`, подменит и ключ внутри него. Подпись полезна, когда ключ вы получили заранее: при обновлении Orbit из интерфейса и при ручной проверке файлов.

## Установка без доступа к реестру

Если сервер не может скачать образы из ghcr.io, скачайте из релиза `orbit-image-<версия>.tar.gz`, `orbit-installer-<версия>.tar.gz`, `SHA256SUMS` и `SHA256SUMS.sig`, проверьте их (команды выше), распакуйте установщик и запустите его с файлом образа:

```bash
mkdir installer && tar -xzf orbit-installer-1.0.0.tar.gz -C installer
sudo bash installer/install.sh --orbit-image-file orbit-image-1.0.0.tar.gz
```

Остальные образы (Komodo, nginx, Gatus) всё равно скачиваются из реестров.

## Что ставится

Каталог `/opt/orbit` (переопределяется `ORBIT_INSTALL_ROOT`):

- `komodo/`: `ferretdb.compose.yaml`, `compose.env` (600), `secrets/` (пароль БД, секреты webhook и JWT, по `openssl rand`). Проект compose `komodo`.
- `orbit/`: `compose.yaml` (проект `orbit`: orbit), `data/`, `secrets/` (`wizard-code`, `bootstrap-admin`, 600; каталоги `data/` и `secrets/` принадлежат выделенному uid 10001, с которым работает контейнер Orbit; `secrets/` монтируется в Orbit на запись).
- `gatus/`: стек модуля monitoring-gatus (проект `orbit-gatus`, `run_directory` модуля `/opt/orbit/gatus`, роль `monitoring`): `compose.yaml` (Gatus и проба точки), `config/00-core.yaml` (каталог конфигурации Gatus монтируется целиком), `.env` (600: секрет приёмника событий `ORBIT_HOOK_GATUS` и пустые цели пробы). Файлы рендерит образ Orbit (`docker run --rm --user 0:0 -e ORBIT_HOOK_GATUS <образ> node server/src/cli/render-controller-gatus.ts`), секрет приёмника создаётся в `orbit/secrets/hook-gatus` (600). Variable `MONITORING_GATUS_HOOK_GATUS` установщик не создаёт: секрет есть только в `.env` стека и в `secrets/hook-gatus`. Первый план Orbit генерирует свой секрет приёмника (шаг «секреты мониторинга»), записывает Variable и хеш в хранилище Orbit и передеплоивает стек Gatus контроллера, чтобы контейнер получил новый секрет; значение из `secrets/hook-gatus` после этого не используется. Файл `orbit/secrets/hook-gatus` после первого применённого плана Orbit больше не нужен (источник секрета теперь Variable в Komodo и хеш в Orbit); установщик его не удаляет, администратор может убрать его сам. Так же, как ingress, стек после первого входа Orbit берёт под управление (черновик контроллера получает роль `monitoring`); повторный запуск установщика при метке `gatus/.orbit-installed` файлы не рендерит. Образ пробы скачивается из ghcr.io по digest (`docker compose pull` до запуска стека). При сбое стек не запускается: проверьте доступ к ghcr.io и повторите установщик.
- `ingress/`: стек модуля ingress-nginx (проект `orbit-ingress`, `run_directory` модуля `/opt/orbit/ingress`): `compose.yaml`, `conf/`, `certs/<домен>/{fullchain,privkey}.pem`, `certs.sh`, `acme/`, `webroot/`. Файлы рендерит образ Orbit (`docker run --rm --user 0:0 <образ> node server/src/cli/render-controller-ingress.ts`, те же шаблоны и тот же `renderTopology`, что у Orbit), поэтому после первого входа Orbit берёт стек под управление: создаёт черновик топологии контроллера (сервер, роли `controller` и `ingress`, `ingress: nginx`, домены, `admin_allow_from` из мастера), а план покажет `stack.create` и запись тех же файлов без пересоздания контейнеров. Переопределение `ORBIT_INSTALL_ROOT` годится только для проверок: Orbit ждёт стек в `/opt/orbit/ingress`.

**Обрывы скачивания.** Образ Orbit и образы compose (Komodo, ingress, Gatus) скачиваются до 5 раз с растущей паузой; уже скачанное повторно не запрашивается. `compose.yaml` службы Orbit рендерит сам образ (`node server/src/cli/render-controller-orbit.ts`), тем же CLI его пересобирает обновление (`--from <действующий файл> --image <образ>`).

Последовательность: проверки и параметры, Docker, загрузка или скачивание образа Orbit, каталоги и секреты, конфиги Komodo, Orbit и Gatus, запуск Komodo, рендер ingress образом Orbit, копирование своего сертификата, `sh ./certs.sh prepare` (самоподписанная пара на 1 день для доменов без сертификата), `docker compose -p orbit-ingress up -d`, `sh ./certs.sh reload` (`nginx -t`, перезагрузка и при ACME выпуск настоящего сертификата), запуск Orbit, рендер и запуск Gatus с пробой (скачивание образов). Скрипт `certs.sh` тот же, что потом использует Orbit. После `reload` вызывается строгий `sh ./certs.sh issue` (в `reload` сбой выпуска лишь предупреждение), чтобы установщик сообщил об ошибке ACME.

**Повторный запуск.** После успешной установки ingress установщик пишет метку `ingress/.orbit-installed`. Если метка есть, ingress считается принадлежащим Orbit (он добавляет сайты панели и др.): файлы не рендерятся заново (иначе сайты пропали бы), выполняется только `docker compose -p orbit-ingress up -d`. Первый запуск, прерванный до метки, повторяется целиком. После полной установки пишется метка `/opt/orbit/.orbit-installed` (у старых установок её заменяет `gatus/.orbit-installed`). Если она есть, установщик не перерендеривает ни `komodo/ferretdb.compose.yaml`, ни `komodo/compose.env`, ни `orbit/compose.yaml` и не применяет параметры командной строки (в том числе `--orbit-image`): этими файлами уже управляет Orbit, перерендер вернул бы старые образы. Выполняется только `up -d`; если ingress сменён на Caddy, nginx не запускается. Чтобы переустановить с нуля, удалите метки.

**IPv6.** Если на хосте нет `/proc/net/if_inet6`, установщик передаёт рендеру `--no-ipv6` и Orbit получает `ORBIT_IPV6=0`: параметр модуля `ipv6: false` убирает `listen [::]` (черновик контроллера совпадает с файлами установщика).

Повторный запуск безопасен: секреты и выпущенный сертификат не перегенерируются (acme.sh возвращает код 2 «ещё действителен»), конфиги незавершённой установки пересобираются, `nginx -t` перед каждой перезагрузкой.

Если порты 80/443 заняты, свой nginx не ставится: установщик показывает, какой процесс их держит, и печатает фрагмент конфигурации для Orbit и Komodo (проксирование на 127.0.0.1), который администратор применяет сам. Komodo, Orbit и Gatus при этом всё равно ставятся (Gatus ходит на 127.0.0.1 и к домену Orbit); ingress и черновик контроллера не создаются (Orbit получает пустой `ORBIT_CERT_MODE`).

Учётная запись `orbit-bootstrap` (пароль в `orbit/secrets/bootstrap-admin`) временная: это init admin Komodo, то есть суперадмин, а суперадмина Komodo нельзя ни отключить, ни удалить. Поэтому мастер Orbit переименовывает её в имя администратора, задаёт его пароль и подключает TOTP, после чего файл `bootstrap-admin` удаляется. В `komodo/compose.env` остаётся уже недействительный временный пароль (`KOMODO_INIT_ADMIN_PASSWORD`): Core по нему пользователя заново не создаёт. Регистрация в Komodo закрыта (`KOMODO_DISABLE_USER_REGISTRATION=true`).

## Восстановление контроллера
Новый контроллер из бэкапа: единственная команда в терминале это установщик, остальное в интерфейсе.
1. Запустите `install.sh` как при обычной установке, **с теми же доменами Orbit и Komodo**, что были у старого контроллера (иначе агенты серверов не найдут Core). Если Orbit стартует из файла образа, `--orbit-image-file`.
2. Откройте адрес мастера из вывода установщика и выберите **«Восстановить из бэкапа»**.
3. Загрузите файл копии контроллера `<сервер>-ctl-<уровень>-<UTC>.tar.gz.age` (с диска, который вы сохранили, или скачанный из Telegram) и введите главный ключ шифрования (приватный ключ age), действовавший, когда делалась копия. Если копия пришла в Telegram частями, соберите её: `cat <файл>.tar.gz.age.part.* > <файл>.tar.gz.age`. Перед сборкой сверьте sha256 каждой части с первыми 16 знаками из подписи, после сборки полный sha256 файла с полем «архив sha256» подписи (ручная сборка подробнее в `modules/backup/README.md`).
4. Мастер расшифровывает и проверяет копию до любых изменений (контроллер ли это, есть ли дамп БД Komodo, ключи, версия Komodo совпадает с установленной), показывает план и просит отдельное подтверждение: **текущая установка будет заменена**.
5. Хост выполняет шаги отдельным юнитом systemd `orbit-restore`: удаляются тома БД установщика, возвращаются окружение и секреты Komodo, БД восстанавливается `km database restore` (вывод проверяется на ERROR и сверяется по числу записей с бэкапом), ключи Core и periphery, затем Orbit с прежним хранилищем и секретами, ingress и Gatus из копии. Страница мастера показывает ход и сама дождётся перезапуска Orbit.
6. Войдите прежней учётной записью. Итог восстановления виден на главном экране и в журнале. Серверы переподключаются сами за 1-2 минуты. Если в копии нет ключей Komodo, интерфейс покажет команду подключения для каждого сервера.

### Если восстановление прервалось
После перезагрузки сервера или остановки скрипта восстановление продолжается само: systemd снова запускает юнит `orbit-restore`. Обрыв на шагах 1-6: они повторяются с начала из той же копии, позже: готовые шаги пропускаются. После пяти запусков за 10 минут systemd прекращает попытки: `systemctl reset-failed orbit-restore && systemctl start orbit-restore`.

Скрипт на хосте (юнит `orbit-restore`, итог в мастере) при сбое на шагах 1-6 сам возвращает состояние установщика: `down -v`, прежние `compose.env` и secrets Komodo, `up -d`. Komodo заново создаёт стартового администратора `orbit-bootstrap` из `KOMODO_INIT_ADMIN_*` (как при установке), мастер снова предлагает восстановление.
- Итог «контроллер в состоянии после установки, можно повторить»: исправьте причину и повторите из мастера.
- Итог «состояние установщика вернуть не удалось»: на хосте выполните `docker compose -p komodo -f /opt/orbit/komodo/ferretdb.compose.yaml --env-file /opt/orbit/komodo/compose.env down -v` и снова `install.sh` с теми же параметрами (секреты в `/opt/orbit/*/secrets` переиспользуются), затем мастер.
- Сбой на шагах 7-9 (Orbit, ingress, Gatus): данные Komodo уже заменены, из мастера не повторить. Войдите в Orbit (если он запущен с восстановленной базой), итог виден на главном экране; иначе проверьте `journalctl -u orbit-restore` и `docker compose` в `/opt/orbit/orbit`, `/opt/orbit/ingress*`.
- «Исход неизвестен»: юнит исчез или не обновлял итог час; сверьте состояние вручную по тем же командам.

Состояние UFW хоста в копию не входит: проверьте экран «План» и примените его. Не поддерживается: восстановление на контроллер другой версии Komodo (мастер откажет и назовёт обе версии).

## Обновление контроллера

Экран «Обновления», раздел «Контроллер». Перед любым шагом снимается копия контроллера (`pre_update`, scope `ctl`). Без успешной копии обновление не начинается. Затем открывается окно обслуживания (`update_window_minutes`, по умолчанию 30 минут), и план подтверждается отдельно (шаг опасный: Orbit перезапускается).

**Что обновляется и как:**

| Компонент | Как обновляется | Откат при сбое |
| --- | --- | --- |
| Komodo Core и periphery контроллера | новый compose (образы по digest из `installer/compat.yaml`), `pull`, `up -d`; прежний compose сохраняется рядом как `.prev`. Дамп БД Komodo (`km database backup`) и копия ключей делаются перед шагом | возврат прежнего compose; если Core уже изменил БД, а при смене minor (2.3 → 2.4) всегда, восстанавливаются дамп и ключи. Проверка: Core отвечает, `core` и `periphery` running, healthy и не перезапускались 15 с |
| Orbit | из подписанного релиза (образ по digest, проверка подписи и сумм, новая версия не ниже текущей) или файлом `docker save` на экране «Обновления» (`docker load`, сверка ID и тега; плавающий `latest` отвергается). Файл без подписи принимается только после отдельного опасного подтверждения | прежний compose и снимок `orbit.db` возвращаются, Orbit поднимается снова |
| Gatus и ingress контроллера | скриптом обновления не обновляются. Их образы закреплены в `images.lock` модулей и меняются обычным планом при релизе Orbit | обычный план |
| Образ бэкапа | задаёт релиз Orbit (digest в `modules/backup/images.lock`), скачивает обычный план | обычный план |

Скрипт `server/src/updates/controller-upgrade.sh` работает отдельным юнитом `orbit-upgrade.service` на хосте, поэтому переживает перезапуск Core и Orbit. Если скрипт убит или сервер перезагрузился, systemd запускает его снова, и он продолжает с места обрыва: доводит обновление до конца или откатывает его по сохранённым снимкам. Юнит остаётся на хосте и без начатого обновления не запускается. Шаги: `dump`, `komodo`, `orbit`. Итог пишется в `result.json`, Orbit читает его после старта и сообщает в Telegram. Сбой шага возвращает прежний compose только этого шага; уже успешные шаги остаются. Повтор безопасен: уже обновлённый шаг только проверяется. Если итога нет больше часа, исход считается неизвестным, а Orbit не делает откат сам.

Версия Komodo должна быть проверена в `installer/compat.yaml` (сейчас 2.4.0). Непроверенная версия ставится только явным подтверждением.

### Ручной откат Komodo

Нужен, только если Orbit сообщил, что откат не удался, и назвал каталог `/opt/orbit/komodo-dump-<время>`. В нём дамп БД (`km-dump`) и прежние ключи (`km-keys`) открытым текстом: после отката удалите каталог. Команды выполняются на контроллере от root:

```bash
DUMP=/opt/orbit/komodo-dump-<время>
CLI=ghcr.io/moghtech/komodo-cli:2.3.4   # версия Komodo до обновления
cd /opt/orbit/komodo
kc() { docker compose -p komodo -f ferretdb.compose.yaml --env-file compose.env "$@"; }
grep image: ferretdb.compose.yaml       # у core и periphery должна стоять прежняя версия

kc down
docker volume rm -f komodo_postgres-data komodo_ferretdb-state
kc up -d --wait postgres ferretdb
docker run --rm --network komodo_default \
  --env-file <(sed -nE 's/^KOMODO_DATABASE_(USERNAME|PASSWORD)=/KOMODO_CLI_DATABASE_TARGET_\1=/p' compose.env) \
  -e KOMODO_CLI_DATABASE_TARGET_ADDRESS=ferretdb:27017 -e KOMODO_CLI_DATABASE_TARGET_DB_NAME=komodo \
  -v "$DUMP/km-dump:/backups:ro" "$CLI" km database restore -y
```

Числа `Restored` должны совпасть с `Backed up` в `$DUMP/km-backup.log`. Если том не удаляется, посмотрите, какой контейнер его держит: `docker ps -a --filter volume=komodo_postgres-data`. Затем верните ключи и запустите Komodo:

```bash
kc create core periphery
docker cp "$DUMP/km-keys/." "$(kc ps -aq core):/config/keys"
rm -f /etc/komodo/keys/core.pq
kc up -d
```

**Periphery серверов** обновляется отдельной кнопкой после успеха контроллера: по одному серверу, в терминале Komodo выполняется официальный скрипт `setup-periphery.py` нужной версии. Скрипт качается с `raw.githubusercontent.com`, поэтому серверу нужен к нему доступ. Версию Core контроллер получает от Komodo, а версии релизов проверяются через GitHub, так что контроллеру нужен доступ к GitHub. Серверы в состоянии не `Ok` пропускаются с предупреждением. Обрыв терминала при перезапуске periphery ожидается, успех определяется по версии сервера после переподключения. Эта команда не проверена.

## Отклонения от официальных установок

Каждое помечено в шаблонах комментарием `# Orbit: <причина>`.

| Компонент | Отклонение | Причина |
| --- | --- | --- |
| Komodo | образы postgres, ferretdb, core, periphery закреплены по digest (core и periphery 2.4.0 вместо плавающего `2`) | в официальном файле у postgres и ferretdb тегов нет; безопасность по умолчанию |
| Komodo | healthcheck у postgres, `depends_on: condition: service_healthy` у ferretdb | без него Core падает при первом старте. Core ждёт ferretdb без условия: у образа ferretdb healthcheck не проверялся |
| Komodo | `127.0.0.1:9120:9120` вместо `9120:9120` | наружу только через nginx |
| Komodo | случайные пароль БД, JWT, webhook; `KOMODO_HOST`; `KOMODO_DISABLE_USER_REGISTRATION=true`; `KOMODO_INIT_ADMIN_USERNAME=orbit-bootstrap`; первый сервер = hostname | заглушки официального файла небезопасны; Orbit входит служебной учёткой |
| nginx | `network_mode: host`, конфиг каталогом, свой `nginx.conf` (`-c /etc/nginx/orbit/nginx.conf`), образ по digest; ставится по шаблонам модуля `modules/ingress-nginx` (отклонения модуля: его README) | на сервере один ingress в host-сети; `worker_shutdown_timeout` задаётся только в main-контексте; Orbit берёт nginx под управление как экземпляр модуля |
| Komodo, Periphery | том `/opt:/opt` (тот же путь внутри и снаружи) сверх `/etc/komodo` | стеки по официальным каталогам (`/opt/remnawave`, `/opt/orbit/ingress`): без этого запись вне `/etc/komodo` уходит внутрь контейнера Periphery, а bind-пути compose считаются на хосте. Periphery получает чтение и запись всего `/opt` хоста |
| nginx, сайт Komodo | интерфейс Komodo снаружи закрыт (пока в Orbit не задан список адресов администратора), `/ws/periphery` открыт всем | адреса серверов заранее неизвестны, агент проверяется своей парой ключей; входящий 443 по адресам серверов режет UFW |
| Gatus | образ по digest тега `stable`; host-сеть и `web.address: 127.0.0.1`, порт 8081 (на контроллере 8080 занимает Orbit); каталог конфигурации `GATUS_CONFIG_PATH=/config` целиком; ставится по шаблонам модуля `modules/monitoring-gatus` (отклонения модуля: его README) | веб не открыт наружу; однофайловый монтаж теряет обновления конфигурации, а из bridge-сети запрос Gatus к домену Orbit идёт не с адреса сервера |
| Gatus, проба | образ пробы `ghcr.io/royman810/orbit-probe` по digest, собран Orbit из Dockerfile модуля (базовые образы по digest) | готового образа пробы нет; Orbit сверяет исходники с тегом образа (`.github/check-images.ts`) |
| Komodo, Core | том `/etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro` (только bundle файлом: в Ubuntu `.pem` в каталоге это ссылки в `/usr/share/ca-certificates`, в контейнере битые) сверх официального compose | Core проверяет сертификат приёмника Orbit по системному хранилищу своего контейнера: без корней хоста, в том числе частного УЦ контроллера, alerter не доставит события. Не проверено монтирование самого файла (проверено добавлением УЦ в хранилище контейнера); замену bundle на хосте контейнер видит после пересоздания |
| acme.sh | образ по digest, `--server letsencrypt` явно | по умолчанию у acme.sh ZeroSSL |
| Orbit | кэш проверки сессии 30 с | сессия проверяется через GET /user; без кэша каждый запрос консоли ходил бы в Komodo |
| Orbit | `KOMODO_URL: http://127.0.0.1:9120` (loopback, мимо ingress) и `KOMODO_PUBLIC_URL: https://<домен Komodo>` для агентов; `allow 127.0.0.1; allow ::1` в сайте Komodo оставлен | смена ingress контроллера не должна отрезать Orbit от Komodo; Komodo Core опубликован только на `127.0.0.1:9120`. Orbit принимает `http://` в KOMODO_URL лишь для loopback и требует KOMODO_PUBLIC_URL; не проверено |
| acme.sh | `--install-cert --ecc`, отдельный сертификат на каждый домен (`certs/<домен>/`), выпуск скриптом `certs.sh` | ключ по умолчанию ec-256 (README acme.sh, таблица keylength); код 2 у `--issue` (пропуск) не ошибка; раскладка модуля: домены добавляются независимо |
| Docker | apt-репозиторий Docker, `hold` пакетов не ставится | официальная инструкция |

## Ограничения и непроверенное

- Установка по `get.sh` из опубликованного релиза проверена на Ubuntu 24.04, Ubuntu 26.04 и Debian 13. `templates/nginx-sites.conf` остался только для фрагмента, когда порты 80/443 заняты чужим nginx.
- Не проверено: форма `docker exec orbit-acme acme.sh ...` и сохранение параметров `--install-cert` для продления; наличие `pg_isready` в образе postgres-documentdb.
- Перезагрузка nginx после продления сертификата: суточный планировщик Orbit (`certs.sh reload-if-renewed`).
- Сайт Orbit открыт с любого адреса (вход по паролю и коду 2FA). Сайт Komodo снаружи закрыт, кроме `/ws/periphery` (агенты подключаются с любых адресов, см. таблицу «Отклонения»). Список адресов администратора задаётся в Orbit на экране «Топология».
- Gatus контроллера работает в host-сети, его проверки идут с адреса сервера, а если задан список адресов администратора, сайт Orbit закрыт им и серверами топологии: тогда запрос с адреса самого сервера проходит, только если адрес контроллера задан в топологии. Базовая проверка Gatus контроллера ходит на `127.0.0.1` пробы, а не на домен. Не проверено: сертификат домена Orbit от частного УЦ для запросов Gatus к приёмнику (клиент Gatus не знает УЦ; нужна опция клиента `insecure` или корень УЦ в образе).
- Orbit получает `ORBIT_SECRETS_DIR=/secrets`, `ORBIT_DOMAIN`, `ORBIT_CONTROLLER_SERVER` (имя сервера в Komodo: hostname в нижнем регистре, символы вне `a-z0-9-` заменены на `-`; то же имя в `KOMODO_FIRST_SERVER_NAME`), `ORBIT_CERT_MODE` (`acme_http01` или `custom`), `ORBIT_ACME_EMAIL`, `ORBIT_ACME_SERVER`. Каталог secrets смонтирован в Orbit на запись: мастер пишет `komodo-service.json` и удаляет `wizard-code` и `bootstrap-admin`.
- В клоне репозитория образ Orbit задаётся явно: сначала `docker build -t orbit .` из корня репозитория, затем `--orbit-image orbit` (или `--orbit-image-file` с tar из `docker save`). В архиве релиза образ берётся из `orbit-image.ref`.
- Со своим сертификатом порт 80 не слушается (00-http.conf не создаётся). Свой сертификат непубличного УЦ: корень нужно положить в системное хранилище управляемых серверов.
