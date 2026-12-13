# Orbit

Платформа управления VPN-инфраструктурой на [Remnawave](https://docs.rw) и [Bedolaga](https://github.com/BEDOLAGA-DEV/remnawave-bedolaga-telegram-bot) через веб-интерфейс: развёртывание, принятие существующих установок, файрвол UFW, мониторинг каскадов, бэкапы и обновления без правки файлов. Работает поверх [Komodo](https://komo.do) и [Gatus](https://github.com/TwiN/gatus), ingress по умолчанию nginx.

**Статус:** этап M0 (проверки) завершён, впереди M1 (установщик, каркас Orbit, вход, экран серверов). Кода продукта пока нет.

## Документы

- [Техническое задание 1.1](docs/specification.md)
- [Ход работ](docs/progress.md)
- [ADR](docs/adr/) и [итоги M0](docs/m0/README.md)
- [Тестовый стенд](docs/stand.md)
- [Запросы на изменение ТЗ](docs/spec-change-requests.md)
- [Безопасность](SECURITY.md)

## Разработка

Node 22+.

```
npm install          # зависимости и git-хук pre-commit (secretlint)
npm run lint         # ESLint и secretlint
npm run typecheck    # tsc
npm test             # Vitest
```

Работа в ветках, в main только через PR. Секреты только в `.env` (пример в `.env.example`).
