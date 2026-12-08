# Ход работ Orbit

Память оркестратора между сессиями. Обновляется в конце каждой сессии.

## Текущий этап: M0 (проверки, ADR, прототип)

К M1 не переходить без подтверждения заказчика.

## Сделано
- 2026-12-09. Подготовка репозитория (ветка `chore/bootstrap`): субагенты в .claude/agents/, CLAUDE.md, .gitignore, .env.example, SECURITY.md, ESLint + Vitest + secretlint, git-хук pre-commit (.githooks), CI (.github/workflows/ci.yml: lint, test, npm audit).

- 2026-12-09. План M0 согласован (ветка `docs/m0`). ADR docs/adr/0001-stack.md написан.

## В работе
- М0, волна 1 (researcher): П1; П2+П10+П11; П3; П4. Затем волна 2: П5+П12; П6; П7; П8. Волна 3: П9.
- После волн: docs/m0/stand.md (что проверить на VM), затем прототип, ревью, report.md, spec-change-requests.md.

## Ждёт заказчика
- Установить и авторизовать gh, после этого PR `chore/bootstrap` → main.
- Стенд из 5 VM (точные требования будут в docs/m0/stand.md).
- Перезапустить сессию Claude Code: агенты из .claude/agents/ подхватываются только при старте. До этого researcher запускается как general-purpose на Sonnet с тем же промптом.

## Решения
- Инструменты: npm, ESLint (typescript-eslint), Vitest, secretlint. Pre-commit на Node без Python: `npm install` выставляет `core.hooksPath=.githooks`.
- Сканирование секретов одним инструментом (secretlint) и в pre-commit, и в CI.

## Открытые вопросы
- Локального Docker нет. Решение заказчика: все проверки на стенде делаются на VM.
