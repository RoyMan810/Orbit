# Тестовый стенд

Стенд VirtualBox на машине заказчика для проверок и сквозных тестов. Боевые серверы и реальные токены не используются.

## Машины

VirtualBox 7.2.22 (`D:\VirtualBox\VBoxManage.exe`), VM в группе `/orbit-lab`. Ubuntu 24.04.5 Server, пользователь `orbit`.

| VM | vCPU / RAM | orbit-lab | host-only | Роль на стенде (состояние на конец M3 в docs/progress.md, «Стенд сейчас») |
| --- | --- | --- | --- | --- |
| orbit-ctl | 2 / 4 ГБ | 10.10.0.10 | 192.168.56.10 | Контроллер Orbit в T2 (Komodo 2.3.4 на FerretDB, Gatus, ingress); AVX скрыт |
| orbit-main | 4 / 6 ГБ | 10.10.0.11 | 192.168.56.11 | Панель Remnawave, Subscription Page, бот и кабинет Bedolaga; в T1 и контроллер |
| orbit-node1 | 2 / 2 ГБ | 10.10.0.21 | 192.168.56.21 | Нода Remnawave (вход каскада в M0) |
| orbit-node2 | 2 / 2 ГБ | 10.10.0.22 | 192.168.56.22 | Нода Remnawave (выход каскада в M0); здесь же собирается образ Orbit |
| orbit-mon | 1 / 1 ГБ | 10.10.0.30 | 192.168.56.30 | Точка наблюдения (проба Xray-core вручную, M0); состояние M0 |
| orbit-deb | 2 / 2 ГБ | 10.10.0.40 | 192.168.56.40 | Debian 13.8, для проверок на Debian; обычно выключена |

На VM Ubuntu Docker 28, на deb и на поставленных заново 23.12.2026 ctl, main, node1 Docker 29, агент Komodo (на контроллере в контейнере, на остальных службой systemd; на deb нет), DNS 1.1.1.1. С M2 домены `*.m2.lab.internal` (orbit, komodo, panel, sub, bot, cabinet) через `/etc/hosts` и сертификаты лабораторного УЦ (публичного адреса нет).

## Сети

- **orbit-lab** (NAT Network): связь VM между собой и выход в интернет, IPv6 `fd17:625c:f037:2::/64`.
- **host-only**: доступ с хоста по SSH.
- Статические адреса в `/etc/netplan/60-orbit-lab.yaml` (на deb через NetworkManager). В снимке `lab-base` на ctl этого файла нет: после отката добавить 10.10.0.10

## Доступ и секреты

- `ssh -i ~/.ssh/orbit_lab_ed25519 orbit@192.168.56.<N>`; пароль sudo в `~/.ssh/orbit_lab_password`. Оба файла на хосте, вне репозитория.
- Секреты Komodo стенда: `~/komodo/compose.env` на ctl (права 600). Токен тестового бота: `.env` в корне репозитория (в .gitignore).
- Помощник API Komodo на ctl: `~/komodo/k.sh <read|write|execute> <Запрос> [json]`.

## Снимки

| Снимок | Что |
| --- | --- |
| `clean-os` (ctl) | Чистая ОС, с него клонированы остальные |
| `lab-base` | ОС, уникальные id, адреса, SSH по ключу |
| `pre-G` | Всё развёрнуто (фазы A–F M0), до опасных проверок UFW |
| `pre-M2`, `pre-M3` | Все 6 VM перед этапом |
| `a3-nginx` | orbit-main: T1 на nginx (A3) |
| `a4-nginx` | orbit-ctl, main, node1, node2: T2 на nginx (A4) |
| `pre-M7` | orbit-ctl, main, node1, node2 перед M7 (установка второго аудита) |
| `pre-audit2` | Все 6 VM перед проверкой второго аудита (состояние после M6) |

Снимать выключенные VM: живой снимок на этом хосте зависал, а однажды выключил все работающие VM (VBoxManage код 4).

Опасные проверки (UFW, восстановление) делаются только после снимка, с консолью VirtualBox под рукой.

## Особенности

- VM запускать по одной и без интерфейса (`startvm <vm> --type headless`): при одновременном старте хост перегружается и VM виснут в initramfs, помогает жёсткий сброс, а если нет, старт с одним CPU: `modifyvm <vm> --cpus 1` на выключенной VM (23.12.2026: ядро стояло на замере raid6, с одним CPU ctl загрузилась сразу). Закрытие окна VM её выключает.
- Без публичного адреса не проверяются выпуск сертификатов ACME и webhook Telegram-бота: для них временный VPS заказчика с тестовыми доменами (docs/m2/stand-results.md, docs/m3/stand-results.md). На стенде бот работает в режиме polling; один бот не может одновременно polling и webhook.
- Лабораторный УЦ: `C:\Users\Roman\orbit-lab-ca` (ключ УЦ там же). Новые домены выпускать им (`openssl x509 -req` с SAN), сертификаты загружаются в форме модуля ingress (`cert_mode: custom`).
- Образ Orbit: `git archive` → scp на VM → `docker build` → `docker save`, установщик `--orbit-image-file` (локального Docker нет, реестра до M8 нет).
- Экраны Console проверяются в Brave (`C:\Users\Roman\AppData\Local\BraveSoftware\Brave-Browser\Application\brave.exe`) через playwright-core во временной папке сессии, не в зависимостях проекта. Имена стенда браузеру задаются `--host-resolver-rules`. Касперский на хосте перехватывает HTTPS: лабораторный УЦ нужен в доверенных корневых пользователя Windows.
- VPN хоста в режиме fake-ip подменяет DNS реальных имён (198.18.x.x): реальные записи проверять через DNS-over-HTTPS.
- Журналы проверок: docs/m0/stand-results.md, docs/m1/stand-results.md, docs/m2/stand-results.md, docs/m3/stand-results.md.
