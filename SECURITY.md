# Политика безопасности

## Сообщить об уязвимости

Не открывайте публичный issue. Используйте приватный отчёт GitHub: вкладка **Security → Report a vulnerability** в этом репозитории. Мы ответим в течение 7 дней.

Укажите: версию Orbit, шаги воспроизведения, ожидаемое и фактическое поведение, оценку последствий.

## Поддерживаемые версии

До выхода 1.0 исправления выпускаются только для последней версии из ветки `main`.

## Правила репозитория

- Секреты (токены, ключи, пароли) не попадают в Git: только `.env` локально и секреты Komodo в работе.
- Сканирование секретов: secretlint в pre-commit и в CI.
- Зависимости проверяются `npm audit` в CI.

# Security policy (English)

Please report vulnerabilities privately via **Security → Report a vulnerability** on GitHub, not in public issues. We respond within 7 days.
