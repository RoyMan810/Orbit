# Ход работ Orbit

Память оркестратора между сессиями. Обновляется в конце каждой сессии.

## Текущий этап: M0 (проверки, ADR, прототип)

К M1 не переходить без подтверждения заказчика.

## Сделано
- 2026-12-09. Подготовка репозитория (ветка `chore/bootstrap`): субагенты в .claude/agents/, CLAUDE.md, .gitignore, .env.example, SECURITY.md, ESLint + Vitest + secretlint, git-хук pre-commit (.githooks), CI (.github/workflows/ci.yml: lint, test, npm audit).

## В работе
- План M0: ждёт согласования заказчиком.

## Решения
- Инструменты: npm, ESLint (typescript-eslint), Vitest, secretlint. Pre-commit на Node без Python: `npm install` выставляет `core.hooksPath=.githooks`.
- Сканирование секретов одним инструментом (secretlint) и в pre-commit, и в CI.

## Открытые вопросы
- На машине разработки нет Docker: локальный стенд для М0 недоступен, нужен Docker Desktop или стенд VM от заказчика.
- Нет `gh`: PR открываются через веб-интерфейс GitHub или после установки gh.
