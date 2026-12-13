# Ход работ Orbit

Память оркестратора между сессиями. Обновляется в конце каждой сессии.

## Текущий этап: M0 (проверки, ADR, прототип)

К M1 не переходить без подтверждения заказчика.

## Сделано
- 2026-12-09. Подготовка репозитория (ветка `chore/bootstrap`, 3 коммита): субагенты в .claude/agents/, CLAUDE.md, .gitignore, .gitattributes, .env.example, SECURITY.md, ESLint + Vitest + secretlint, git-хук .githooks/pre-commit, CI (lint, test, npm audit).
- 2026-12-09. План M0 согласован. Ветка `docs/m0` (от `chore/bootstrap`):
  - docs/adr/0001-stack.md;
  - docs/m0/П1.md … П12.md (проверки по документации и исходникам);
  - docs/m0/stand.md (92 проверки на стенде в 7 фазах);
  - ревью пакета (Opus): 8 ключевых утверждений сверены с кодом, все верны; важные замечания исправлены;
  - предварительные docs/m0/report.md и docs/spec-change-requests.md (CR-1…CR-8).

## В работе
- 2026-12-13. Стенд собран: 5 VM Ubuntu в VirtualBox, схема в docs/m0/stand.md, раздел 1.6. У ctl AVX скрыт, это проверено. Снимки `lab-base`.
- Фазы A и B пройдены 13.12.2026 (docs/m0/stand-results.md): Komodo 2.3.4 на FerretDB 2.7.0 без AVX работает; 4 агента подключены через Caddy на 443. Находки для CR: healthcheck postgres, `--version`/`--config-url` у setup-periphery.py, onboarding key в конфиге агента (644), basic_auth несовместим с JWT Komodo. Следующий шаг: фаза C (Komodo API, вход, alerter, права: П1, П2, П10).

## Ждёт заказчика
- Установить и авторизовать gh, затем PR `chore/bootstrap` → main, после него PR `docs/m0`.
- Тестовый Telegram-бот (токен, id закрытого чата, Telegram-ID администратора), нужен к фазе D. Значения кладутся в .env.
- Перед фазой G: согласие на опасные проверки и VM с Debian 13 (её создаст оркестратор).
- Удаление файлов внутри гостевых VM (`rm` в `sh -c`) блокирует проверка безопасности Claude Code. Такие шаги выполняет заказчик в консоли VM.
- Согласовать CR-3…CR-7 (CR-1 и CR-2 согласованы).

## Решения
- Инструменты: npm, ESLint (typescript-eslint), Vitest, secretlint. Pre-commit на Node без Python: `npm install` выставляет `core.hooksPath=.githooks`.
- Стенд только на VM (локального Docker нет).
- 2026-12-09, заказчик: первого админа Remnawave и токен создаёт Orbit через API (CR-1).
- 2026-12-09, заказчик: клиент пробы Xray-core; sing-box только для Hysteria 2, если Xray с ней не справится (CR-2).
- 2026-12-09, заказчик: доступ к стенду по SSH-ключу, шестая VM с Debian 13. Фаза G (опасная) только после подтверждения и снимков.
- 2026-12-09, заказчик: стенд в VirtualBox на своей машине (stand.md обновлён: NAT Network + host-only, `/etc/hosts` в зоне lab.internal, `tls internal`). Без публичного адреса не проверяются С-П5-1 (Telegram-webhook) и выпуск Let's Encrypt: переносятся на приёмку A3 или тестовый VPS. Риск: на хосте активен Hyper-V, маскирование AVX в VirtualBox может не сработать.

## Открытые вопросы
- П2: TOTP Komodo через API и лимит логинов на IP (CR-8, решит стенд).
- П1: пересоздаёт ли Komodo контейнеры при принятии существующего compose-проекта (главный риск F6).
- П7: работа FerretDB без AVX (ворота стенда).
- Мелкие замечания ревью, не исправленные: словарь статусов в П6/П7/П8, закрепить setup-periphery.py на теге v2.3.4 (П11), источник issue #59 в П7, `_id` как `$oid` в П10.
- Researcher читал страницы через пересказ WebFetch: цитаты, кроме сверенных ревьюером, не дословные.
