# Orbit

Платформа управления VPN-инфраструктурой на [Remnawave](https://docs.rw) и [Bedolaga](https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot) через веб-интерфейс: развёртывание, принятие существующих установок, файрвол UFW, мониторинг каскадов, бэкапы и обновления без правки файлов. Работает поверх [Komodo](https://komo.do) и [Gatus](https://github.com/TwiN/gatus), ingress nginx (по умолчанию) или [Caddy](https://caddyserver.com).

**Статус:** этапы M0–M7 готовы: установщик контроллера и мастер, вход через Komodo, серверы, топология и модули, план с различиями и применение, Remnawave (панель, ноды, Subscription Page), Bedolaga (бот и кабинет), ingress nginx и Caddy, файрвол UFW, мониторинг каскадов, обновления, бэкапы и восстановление, принятие существующих установок. Следующий этап M8: экспорт и импорт, контракт модулей, документация, безопасность, релиз 1.0. План этапов: ТЗ, раздел 20.

## Документы

- [Техническое задание](docs/specification.md) и [запросы на изменение](docs/spec-change-requests.md)
- [Ход работ](docs/progress.md): текущее состояние, отложенное, стенд
- [ADR](docs/adr/): стек, каркас M1, модули и рендерер M2, Bedolaga, Caddy и несколько серверов M3, файрвол M4, обновления и бэкапы M6, принятие существующих установок M7 ([0008](docs/adr/0008-m7-adoption.md))
- Итоги этапов: [M0](docs/m0/README.md), [M1](docs/m1/stand-results.md), [M2](docs/m2/stand-results.md), [M3](docs/m3/stand-results.md), [M4](docs/m4/stand-results.md), [M5](docs/m5/stand-results.md), [M6](docs/m6/stand-results.md), [M7](docs/m7/stand-results.md)
- [Установщик контроллера](installer/README.md)
- [Модули](modules/README.md) и [контракт рендерера для авторов модулей](server/src/render/README.md)
- [Тестовый стенд](docs/stand.md)
- [Безопасность](SECURITY.md)

## Принятие существующей установки

Orbit может принять уже работающие панель, ноды, Subscription Page, бота и кабинет на уровнях «Наблюдение» (без изменений установки) и «Управление» (закрепление версии, параметры `.env`, обновления, восстановление). Контейнеры при принятии не перезапускаются, UFW и порты Docker закрываются отдельным шагом с подтверждением. Решение и ограничения: [ADR 0008](docs/adr/0008-m7-adoption.md), итоги на стенде: [M7](docs/m7/stand-results.md). По модулям: [remnawave](modules/remnawave/README.md#принятие-существующей-установки-adr-0008), [bedolaga](modules/bedolaga/README.md#принятие-существующей-установки-adr-0008), [бэкап](modules/backup/README.md#принятые-установки-adr-0008), [мониторинг](modules/monitoring-gatus/README.md#принятые-установки-adr-0008).

## Структура

```
server/        Orbit: API (Fastify), хранилище (SQLite), рендерер, план и применение, хуки, планировщик
console/       Orbit Console (React, формы RJSF)
modules/       remnawave, bedolaga, ingress-nginx, ingress-caddy, monitoring-gatus, firewall-ufw, backup
installer/     установка контроллера
docs/          ТЗ, ход работ, ADR, итоги этапов, стенд
```

## Разработка

Node 26+ (исполняет `.ts` напрямую), TypeScript strict.

```
npm install          # зависимости и git-хук pre-commit (secretlint)
npm run lint         # ESLint и secretlint
npm run typecheck    # tsc
npm test             # Vitest
npm run build        # сборка console (Vite)
npm run dev:server   # сервер для разработки
npm run dev:console  # console для разработки (во втором терминале)
npm start            # запуск сервера
```

Работа в ветках, в main только через PR. Секреты только в `.env` (пример в `.env.example`) и в секретах Komodo.
