# Orbit

Платформа управления VPN-инфраструктурой на [Remnawave](https://docs.rw) и [Bedolaga](https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot) через веб-интерфейс: развёртывание, принятие существующих установок, файрвол UFW, мониторинг каскадов, бэкапы и обновления без правки файлов. Работает поверх [Komodo](https://komo.do) и [Gatus](https://github.com/TwiN/gatus), ingress nginx (по умолчанию) или [Caddy](https://caddyserver.com).

**Статус:** этапы M0–M3 готовы (M3 в PR #9): установщик контроллера и мастер, вход через Komodo, серверы, топология и модули, план с различиями и применение, Remnawave (панель, ноды, Subscription Page), Bedolaga (бот и кабинет), ingress nginx и Caddy, один или несколько серверов. Следующий этап M4: файрвол UFW. План этапов: ТЗ, раздел 20.

## Документы

- [Техническое задание 1.5](docs/specification.md) и [запросы на изменение](docs/spec-change-requests.md)
- [Ход работ](docs/progress.md): текущее состояние, отложенное, стенд
- [ADR](docs/adr/): стек, каркас M1, модули и рендерер M2, Bedolaga, Caddy и несколько серверов M3
- Итоги этапов: [M0](docs/m0/README.md), [M1](docs/m1/stand-results.md), [M2](docs/m2/stand-results.md), [M3](docs/m3/stand-results.md)
- [Установщик контроллера](installer/README.md)
- [Модули](modules/README.md) и [контракт рендерера для авторов модулей](server/src/render/README.md)
- [Тестовый стенд](docs/stand.md)
- [Безопасность](SECURITY.md)

## Структура

```
server/        Orbit: API (Fastify), хранилище (SQLite), рендерер, план и применение, хуки, планировщик
console/       Orbit Console (React, формы RJSF)
modules/       remnawave, bedolaga, ingress-nginx, ingress-caddy
installer/     установка контроллера
prototypes/m0/ прототип вызовов API Komodo и Remnawave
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
