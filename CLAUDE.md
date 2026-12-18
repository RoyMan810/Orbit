# Orbit

Веб-платформа управления VPN-инфраструктурой на Remnawave и Bedolaga: развёртывание, принятие существующих установок, файрвол UFW, мониторинг каскадов, бэкапы, обновления. Тонкий слой поверх Komodo 2.x (оркестрация), Gatus (проверки), nginx (ingress и HTTPS). ТЗ: docs/specification.md 1.10.

**В начале сессии читай docs/progress.md**, а не всё ТЗ. Из ТЗ читай только нужные разделы (Grep по номеру раздела).

## Принципы (ТЗ, раздел 5)
- Готовое вместо своего: новый код только там, где готового нет.
- Установка по официальной документации компонентов; отклонения только вынужденные и записываются (список в ТЗ 5).
- Ядро не знает о проектах: всё про Remnawave и Bedolaga живёт в modules/.
- Топология не зашита в шаблоны: одни шаблоны для 1 и для 10 серверов.
- Настройка только в интерфейсе; источник истины хранилище Orbit, Git только экспорт.
- План перед действием: черновик → план с различиями → подтверждение → применение.
- Идемпотентность: повтор безопасен, прерванное = «исход неизвестен» со сверкой.
- Честные статусы: «неизвестно» и «устарело» не выдаются за «ок».
- Безопасность по умолчанию: образы по digest, секреты вне Git. R3: один ingress на сервер (nginx в host-сети), службы публикуются только на 127.0.0.1, доступ режут UFW или allow/deny в nginx.
- Опасные действия требуют отдельного подтверждения.

## Структура (ТЗ, 4.4)
```
server/        Orbit: API, хранилище (SQLite), рендерер, планировщик, Notifier
console/       Orbit Console (React)
modules/       remnawave/, bedolaga/, ingress-nginx/, ingress-caddy/,
               monitoring-gatus/, firewall-ufw/, backup/
installer/     установка контроллера
prototypes/m0/ прототип вызовов API Komodo и Remnawave (образец для клиентов)
docs/          ТЗ, progress.md, stand.md, adr/, m0/ (архив проверок)
```
Отдельный приватный репозиторий администратора orbit-config/ (topology.yaml, komodo/) заполняется автоматически.

## Команды
- `npm install` установка зависимостей и git-хука pre-commit (secretlint)
- `npm run lint` ESLint + secretlint
- `npm run typecheck` tsc (strict, erasableSyntaxOnly: без parameter properties, enum, namespace)
- `npm test` Vitest
- `npm run build` сборка console (Vite); `npm run dev:server` и `npm run dev:console` (в двух терминалах); `npm start` запуск сервера (Node 26 исполняет .ts напрямую).

Node 26+, TypeScript, React, SQLite (ADR docs/adr/0001-stack.md).

## Правила
- Документация и комментарии на русском, код и идентификаторы на английском.
- Работа в ветках, в main только через PR. Небольшие логичные коммиты, Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`).
- Перед коммитом `npm run lint`, `npm run typecheck` и `npm test` зелёные.
- Секреты только в .env (в .gitignore), пример в .env.example. Не подключаться к боевым серверам, не использовать реальные токены.
- Не придумывать факты о Komodo, Remnawave, Bedolaga, Gatus, Xray, nginx: опираться на ТЗ, docs/m0/report.md и официальные источники, неизвестное помечать явно.
- ТЗ меняется только через CR, согласованный заказчиком (процесс в docs/spec-change-requests.md); после согласования CR вносится в ТЗ с повышением версии.
- Неоднозначность в ТЗ → вопрос заказчику, а не самостоятельный выбор.
- Тестовый стенд VirtualBox: docs/stand.md. Опасные проверки только после снимка и подтверждения заказчика.

## Субагенты (.claude/agents/)
researcher (исследование по документации), implementer (одна задача в worktree), tester (прогон), reviewer (ревью, только чтение), docs-writer (документация).
