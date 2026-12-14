# Ход работ Orbit

Память оркестратора между сессиями. Обновляется в конце каждой сессии.

## Текущий этап: M3 (Bedolaga, ingress-caddy, многосерверная раскладка)

Ветка `feat/m3` от main после PR #8 (M2 слит 14.12.2026). Решения: docs/adr/0004-m3-bedolaga-caddy-multiserver.md. Исследования: docs/m3/research-bedolaga.md, docs/m3/research-caddy.md. План (одобрен 14.12.2026): этап 0 на стенде (Komodo: смена секрета и файлы с `[[VAR]]`; токен панели для бота; Bedolaga и кабинет с минимальным `.env`; Caddy в host-сети), затем волны задач: 1) T1 адрес сервера (`requires_address`), T2 `expose.routes`, T3 секреты `writeOnly`; 2) T4 хук grant, T5 смена ingress и поле перезагрузки по расписанию, T6 свой сертификат из интерфейса; 3) T7 ingress-caddy, T8 bedolaga. Затем A3 и A4 на обоих ingress.

Состояние 14.12.2026: T1 и T2 в работе. Ждут заказчика: CR-22…CR-24, подтверждение этапа 0 (снимок `pre-M3`), жив ли VPS.

Решения заказчика по стенду: снимок `pre-M3` на всех VM; A3 на orbit-main (lab-base, установщик M3, nginx, затем смена на Caddy); A4 на orbit-ctl (контроллер) + main + node1 + node2 с lab-base; бот из `.env` (M0), на стенде polling, webhook и боевой ACME Caddy на VPS; образ Orbit собирается на VM стенда.

## Итог M2 (14.12.2026)

- ТЗ 1.4: CR-18 (хук options), CR-19 (APP_SECRET панели), CR-20 (Docker в команде подключения), CR-21 (права служебного пользователя). ADR docs/adr/0003-m2-modules-renderer.md: манифест module.yaml, Handlebars (strict, noEscape) и golden-тесты, доставка через Stack Komodo «файлы на сервере», формы RJSF 6, черновик и план по хешу, перезагрузка nginx планировщиком Orbit.
- Код:
  - server/: modules/ (манифест, реестр), topology/ (R1–R7, черновик, контроллер под управлением), render/, plan/, apply/, hooks/ (исполнитель хуков), scheduler/ (суточный выпуск и перезагрузка nginx).
  - modules/: ingress-nginx (nginx + acme.sh, свой сертификат, роль controller), remnawave (панель, нода, Subscription Page, хуки install/wire/health/options/remove).
  - console/: экраны Топология, Модули (RJSF), План (SSE).
  - installer/: ingress контроллера отдельным стеком `/opt/orbit/ingress`, Periphery с `/opt:/opt`.
- Ревью: пакеты A–D, fix-d, fix-e; повторные ревью без блокирующих. 332 теста.
- Стенд:
  - Komodo T0 и ACME на временном VPS: docs/m2/stand-results.md (staging, боевой выпуск, продление, перезагрузка планировщиком, захват без пересоздания контейнеров).
  - Приёмка на orbit-main и orbit-node1 пройдена: A1, A15, A3 (с Subscription Page и без), A5 (добавить и удалить ноду), прерванное применение → `unknown`, повтор → пустой план.
  - Найдены и исправлены: ACME не перевыпускал сертификат при смене CA, имя токена страницы длиннее 30 символов, нет Docker на подключаемых серверах (CR-20).
- Отступления стенда от A18:
  - свой сертификат для новых доменов положен вручную (загрузка своего сертификата из интерфейса в M3+);
  - хост и сквад `orbit-monitor` созданы через API панели, а не её интерфейс: на машине разработчика нет браузера для Playwright.

## Ждёт заказчика

- CR-22…CR-24 (docs/spec-change-requests.md), подтверждение этапа 0 на стенде, жив ли VPS.
- Живой прогон экранов Console в браузере (на машине разработчика нет браузера для Playwright: `npx playwright install chrome` или прогон заказчиком).
- Удалить временный VPS или сменить пароль root.
- Подтвердить переход к M3.

## Открытые вопросы и отложенное

- Ревью C/D, не блокирующие:
  - `checkOptions` вызывает хуки последовательно для всех ролей модуля (медленно на T10);
  - установщик с меткой `.orbit-installed` молча игнорирует изменённые параметры;
  - при `panel_notifications=true` токен бота панели пустой и задать его в интерфейсе негде (по умолчанию выключено);
  - кнопка «назад» браузера уходит с несохранённого черновика без подтверждения.
- Ревью fix-e, мелкое: обрыв до шага повтора health заменяет прежний fail с причиной на unknown; дедлайн ожидания страницы подписки общий на loopback и домен; plan-order.test не покрывает T2.
- Повторный запуск установщика печатает ссылку мастера, хотя мастер пройден (сервер отвечает 410, безопасно; так с M1).
- Gatus контроллера получает 403 от сайта Orbit (allow-список администратора): решается в модуле monitoring-gatus (M4).
- DNS-01: режим убран из схемы ingress-nginx до реализации.
- Ядро знает имя модуля `ingress-nginx` и `certs.sh` в планировщике (лучше поле манифеста).
- Notifier и токен бота из секрета Komodo: M5. Публикация образа Orbit в реестр: M8 (сейчас `--orbit-image-file`, образ собирается на VPS).
- Komodo 2.4.0 не проверялся, установщик закрепляет 2.3.4.
- Не проверено в M0 (ТЗ 21.1): webhook бота (M3), П8 (M6), UFW и DOCKER-USER (M4), ресурсы контроллера под нагрузкой.

## Стенд сейчас

- Снимок `pre-M2` на всех 6 VM (до отката).
- orbit-main: Orbit M2 (контроллер + панель + Subscription Page, T1), домены `*.m2.lab.internal` (hosts на машине заказчика и VM), свой сертификат `C:\Users\Roman\orbit-lab-ca\m2.*`.
- orbit-node1: подключён к Komodo orbit-main, Docker 29.10.2, ноды сейчас нет (удалена в A5). В панели хост node1-ss и сквад orbit-monitor (monitor в нём).
- orbit-ctl: Orbit M1, выключен. node2, mon, deb не трогались.
- Временный VPS заказчика (тестовые домены): Orbit M2 с боевым сертификатом Let's Encrypt, вход по SSH-ключу `orbit_lab_ed25519`. После M2 удалить или сменить пароль root (был в переписке).
- Учётки стенда (вне репозитория): scratchpad сессии `main-admin.json`, `vps-admin.json`; M1: `C:\Users\Roman\orbit-lab-ca\admin.json`.

## Итог M1 (13.12.2026)

- ТЗ 1.2: CR-15…CR-17. ADR docs/adr/0002-m1-skeleton.md. Приёмка A1 и A2 (docs/m1/stand-results.md), PR #6 слит.

## Итог M0

- ТЗ 1.1: CR-1…CR-14. Отчёт docs/m0/report.md, журнал docs/m0/stand-results.md, прототип prototypes/m0/, стенд docs/stand.md.

## Решения

Решения по ТЗ вошли в ТЗ (история изменений). Рабочие решения:
- Стенд: VirtualBox на машине заказчика, доступ оркестратора по SSH-ключу. Опасные проверки только после снимков и подтверждения.
- Удаление файлов внутри VM через `sh -c` блокирует проверка безопасности Claude Code: такие шаги выполняет заказчик в консоли VM.
- На VM стенда DNS 1.1.1.1. VPN хоста в режиме fake-ip перехватывает DNS реальных имён (198.18.x.x): реальные записи проверять через DNS-over-HTTPS. curl на Windows (schannel) не проверяет отзыв у лабораторного УЦ: проверки HTTPS через Node с `NODE_EXTRA_CA_CERTS`.
- Git Bash подменяет пути `/api/...` в аргументах: `MSYS_NO_PATHCONV=1`.
- Инструменты: npm, ESLint (typescript-eslint), Vitest, secretlint; pre-commit через `core.hooksPath=.githooks`.
