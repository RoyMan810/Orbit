# Сводный план проверок на стенде (М0)

Источник: только разделы «Что проверить на стенде», выводы «не подтверждено/частично» и «Запасной вариант» в docs/m0/П1.md … П12.md. Новых проверок нет. ТЗ не читалось. ID `С-П<N>-<k>` = пункт k списка «Что проверить на стенде» отчёта П<N>. Если отчёт не называет ожидаемый результат, так и написано. «Решает» = какой вариант ТЗ выбираем (запасной вариант взят из отчёта, таблица 21.1).

## 1. Требования к стенду

### 1.1. VM

**Платформа (решение заказчика, 09.12.2026): VirtualBox** на рабочей машине заказчика (Ryzen 5 5600, 12 потоков, 32 ГБ RAM). Все VM вместе требуют около 12 vCPU и 19 ГБ RAM, поэтому main урезается до 6 ГБ, а `deb` включается только в фазе G. На хосте активен Hyper-V (`HypervisorPresent: True`), поэтому VirtualBox работает поверх него: VM медленнее, а маскирование CPUID может не действовать (см. «ctl без AVX»).

Все Ubuntu 24.04 amd64. Размеры, кроме ctl, в отчётах не указаны: это предложение, не требование из отчётов. Для ctl «2 vCPU / 4 ГБ» названо в П7 как допущение ТЗ, до стенда не подтверждённое. Замер ресурсов Core + FerretDB + Postgres входит в проверки (С-П7-9).

| VM | Роль | CPU / RAM / диск (предложение) | Что ставим |
|---|---|---|---|
| ctl | Komodo Core 2.3.4 + FerretDB + Postgres-DocumentDB, Gatus 5.38.0, Caddy, Orbit-прототип (приёмник webhook) | 2 vCPU / 4 ГБ / 40 ГБ; **без AVX** | Docker 28 |
| main | Remnawave panel 3.4.11, Subscription Page, Bedolaga бот 5.3.0 + кабинет 1.83.0 (+ postgres:18-alpine, redis:7-alpine) | 4 vCPU / 6 ГБ / 60 ГБ | Docker 28, Periphery |
| node1 | нода Remnawave, вход каскада | 2 vCPU / 2 ГБ / 20 ГБ | Docker 28, Periphery |
| node2 | нода Remnawave, выход каскада; позже П9 (Ubuntu, Docker 28 затем 29) | 2 vCPU / 2 ГБ / 20 ГБ | Docker 28, Periphery |
| mon | вторая точка наблюдения, проба (Xray-core, CR-2); внешний хост для проверки портов в П9 | 1 vCPU / 1 ГБ / 10 ГБ | Docker 28, Periphery |
| deb (временная, только П9-9) | Debian 13 | 1 vCPU / 1-2 ГБ / 10 ГБ | Docker 28 |

Debian 13 (П9): лучше отдельная временная VM `deb` (шестая). Если шестой нельзя, переустановить на Debian 13 одну из VM после всех остальных проверок, лучше mon. Тогда внешний хост для проверок портов в П9 понадобится другой (отчёт требует «внешний хост для проверки портов»).

**ctl без AVX** (П7, раздел «Что проверить на стенде», п. 1-2):
- VirtualBox (основной вариант стенда), при выключенной VM:
  `VBoxManage setextradata ctl VBoxInternal/CPUM/IsaExts/AVX 0` и `VBoxManage setextradata ctl VBoxInternal/CPUM/IsaExts/AVX2 0`. Для контрольного прогона с AVX удалить эти ключи (`setextradata ctl <ключ>` без значения). Действует ли маскирование поверх Hyper-V, не подтверждено. Если в госте AVX остаётся виден, есть два пути: отключить Hyper-V (`bcdedit /set hypervisorlaunchtype off`, перезагрузка; WSL2 и Docker Desktop перестанут работать) или вынести ctl на VPS с CPU без AVX.
- QEMU/KVM (если стенд будет не в VirtualBox): `-cpu qemu64` (без AVX) или `-cpu Nehalem` (x86-64-v2, без AVX); для сравнения `-cpu Haswell`. libvirt: `<cpu mode='custom'><model>Nehalem</model></cpu>`. Proxmox: тип процессора `kvm64`. Не использовать `host` / `host-passthrough`.
- Проверка внутри VM: `grep -o -w -E 'avx|avx2' /proc/cpuinfo | sort -u` (пусто = нет AVX); `lscpu | grep -i flags`.
- Для контрольного прогона нужна возможность вернуть AVX у ctl (перезапуск VM) или вторая VM с AVX.

### 1.2. Сеть

Стенд в VirtualBox стоит за NAT, публичных адресов у VM нет. У каждой VM два адаптера:

| Адаптер | Режим VirtualBox | Зачем |
|---|---|---|
| 1 | NAT Network `orbit-lab` (например, 10.10.0.0/24), DHCP выключен, адреса статические; IPv6 включён (`VBoxManage natnetwork modify --netname orbit-lab --ipv6 on`) | Связь VM между собой по IPv4 и IPv6, исходящий интернет |
| 2 | Host-only (например, 192.168.56.0/24) | SSH оркестратора с хоста заказчика на все VM |

- Внутри `orbit-lab` открыты все порты между VM, поэтому «внешняя» проверка портов делается с mon. Это закрывает П9-3, П9-5 и проверки UFW для IPv4 и IPv6 внутри стенда.
- Порты, которые используют проверки (внутри `orbit-lab`):
  - ctl: 443/tcp (Caddy: UI Komodo, `/ws/periphery`, приёмники событий Orbit).
  - main: 443/tcp (панель, Subscription Page, `/api/*` кабинета).
  - node1, node2: порты inbound из профиля (VLESS TCP+REALITY, VLESS XHTTP, Hysteria 2 по UDP) и порт управления ноды (`NODE_PORT`, значение в П3 не подтверждено).
  - Все VM: SSH (порт брать из `sshd -T`, не считать, что это 22). Порт 8120 Periphery нужен только в запасном режиме П11, где агент принимает входящие подключения.
- Исходящие через NAT: GitHub, ghcr.io (с его token endpoint), Docker Hub, api.telegram.org. Бэкапы в Telegram (П8-7) и уведомления работают, потому что это исходящие запросы.
- Агенты Periphery подключаются к Core сами (исходящий WebSocket на 443), поэтому входящие порты на серверах для Komodo не нужны.
- IPv6 в интернет зависит от провайдера заказчика и для проверок не нужен.

**Что в VirtualBox не проверить** (нужен публичный адрес):

| Проверка | Почему | Как закрываем |
|---|---|---|
| С-П5-1 (путь Telegram-webhook бота) | Telegram шлёт webhook только на публичный HTTPS с доверенным сертификатом | На стенде бот работает в режиме polling. С-П5-1 помечается «не проверено» и переносится на приёмку A3 (или на один тестовый VPS, если заказчик его даст) |
| Выпуск сертификатов Let's Encrypt через Caddy | Нужен входящий 80/443 из интернета | На стенде `tls internal` (собственный CA Caddy). Корневой сертификат Caddy ставится в доверенные на всех VM. Выпуск LE проверяется при приёмке A3 |

Новая проверка из-за `tls internal`: **С-СТ-1** (ctl, все VM). Periphery подключается к `wss://komodo.lab.internal/ws/periphery`, когда сертификат выпущен внутренним CA Caddy, а корневой сертификат добавлен в системное хранилище VM. Ожидаемый результат не указан в отчётах. Если агент не доверяет системному хранилищу, документируем это как ограничение стенда.

### 1.3. DNS

Публичная зона не нужна. Имена в зоне `lab.internal` (`.internal` зарезервирован для частных сетей) прописываются в `/etc/hosts` на каждой VM и на хосте заказчика, с IPv4 и IPv6 из `orbit-lab`. Имена предложены оркестратором, привязка к отчётам косвенная.

| Имя | Куда | Зачем |
|---|---|---|
| `komodo.lab.internal` | ctl | Core UI/API, `/ws/periphery` (П11), приёмник alerter (П10), TLS Caddy (`tls internal`) |
| `panel.lab.internal` | main | панель Remnawave, `/api/sub/*`, `SUB_PUBLIC_DOMAIN` (П3) |
| `sub.lab.internal` | main | Subscription Page (П3-10) |
| `bot.lab.internal` | main | `/api/*` кабинета (П5-6); webhook бота на стенде не используется, бот в режиме polling |
| `n1.lab.internal`, `n2.lab.internal` | node1, node2 | адреса нод в `POST /api/nodes` |

Docker-контейнерам, которым нужны эти имена (например, бот ходит в панель), они передаются через `extra_hosts` в compose стенда.

### 1.4. Telegram

- Тестовый бот (токен из BotFather), закрытый чат (id) и Telegram-ID администратора для `ADMIN_IDS`. Нужны для П5-1 (webhook, `getWebhookInfo`, секретный токен) и П8-7 (отправка частей по 45 МБ, лимит 50 МБ, `getFile`).
- Тот же бот или отдельный для Bedolaga: решает заказчик.

### 1.5. Версии ПО

| Что | Версия | Откуда |
|---|---|---|
| Komodo Core, Periphery, `komodo-cli` | 2.3.4 | П1, П7 |
| Клиент `komodo_client` (npm) | 2.3.2 (опережения нет, сверить с Core: С-П1-7) | П1 |
| FerretDB / DocumentDB | `ghcr.io/ferretdb/postgres-documentdb:17-0.107.0-ferretdb-2.7.0`, `ghcr.io/ferretdb/ferretdb:2.7.0` (тег FerretDB выведен из имени тега, проверить `docker pull`) | П7 |
| Remnawave panel (backend) | 3.4.11; контракт `@remnawave/backend-contract` 3.4.21 (новее панели, соответствие не проверено) | П3, П12 |
| Remnawave node | 3.4.6 (latest на 2026-12-09 по П12; П3 версию ноды не фиксировал, снять на стенде) | П12 |
| Subscription Page | 8.0.1 (по П12; снять на стенде) | П12 |
| Bedolaga бот / кабинет | 5.3.0 / 1.83.0 (`ghcr.io/bedolaga-dev/...`); postgres:18-alpine, redis:7-alpine | П5 |
| Gatus | v5.38.0 (образ по digest) | П4 |
| sing-box | `ghcr.io/sagernet/sing-box:v1.14.8`; Xray-core v26.11.9 только если нужен запасной вариант | П6 |
| offen/docker-volume-backup | v2.51.0 | П8 |
| age | CLI v1.4.0 (встроено `filippo.io/age v1.3.2`) | П8 |
| Docker Engine | 28 на всех; 29 (nftables, экспериментально) на VM П9 | П9 |
| ufw | 0.36.2 (Ubuntu 24.04 версию сверить, Debian 13: 0.36.2-9) | П9 |
| Caddy | не указана в отчётах: взять актуальную стабильную и записать | П11 |

### 1.6. Фактический стенд (собран 13.12.2026)

Собран оркестратором через VBoxManage (VirtualBox 7.2.22, `D:\VirtualBox`). VM лежат в `D:\VirtualBox_VM\orbit-lab\` в группе `/orbit-lab`; диск ctl лежит отдельно, в `D:\VirtualBox_VM\orbit-ctl\`. Система: Ubuntu 24.04.5 Server (образ сверен по SHA256), пользователь `orbit`. Вход только по ключу `~/.ssh/orbit_lab_ed25519` на хосте, пароль sudo в `~/.ssh/orbit_lab_password`. Оба файла вне репозитория.

| VM | vCPU / RAM | orbit-lab (статический) | host-only (статический) | AVX |
|---|---|---|---|---|
| orbit-ctl | 2 / 4 ГБ | 10.10.0.10 | 192.168.56.10 | скрыт (`grep -c avx` = 0, SSE4.2 есть) |
| orbit-main | 4 / 6 ГБ | 10.10.0.11 | 192.168.56.11 | есть |
| orbit-node1 | 2 / 2 ГБ | 10.10.0.21 | 192.168.56.21 | есть |
| orbit-node2 | 2 / 2 ГБ | 10.10.0.22 | 192.168.56.22 | есть |
| orbit-mon | 1 / 1 ГБ | 10.10.0.30 | 192.168.56.30 | есть |

- IPv6 в `orbit-lab`: префикс fd17:625c:f037:2::/64, адреса по SLAAC из MAC (MAC `0800271000<NN>`, где NN равно последнему октету).
- Статические адреса задаются в `/etc/netplan/60-orbit-lab.yaml`. DHCP остаётся на enp0s3 ради DNS и маршрута, поэтому у VM есть второй, динамический адрес 10.10.0.3–.7. DHCP VirtualBox в host-only сети закреплённые за MAC адреса не соблюдал, поэтому на enp0s8 DHCP выключен.
- Связь проверена: ping между всеми VM в `orbit-lab` в обе стороны, IPv6 (ctl → node2), исходящий HTTPS до archive.ubuntu.com.
- Снимки: у ctl `clean-os` (с него клонированы остальные VM); у всех `lab-base` (состояние перед фазой A).
- Debian 13 (`deb`) ещё не создана, её создадим перед фазой G.

Чего не повторять при пересборке:
- Зеркало `nl.archive.ubuntu.com`, которое выбрал установщик, отдавало неполные индексы, и openssh-server не ставился. Теперь везде `archive.ubuntu.com`.
- Автоустановка VirtualBox не ставит openssh-server, его нужно доставлять отдельно.
- У клонов нужно менять machine-id и ключи хоста, иначе DHCP выдаёт им адрес оригинала.
- Live-снимок даёт клоны в состоянии Saved: перед настройкой клона нужен `discardstate`.
- Если закрыть окно VM в GUI VirtualBox, VM сохраняется или выключается. Запускать нужно без интерфейса.
- На хосте DNS отдаёт 198.18.0.2. Похоже на fake-ip DNS локального прокси или VPN (не проверено). Это может влиять на проверки каскада и пробы.

## 2. Порядок развёртывания (один проход)

0. Заказчик ставит VirtualBox, создаёт NAT Network `orbit-lab` и host-only сеть, VM, тестового бота; ctl без AVX (п. 1.1). Оркестратор прописывает `/etc/hosts` (п. 1.3). Снимки всех VM «чистая ОС».
1. Все VM: Ubuntu 24.04, Docker 28, SSH. Записать версии (`docker info`, `ufw --version`).
2. **Ворота ctl:** поднять официальный `ferretdb.compose.yaml` с зафиксированными тегами на ctl без AVX (П7-1…4). Не прошло: дальше Core ставим на MongoDB с AVX (запасной вариант П7), остальной стенд идёт без изменений.
3. ctl: Caddy перед Core на 443 (П11); создать админа Komodo, включить `local_auth`; создать onboarding key.
4. main, node1, node2, mon: Periphery командой `setup-periphery.py` с onboarding key (С-П11-1).
5. ctl: Komodo API, вход, alerter, права (П1-3…7, П2, П10).
6. main: панель Remnawave 3.4.11, затем админ и токен API (П3), Subscription Page, затем стек Bedolaga (П5). Параллельно П12.
7. node1, node2: ноды Remnawave, профиль с inbound VLESS TCP+REALITY, VLESS XHTTP (для проверки), Hysteria 2; каскад node1→node2; пользователь monitor (П3).
8. mon: проба Xray-core по подписке monitor (П6, CR-2); sing-box только если Hysteria 2 в Xray не заработает.
9. main: «принятие» работающего compose-проекта (П1-1, П1-2); бэкап (П8).
10. ctl: Gatus с приёмником webhook (П4); Orbit-заглушка принимает alerter Komodo и Gatus.
11. Опасная фаза в конце, со снимками: бэкап/восстановление Core (П7-5…8), П9 (UFW, Docker 29, Debian 13).

## 3. Таблица проверок

### Фаза A. ctl: ворота без AVX (П7)

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П7-1 | П7-2: VM без AVX | ctl | CPU `qemu64`/`Nehalem`/`kvm64`, не `host` | VM стартует | подготовка |
| С-П7-2 | П7-2: нет AVX | ctl | `grep -o -w -E 'avx\|avx2' /proc/cpuinfo \| sort -u`; `lscpu \| grep -i flags` | пусто | подготовка |
| С-П7-3 | П7-2: FerretDB/DocumentDB без AVX | ctl | официальный `ferretdb.compose.yaml` с тегами, `docker compose up -d`; `docker compose logs postgres ferretdb core \| grep -i -E 'illegal\|SIGILL\|signal 4\|exited'`; `docker compose ps`; вход в UI, создать сервер и стек; контрольный запуск с `-cpu Haswell` | не указан в отчёте; нет illegal instruction = подтверждено | подтверждено: ТЗ 4.1/18 «без AVX поддерживается». Нет: MongoDB на AVX (требование AVX в документации) |
| С-П7-4 | П7-2: контроль MongoDB | ctl | `docker run --rm mongo:8` | illegal instruction / exit 132 | подтверждает, что стенд без AVX настоящий |
| С-П7-9 | П7-5: ресурсы Core + FerretDB + Postgres | ctl | замер RAM/CPU в простое и под нагрузкой; в отчёте «для 10 серверов», на стенде 4 агента, экстраполяция | не указан | 2 vCPU/4 ГБ из ТЗ остаётся допущением или уточняется |

### Фаза B. ctl + агенты: один домен за Caddy (П11)

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П11-1 | П11-2: Periphery через `https://domain:443` | ctl, main, node1, node2, mon | onboarding key; `curl -sSL https://raw.githubusercontent.com/moghtech/komodo/main/scripts/setup-periphery.py \| python3 - --core-address="https://<core>" --connect-as="$(hostname)" --onboarding-key="O-..."`; в логах Caddy `/ws/periphery` | агенты на связи | подтверждено: отдельный порт не нужен. Нет: отдельный порт агентов или inbound-режим (8120, `allowed_ips`) |
| С-П11-2 | П11-2: UI и агент на одном `reverse_proxy` | ctl | `/ws/update`, `/ws/terminal` и Periphery без `header_up` | не указан | то же |
| С-П11-3 | П11-2: нужен ли `header_up Host` при Core в Docker-сети | ctl | Caddy с/без `header_up Host` | не указан | текст в ТЗ |
| С-П11-4 | П11-2: `caddy reload` | ctl | reload при подключённых агентах; с `stream_close_delay` и без | разрыв и переподключение, время замерить | рекомендация `stream_close_delay` |
| С-П11-5 | П11-2: защита UI (basic auth / forward auth) | ctl | включить на UI, `/ws/periphery` в обход | агент подключается | иначе: отдельный адрес/порт для агентов |
| С-П11-6 | П11-2: порт и адрес Core по умолчанию, `host` в конфиге Core | ctl | сверить (9120 в отчёте не подтверждён) | не указан | конфиг Caddy в ТЗ |
| С-П11-7 | П11-2: повторный вход без onboarding key | любая | перезапуск Periphery | переподключается | текст ТЗ |

### Фаза C. ctl, main: Komodo API, вход, alerter (П1, П2, П10)

Нужны админ Komodo, service user с ограниченными правами, `local_auth` включён.

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П1-3 | П1-3: команды с выводом | ctl→main | `execute_server_terminal` с `init: bash`: вывод построчно, код выхода (`onFinish`), вывод >1 MiB, нужные права на Server | не указан | подтверждено: опираться на терминал. Нет: стек-обёртка / Action / `RunStackService` |
| С-П1-4 | П1-4: минимальные права service user | ctl | что требуют `CreateStack`, `UpdateStack`, `DeployStack`, терминал; ответ при нехватке прав | не указан | набор прав в ТЗ |
| С-П1-5 | П1-4: секреты `[[NAME]]` | ctl, main | значение с флагом secret: в логах деплоя, в `docker compose config`, в Update-записях, в API для не-админа | не указан | подтверждено: синтаксис в ТЗ; нет: ограничения на секреты |
| С-П1-6 | П1-5: ResourceSync | ctl | `delete=false` и `delete=true` на каталоге с «необъявленным» ресурсом; `file_contents` не использовать | без флага ресурс остаётся | `delete=false`, files_on_host/git |
| С-П1-7 | П1-1: версии клиента и Core | ctl | клиент `komodo_client` 2.3.2 против Core 2.3.4 | не указан | закрепление пары версий |
| С-П2-1 | П2-1: `POST /auth/login/LoginLocalUser` без 2FA | ctl | точный путь и тело | `{jwt}` | подтверждено; нет: общий OIDC или вход одного админа с TOTP |
| С-П2-2 | П2-2: TOTP | ctl | ответ `{"type":"Totp","data":{}}`; `CompleteTotpLogin` {code}; какой cookie вернулся и достаточно ли передавать его из серверного кода | не указан | подтверждено: TOTP поддерживаем. Нет: запасной вариант П2 |
| С-П2-3 | П2-2: passkey на другом origin | ctl | challenge с origin Orbit; `CompletePasskeyLogin` | не указан (в отчёте «скорее всего нельзя») | passkeys не заявлять |
| С-П2-4 | П2-3,4: `GET /user` и запросы от имени пользователя | ctl | `GET /user` с `Authorization: Bearer`; `/read/...`; отключённый пользователь | не указан | подтверждено ТЗ 4.3 |
| С-П2-5 | П2-4: срок JWT | ctl | `jwt_ttl`; перезапуск Core без `jwt_secret` | в отчёте: по умолчанию 1 день, токены сбрасываются при рестарте | повторный вход, задать `jwt_secret` |
| С-П2-6 | П2-1: лимит попыток | ctl | логины с одного IP (Orbit) | в отчёте: 5 за 15 с на IP | учёт X-Forwarded-For/доверенного прокси |
| С-П2-7 | П2-5: OIDC | ctl | `external_skip_2fa`; нужен ли обмен `/auth/token`. Нужен OIDC-провайдер, в отчёте не уточнён, по желанию заказчика | не указан | запасной вариант (общий IdP) |
| С-П10-1 | П10-1,2: тела alerter | ctl | приёмник-заглушка; события `Test`, `ServerUnreachable` (остановить Periphery), `ServerCpu/Mem/Disk` (снизить пороги), `StackStateChange`, `ContainerStateChange` (убить контейнер в стеке), с `resolved:true`; форма `target`; отдельны ли события контейнеров в стеке | не указан | подтверждено: Custom alerter. Нет событий контейнеров в стеках: опрос Komodo read-API |
| С-П10-3 | П10-3: гистерезис закрытия | ctl | `should_close_alert`, время открытия (минимум два цикла) | не указан | числа в ТЗ 12.1 |
| С-П10-4 | П10-4: секрет в URL alerter | ctl | подстановка `[[SECRET]]` в URL; утечка в UI/логах | не указан | защита приёмника |
| С-П10-5 | П10-5: приёмник недоступен | ctl | остановить приёмник | повтор или потеря: не указан | опрос в Orbit как страховка |
| С-П10-6 | П10-6: окна обслуживания | ctl | `maintenance_windows`: подавляется ли resolved | не указан | поведение при обслуживании |

### Фаза D. main: Remnawave и Bedolaga (П3, П5, П12)

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П3-1 | П3-1: выпуск API-токена | main | `POST /api/auth/login`, затем `POST /api/tokens/` (`name`, `expiresInDays`, `scopes`); тот же вызов API-токеном | JWT админа проходит, API-токен получает 403 | подтверждено: автовыпуск через логин админа. Нет: ручной ввод токена |
| С-П3-2 | П3-1: scopes для Orbit | main | `GET /api/tokens/scopes`; набор для nodes, keygen, config-profiles, users, subscriptions | не указан | минимальные scopes |
| С-П3-3 | П3-1: «защищённая панель» | main | `/api/*` и `/api/sub/*` через прокси | не указан | конфигурация ingress |
| С-П3-4 | П3-3: inbound | main, node1 | `GET /api/config-profiles/` и `/inbounds`: `type`, `network`, `port`, `rawInbound` для VLESS (TCP, XHTTP, Reality) и Hysteria 2; есть ли признак UDP | не указан | подтверждено: порты и протокол из API. Нет: ручной ввод портов/протоколов |
| С-П3-5 | П3-2: `GET /api/keygen/` | main | форма `secretKey`; меняется ли при повторе; нет ли `caKey`/`clientKey` в ответе | не указан | порядок «ключ, нода»; ручной ввод SECRET_KEY при провале |
| С-П3-6 | П3-2,7: `POST /api/nodes/` | main, node1, node2 | минимальное тело; `port` по умолчанию; время до `isConnected`; неверный ключ | не указан | ожидание connected; иначе «не проверено» |
| С-П3-7 | П3-4: пользователь monitor | main | `POST /api/users/`: макс. `expireAt`; `hwidDeviceLimit: 0` и пропуск поля; пустой `activeInternalSquads`; есть ли `subscriptionUrl` | не указан | подтверждено: создаёт Orbit. Нет: monitor вручную |
| С-П3-8 | П3-4: статус | main | `GET /api/users/by-username/monitor`; переход в EXPIRED/LIMITED | не указан | проверка C3 |
| С-П3-9 | П3-5: формат подписки | main | `GET /api/sub/<shortUuid>`, `/singbox`, `/json`; есть ли Hysteria 2 в sing-box JSON; без User-Agent; `disableSubscriptionAccessByPath` | не указан | формат пробы (см. С-П6-1); иначе URL вручную |
| С-П3-10 | П3-6: `SUB_PUBLIC_DOMAIN` | main | без Subscription Page и после включения; `CUSTOM_SUB_PREFIX` | не указан | сборка URL подписки |
| С-П3-11 | П3-8: версии контракта | main | какая версия `@remnawave/backend-contract` соответствует панели 3.4.11 | не указан | пара версий в compat.yaml |
| С-П5-1 | П5-2: путь Telegram-webhook | main | `BOT_RUN_MODE=webhook`, `WEBHOOK_URL`; `getWebhookInfo`; запрос с неверным/верным `X-Telegram-Bot-Api-Secret-Token` | не указан | подтверждено: expose 8080 `webhook`. Нет: `WEBHOOK_PATH`/`WEBHOOK_URL` вручную. **В VirtualBox не выполняется** (нет публичного HTTPS, п. 1.2): переносится на приёмку A3 или тестовый VPS |
| С-П5-2 | П5-2: `WEB_API_ENABLED` | main | нужен ли `true` для webhook и кабинета | не указан | шаблон переменных |
| С-П5-3 | П5-3: Alembic | main | время на пустой БД; обновление v5.2.1→v5.3.0; поведение при падении | не указан | порядок «бэкап + старт нового образа» |
| С-П5-4 | П5-6: digest и теги | main | запрос к ghcr с анонимным токеном; digest бота и кабинета; список тегов кабинета | не указан | закрепление по digest |
| С-П5-5 | П5-5: бот и панель 3.4.x | main | `REMNAWAVE_API_KEY`; формат токена; `REMNAWAVE_AUTH_TYPE=caddy` | не указан | `remnawave_min` в compat.yaml; иначе вручную |
| С-П5-6 | П5-4: кабинет через ingress | main | `CABINET_ALLOWED_ORIGINS`, срезание `/api` | не указан | маршрутизация ingress |
| С-П12-1 | П12: changelog Remnawave | ctl | прочитать `f.docs.rw/c/announces/14`: breaking, требуемая версия ноды | не указан | ручной compat.yaml остаётся |
| С-П12-2 | П12: ghcr | ctl | анонимный токен, `tags/list` с пагинацией, `HEAD manifest`; `Docker-Content-Digest` против страницы пакета | не указан | источник версий для Bedolaga |
| С-П12-3 | П12: заметки релизов Remnawave | ctl | BREAKING/«Migration» в заметках до 3.0 и между minor | не указан | предупреждения при росте major/minor |
| С-П12-4 | П12: panel и backend | ctl | совпадение релизов `remnawave/panel` и `remnawave/backend`, какой канонический | не указан | источник обнаружения |
| С-П12-5 | П12: лимит GitHub API | ctl | заголовок `X-RateLimit-Limit` с IP контроллера | в отчёте 60/час без токена (не перепроверено) | токен в настройках Orbit |
| С-П12-6 | П12: лимит Docker Hub API | ctl | запросы тегов | раз в сутки не критично | периодичность опроса |

### Фаза E. node1, node2, mon: каскад и проба (П6)

> После решения заказчика (CR-2, 09.12.2026) основной клиент пробы Xray-core v26.11.9. Строки ниже, написанные для sing-box, выполняются сначала для Xray (VLESS TCP+REALITY, VLESS XHTTP, Hysteria 2; формат подписки Xray JSON `/api/sub/<shortUuid>/json` или `v2ray-json`, проверить, какой отдаёт рабочий конфиг). Для sing-box остаются только проверка Hysteria 2 (запасной вариант) и подтверждение отказа на XHTTP.

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П6-1 | П6-1: подписка monitor с User-Agent sing-box и с `/singbox` | mon, main | запрос подписки; есть ли JSON, vless, hysteria2, вид outbounds | не указан | подтверждено: парсер не нужен. Нет: свой конвертер share-ссылок |
| С-П6-2 | П6-2: sing-box по портам | mon | `ghcr.io/sagernet/sing-box:v1.14.8`; inbound `mixed` на 2 портах + route по inbound; `curl --socks5-hostname 127.0.0.1:PORT http://<ip-service>/` | выходной IP совпадает с ожидаемым | подтверждено: C2. Нет: Xray-core + родной клиент Hysteria 2 |
| С-П6-3 | П6-3: grpc | mon | `sing-box version` (теги сборки) | не указан | исключить grpc из проверяемых |
| С-П6-4 | П6-4: транспорты входной ноды | node1, node2 | есть ли xhttp и VLESS encryption у inbound | в отчёте: sing-box их не поддерживает | monitor только на inbound без них |
| С-П6-5 | П6-5: Xray-core | mon | только если нужен: hysteria2 с salamander obfs | не указан | запасной вариант |

### Фаза F. ctl, main: Gatus, принятие стека, бэкап (П4, П1, П8)

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П4-1 | П4-1: тело webhook | ctl | JSON-тело и `headers: Content-Type: application/json`; кавычки и переводы строк в `[RESULT_ERRORS]` | подстановка без экранирования (вывод из кода) | подтверждено: custom webhook. Приёмник терпим к невалидному JSON |
| С-П4-2 | П4-2: TRIGGERED / RESOLVED | ctl | `send-on-resolved: true`; задержка 3 и 2 интервала | не указан | длительность считает Orbit |
| С-П4-3 | П4-3: файлы в каталоге | ctl | добавить/изменить/удалить файл; задержка до 30 с; открытый инцидент и счётчики 1-2 неудач | не указан | подтверждено: подхват. Нет: перезапуск Gatus через Komodo |
| С-П4-4 | П4-4: перезапуск | ctl | при открытом инциденте и 2 из 3 неудач; sqlite и memory | не указан | хранилище sqlite/postgres |
| С-П4-5 | П4-5: условия | ctl | `[BODY] == pat(*...*)`, `[CERTIFICATE_EXPIRATION] > Nh`, `tcp://`, DNS-плейсхолдеры | не указан | набор проверок ТЗ 7 |
| С-П4-6 | П4-6: невалидный файл | ctl | с `skip-invalid-config-update` | не указан | валидация до записи |
| С-П4-7 | П4-7: смена порогов при инциденте | ctl | изменить пороги у открытого инцидента | в отчёте: состояние алерта сбрасывается | запрет менять пороги при инциденте; пороги считать в Orbit |
| С-П1-1 | П1-2: принятие проекта | main | `CreateStack` (Files on the host, тот же каталог, `project_name` совпадает), затем Refresh/`DeployStackIfChanged`; сравнить ID и время создания контейнеров (`docker inspect`); с `environment` и без | не указан (гипотеза: без пересоздания) | подтверждено: «без пересоздания». Нет: принятие только с перезапуском в окне обслуживания |
| С-П1-2 | П1-2: другое имя проекта | main | `project_name` не совпадает | не указан | правило имени проекта |
| С-П8-1 | П8-1: разовый запуск | main | `docker run --rm --entrypoint backup offen/docker-volume-backup:v2.51.0` с `AGE_PUBLIC_KEYS`, `/backup`, `/archive`; код выхода при успехе и ошибке; пустой `BACKUP_CRON_EXPRESSION` без `--entrypoint` | не указан | подтверждено: контейнер на offen. Нет: свой скрипт на alpine |
| С-П8-2 | П8-2: запуск из Komodo | main | terminal и `RunStackService`; время, код выхода | не указан | способ запуска (связь с П1-3) |
| С-П8-3 | П8-2: дамп без правки чужого compose | main | свой образ с docker-cli, `docker exec <panel_db> pg_dump`; метки `archive-pre` на самом backup-контейнере; права и GID сокета | не указан | wrapper-скрипт или нативные метки |
| С-П8-4 | П8-3: age | main | `AGE_PUBLIC_KEYS` с `age1...` и `age1pq...`; расшифровка age 1.4.0 и старше; имя файла `.tar.gz.age` | не указан | тип ключа в ТЗ |
| С-П8-5 | П8-4: ротация | main | `BACKUP_RETENTION_DAYS` + `BACKUP_PRUNING_PREFIX`; не удаляется последняя копия; conf.d в режиме `backup` | не указан | ротация в wrapper-скрипте (7/4/3 нативно нет) |
| С-П8-6 | П8-5: busybox | main | есть ли в образе `split`, `wget`; `split -b 45M -d` | не указан | свой образ с `coreutils`/curl |
| С-П8-7 | П8-5: Telegram | main | `curl -F document=@part` для частей 45 МБ, файл ~120 МБ; фактический лимит (50 000 000 или 52 428 800 байт); частота; ответ при превышении; время; максимум `getFile` | не указан | размер части, формат подписей |
| С-П8-8 | П8-6: сборка частей | main | `cat part-* \| age -d -i key \| tar xz`, сверка с исходным каталогом; битая часть должна дать ошибку | не указан | инструкция восстановления |
| С-П8-9 | П8-9: время сервиса | main | «сервис до 1 часа» на реальном объёме | не указан | окно обслуживания |

### Фаза G. Опасная, в конце, со снимками: бэкап/восстановление Core и UFW (П7, П9)

| ID | Проверка | VM | Шаги | Ожидаемо | Решает |
|---|---|---|---|---|---|
| С-П7-5 | П7-3: бэкап БД Komodo | ctl | Procedure `BackupCoreDatabase` и `km database backup -y` (`ghcr.io/moghtech/komodo-cli:2.3.4`); файлы в `/backups` | не указан | подтверждено: встроенный бэкап. Нет: `pg_dump` базы `postgres` / копия тома `postgres-data` |
| С-П7-6 | П7-3: восстановление | ctl (второй проект compose с пустой БД) | `km database restore -y` с `KOMODO_CLI_DATABASE_TARGET_*`; сверить серверы, стеки, Variables, аккаунты | restore не очищает целевую БД (по документации) | сценарий «восстановить контроллер» |
| С-П7-7 | П7-4: секреты в дампе | ctl | секретная Variable и аккаунт реестра; `zcat <файл>.gz \| grep -a <значение>` | не указан | формулировка ТЗ 14.1 о секретах |
| С-П7-8 | П7-4: Core на новом сервере | mon (как «новый сервер») | (а) с томом `keys` и теми же `KOMODO_JWT_SECRET`; (б) без `keys`: переподключение агентов, нужен ли `PERIPHERY_CORE_PUBLIC_KEYS` / `PERIPHERY_ONBOARDING_KEY` | не указан | `keys` и env-файл в состав бэкапа |
| С-П9-1 | П9-1: таймер отката | node2 | через Komodo `systemd-run --on-active=60s --unit=t1 --collect /bin/sh -c 'touch /tmp/t1_done'`, сразу `systemctl stop periphery`; затем реальный скрипт отката при правиле, блокирующем админа; `systemctl stop <unit>.timer`; перезагрузка | через 60 с файл создан; доступ возвращается; после перезагрузки таймера нет (ожидаемо) | подтверждено: таймер. Нет: `at` или `nohup setsid sleep N && восстановление` (слабее) |
| С-П9-2 | П9-2: комментарии | node2 | `ufw allow 443/tcp comment 'orbit:test'`; `ufw status numbered`, `ufw show added`, `grep -A1 tuple /etc/ufw/user.rules /etc/ufw/user6.rules` | формат comment (hex ли) не указан | метки `orbit:...`; иначе учёт правил в Orbit |
| С-П9-3 | П9-3: IPv6 | node2, mon | `IPV6=yes`, `ufw allow 443/tcp`; `ss -ltn6`; внешний `nc -6 -zv` до и после; правило `from <IPv4>` не открывает v6 | не указан (по документации оба стека) | парные правила v4/v6 |
| С-П9-4 | П9-4: host-сеть | node2, mon | контейнер `--network host` (nginx на 8081); `ufw default deny incoming`: недоступен по v4 и v6; `ufw allow 8081/tcp`: доступен | UFW управляет | R3 для нод корректно |
| С-П9-5 | П9-5: обход UFW | node2, mon | `-p 0.0.0.0:8082:80` без правил для 8082; `-p 127.0.0.1:8083:80`; IPv6 `[::]:8082` при включённом и выключенном IPv6 в Docker | 8082 доступен снаружи (обход), 8083 нет | обнаружение портов обязательно |
| С-П9-6 | П9-6: обнаружение | node2 | сверить `docker ps`, `docker inspect` (`HostIp` пустой/`0.0.0.0`/`::`), `iptables -t nat -S DOCKER` | не указан | способ обнаружения в ТЗ |
| С-П9-7 | П9-7: DOCKER-USER | node2, mon | `-I DOCKER-USER -p tcp -m conntrack --ctorigdstport 8082 ! -s <ADMIN_IP> -j DROP` (и `ip6tables`); `ufw reload`, `systemctl restart docker`, перезагрузка | порт закрыт для остальных; сохраняется ли правило после reload/restart: не указан | запасной вариант R3 для принятых стеков; иначе `after.rules` или unit |
| С-П9-8 | П9-8: Docker 29 nftables | node2 | `--firewall-backend=nftables`, повторить С-П9-7 | DOCKER-USER не действует | проверка `docker info` (FirewallBackend) до применения |
| С-П9-9 | П9-9: Debian 13 | deb | `update-alternatives --display iptables` (iptables-nft); `ufw enable` при установленном Docker; ошибка "Could not load logging rules"; `nft list ruleset` | не указан | поддержка Debian 13 в ТЗ |
| С-П9-10 | П9-10: включение без потери SSH | node2 | `ufw default deny incoming; ufw default allow outgoing; ufw allow from <ADMIN_IP> to any port <SSH_PORT> proto tcp comment 'orbit:ssh'; ufw --force enable`; новая SSH-сессия; затем намеренно неверный порт SSH | таймер возвращает доступ | порядок включения в ТЗ 11 |
| С-П9-11 | П9-11: Docker не сбрасывается | node2 | `iptables -S DOCKER-USER` до и после `ufw --force enable`; `MANAGE_BUILTINS` | не указан | порядок включения |

Пункт П9-1…11 в таблице держит ту же нумерацию, что в отчёте.

## 4. Что заказчик предоставляет и что опасно

### 4.1. Предоставить

- VirtualBox на хосте заказчика: 6 VM (5 Ubuntu 24.04 amd64 и временная Debian 13), сети по п. 1.2. Консоль окна VM заменяет консоль провайдера. Снимки VirtualBox.
- Для ctl: AVX скрыт ключами `setextradata` (п. 1.1), и это подтверждено командой `grep` в госте. Если не скрывается, заказчик решает: отключить Hyper-V или вынести ctl на VPS.
- SSH-доступ оркестратора по ключу через host-only сеть. Публичный ключ оркестратор сгенерирует сам и передаст заказчику. Адрес «администратора» для правил UFW: адрес хоста в host-only сети.
- DNS не нужен: `/etc/hosts` по п. 1.3.
- Необязательно: один тестовый VPS с публичным адресом для С-П5-1 и выпуска Let's Encrypt (иначе это проверяется на приёмке A3).
- Telegram: токен тестового бота, id закрытого чата, ID администратора.
- Файл ~120 МБ (П8-7); два ключа age (`age1...` и `age1pq...`).
- Профиль Remnawave: inbound VLESS TCP+REALITY, VLESS XHTTP (проверка Xray и отказа sing-box), Hysteria 2; каскад node1→node2.
- Пользователи Komodo: один с TOTP, один с passkey (П2); по желанию OIDC-провайдер (С-П2-7).
- Внешний хост для проверки портов по IPv4/IPv6: mon внутри `orbit-lab`.
- Необязательно: токен GitHub для замера лимита (С-П12-5).

### 4.2. Опасно

- **Сброс/включение UFW (П9): только на VM стенда, с консолью VirtualBox на случай потери SSH.** Таймер отката ставить до `enable`; на ctl и main UFW не включать до конца фазы G (оборвёт агентов и панель).
- Фаза G выполняется после всех остальных, на снимке. Перезагрузки, `systemctl stop periphery`, `systemctl restart docker`, `caddy reload` рвут связь агентов.
- Восстановление БД Komodo не очищает целевую БД: restore только в пустую, отдельный compose-проект, не в рабочую БД ctl.
- `ResourceSync` с `delete=true` и `DestroyStack` удаляют ресурсы: только на тестовом каталоге.
- Принятие compose-проекта (С-П1-1) может пересоздать контейнеры: использовать тестовый стек, не панель, которую уже используют.
- Не использовать боевые токены, пароли, домены, чужих ботов. Секреты (`secretKey`, `caKey`, токены, onboarding key) не писать в логи и репозиторий.
- Docker 29 с nftables: правила DOCKER-USER не действуют; не оставлять эту конфигурацию на ctl/main.

Не вошло: проверки, которых нет в «Что проверить на стенде» отчётов; не названные в отчётах ожидаемые значения помечены «не указан».
