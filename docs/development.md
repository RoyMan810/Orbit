# Разработка Orbit

Нужен Node.js 26 и выше. Код на TypeScript (strict).

```bash
npm install          # зависимости и git-хук pre-commit (secretlint)
npm run lint         # ESLint и secretlint
npm run typecheck    # tsc
npm test             # Vitest
npm run e2e          # браузерный тест консоли (Playwright) с заглушкой Komodo
npm run build        # сборка консоли (Vite)
npm run dev:server   # сервер для разработки
npm run dev:console  # консоль для разработки (во втором терминале)
npm start            # запуск сервера
```

Разработка идёт в ветке `dev`, в `main` вливаются только готовые релизы через pull request. Секреты только в `.env` и в секретах Komodo.

Модули (каталоги Remnawave, Bedolaga, ingress, мониторинг, бэкап, файрвол) добавляются без правок ядра. Авторам модулей: [modules.md](modules.md).

## Структура

```
server/        Orbit: API (Fastify), хранилище (SQLite), рендерер, план и применение, хуки, планировщик
console/       Orbit Console (React, формы RJSF)
modules/       remnawave, bedolaga, ingress-nginx, ingress-caddy, monitoring-gatus, firewall-ufw, backup
installer/     установка контроллера
examples/      пример модуля (в релизный образ не входит)
docs/          ограничения, секреты, руководство автора модуля, выпуск релиза
```

Устройство модулей: [modules/README.md](../modules/README.md). Выпуск релиза: [release.md](release.md).

Orbit работает поверх [Komodo](https://komo.do) (управление серверами), [Gatus](https://github.com/TwiN/gatus) (проверки) и nginx (HTTPS, вместо него можно выбрать [Caddy](https://caddyserver.com)). Проверенные версии: `installer/compat.yaml` и `compat.yaml` модулей. Совместимость лицензий компонентов специалист пока не проверял.
