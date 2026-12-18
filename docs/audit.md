# Аудит кода 19.12.2026: найденные проблемы

Полная проверка репозитория после M6 (main, f120565). Документ для сессии, которая будет исправлять: у каждого пункта есть место в коде, сценарий ошибки, предлагаемое исправление и проверка. Номера строк даны на момент аудита: перед правкой сверить их (Grep по имени функции).

Порядок работ: 1 и 2 (обязательные), затем 4 (без него результатам тестов нельзя верить), затем остальное. Правки делать в ветке, перед коммитом `npm run lint`, `npm run typecheck`, `npm test`.

Статусы: `[ ]` не начато, `[x]` исправлено (с номером коммита или PR).

## Исправить обязательно

### 1. [x] Обновление модуля записывает в `applied` устаревший снимок

- Где: `server/src/updates/module-update.ts`, функция `deployStack` (около строк 360–392); `server/src/apply/apply.ts`, конец `runApply` (около строк 531–546); замки: `running` в `server/src/plan/routes.ts` и `running` в `module-update.ts`.
- Суть: `deployStack` вызывает `runApply` с `topology = applied`, снятой при старте шага, а `runApply` при успехе записывает свою топологию в `drafts.applied`. Применение и обновление модуля (в том числе ночное автообновление из `updates/scheduler.ts`) не исключают друг друга.
- Сценарий: автообновление начало обновлять remnawave и сняло снимок T0. Администратор применил черновик T1 без одной ноды, применение закончилось раньше и записало `applied = T1`. Затем закончился `runApply` обновления и записал `applied = T0`. Бэкапы, мониторинг, инциденты и следующий план видят ноду, которой уже нет. Кроме того, оба процесса одновременно деплоят один стек.
- Исправление:
  1. В `deployStack` передать в `runApply` флаг `recordApplied: false`. Обновление топологию не меняет; процедура, журнал и уведомление `update.result` у него свои. Флаг выключает только запись `applied`, ревизию «Применено», чистку `health_state` и уведомление `config.applied`.
  2. Взаимное исключение: `/api/apply` отвечает 409, пока `isUpdating()` возвращает true для любого модуля (нужна функция «обновляется ли хоть один модуль» или экспорт `running.size`). Запуск обновления (`startUpdate`) отказывает с `busy`, пока идёт применение: флаг `running` из `plan/routes.ts` вынести в модуль, доступный обоим.
- Проверка: тест, в котором обновление и применение пересекаются: в `applied` остаётся топология применения. Тест на 409 в обе стороны.
- Сделано (ветка fix/audit): `recordApplied: false` в `deployStack`; замок `applyLock` в `apply/apply.ts` общий для `/api/apply` и `startUpdate`; `/api/apply` отвечает 409 `update_running`, пока `anyUpdating()`. Тесты в `updates/updates.test.ts`.

### 2. [x] Хук `options` падает на панели с большим числом пользователей

- Где: `modules/remnawave/hooks/lib/handlers.ts`, `options` (около строки 324); `modules/remnawave/hooks/lib/panel.ts`, `listUsernames` (около строки 207); `server/src/hooks/runner.ts`, `runHook` (предел `maxOutputBytes = 1_000_000`, около строки 120); вызовы в `server/src/plan/routes.ts` (`callOptions`, `checkOptions`).
- Суть: для роли panel хук возвращает всех пользователей панели как `{const: имя, title: имя}`, то есть имя дважды. Примерно при 13–14 тысячах пользователей вывод больше 1 МБ, и хук падает с «вывод больше 1000000 байт».
- Последствия: `checkOptions` (вызывается перед каждым применением) превращает сбой в предупреждение, поэтому проверка `config_profile` молча отключается. Экран Каскады отвечает `hook_failed` и не показывает список. Кроме того, при каждом применении из панели выкачиваются все пользователи (по 500 за запрос).
- Исправление:
  1. Не отдавать `title`, если он равен `const`. Консоль уже подставляет `String(o.const)` (`console/src/lib.ts`, `applyOptions`), в `console/src/Cascades.tsx` поле `title` необязательное. Объём уменьшится вдвое.
  2. Дать хуку `options` свой предел вывода, например 16 МБ: через `hookRunOptions` или параметр в вызове `runHook` из `callOptions`.
- Проверка: тест хука с 30 тысячами имён (заглушка панели): вывод разбирается, `service_user` полный.
- Сделано (ветка fix/audit): `title` не отдаётся, предел вывода options 16 МБ (`OPTIONS_MAX_OUTPUT` в `plan/routes.ts`). Выкачивание всех пользователей при каждом применении осталось: `service_user` в `checkOptions` не проверяется (он в `links`), но хук всё равно его собирает.

## Стоит исправить

### 3. [x] Русские буквы в выводе хука портятся на границе блоков данных

- Где: `server/src/hooks/runner.ts`, `child.stdout.on('data')` и `child.stderr.on('data')` (около строк 144–155).
- Суть: каждый блок (64 КБ) отдельно превращается в текст через `d.toString('utf8')`. Если граница блока придётся на середину двухбайтной буквы, получится «�». JSON при этом разберётся, но строка будет испорчена.
- Сценарий: вывод больше 64 КБ (список options, длинные сообщения) с кириллицей на границе блока: значение перестаёт совпадать со списком допустимых, а сообщение показывается с мусором.
- Исправление: копить `Buffer[]`, считать байты как сейчас, а в `close` делать `Buffer.concat(chunks).toString('utf8')`. Для stderr так же или `setEncoding('utf8')`.
- Проверка: тест с хуком, который печатает кириллицу так, что буква попадает на границу 65536 байт.
- Сделано (ветка fix/audit): stdout копится в `Buffer[]`, stderr через `setEncoding`. Тест: фикстура `utf8-split.ts` режет букву между двумя записями (на старом коде падает).

### 4. [ ] Тесты падают сразу на всех файлах

- Суть: 2 прогона из 3 упали на всех 66 файлах («Vitest failed to find the runner», «Cannot read properties of undefined (reading 'config')»), при этом любой файл по отдельности проходит. `npm ls` падает с «Cannot read properties of null (reading 'edgesOut')», то есть дерево `node_modules` повреждено. `--fsModuleCache=false` (см. память «Vitest stale cache») причину не убрал.
- Исправление: удалить `node_modules` и выполнить `npm ci`, затем 3–5 прогонов `npm test`. Если сбои останутся, попробовать `--pool=forks` в скрипте test.
- Проверка: 5 прогонов подряд зелёные. После этого обновить запись о сбое Vitest в progress.md и память.
- Итог 19.12 (ветка fix/audit): `npm ci` сделан, сбой **не устранён**. `--pool=forks` ничего не меняет: в Vitest 5 это пул по умолчанию. Сбой идёт пачками в первые десятки секунд после записи файлов (5 из 5 прогонов сразу после правки). Из 10 прогонов с паузой 20 с без правок ни один не упал на раннере. Причина вне кода тестов, предположительно антивирус. Отдельно плавает `modules/monitoring-gatus/test/probe.test.ts` («Xray не реагирует на SIGTERM»): 2 падения на 10 прогонов под нагрузкой.

### 5. [x] Функция экранирования для shell скопирована в 7 файлов

- Где: `const q = (s) => \`'${s.replaceAll("'", ...)}'\`` в `server/src/apply/apply.ts`, `server/src/backup/job.ts`, `server/src/backup/routes.ts`, `server/src/backup/run.ts`, `server/src/backup/transfer.ts`, `server/src/scheduler/ingress-reload.ts`, `server/src/updates/module-update.ts`. Плюс хелпер `sh` в `server/src/render/render.ts:72` с тем же кодом.
- Суть: это главная защита команд, которые выполняются на серверах от root. Исправление в одной копии (например, запрет NUL или перевода строки) не дойдёт до остальных.
- Исправление: оставить одну экспортируемую функцию (например, в `backup/job.ts` или рядом с `hostCommand` в `firewall/host.ts`), импортировать её во всех семи файлах, хелпер `sh` выразить через неё.
- Проверка: существующие тесты; `grep -rn "const q = " server/src` пуст.
- Сделано (ветка fix/audit): `shellQuote` в `server/src/util.ts` (в `firewall/host.ts` нельзя: он импортирует `render.ts`, получился бы цикл). Хелпер `sh` и неэкранирующая копия в `updates/controller.ts` переведены на неё.

### 6. [x] Чтение `applied` и черновика продублировано и делается по-разному

- Где: `SELECT body FROM drafts WHERE id = 'applied'` в `server/src/incidents/routes.ts` (2 места), `server/src/monitoring/scheduler.ts`, `server/src/notifier/deadman.ts`, `server/src/notifier/queue.ts`, `server/src/scheduler/ingress-reload.ts`. Черновик голым `JSON.parse` читается в `server/src/firewall/routes.ts:17`.
- Суть: готовая функция `appliedTopology(db)` уже есть в `server/src/backup/run.ts:68`. Часть мест разбирает топологию через `parseStoredTopology` (вычищает старые поля `maintenance.windows` и `notifications.telegram`), часть — голым `JSON.parse`. Если в `parseStoredTopology` добавится нормализация, эти места её не получат.
- Исправление: перенести `appliedTopology` в `server/src/topology/types.ts` рядом с `parseStoredTopology`, добавить такую же функцию для черновика и заменить все копии.
- Проверка: существующие тесты; grep по SELECT находит только саму функцию.
- Сделано (ветка fix/audit): `storedTopology(db, 'applied' | 'topology')` и `appliedTopology` в `topology/types.ts`; `backup/run.ts` реэкспортирует `appliedTopology`. Заменены копии в incidents, monitoring, notifier, ingress-reload, firewall, plan и topology routes.

## Можно улучшить

### 7. [x] Расписание бэкапов работает по UTC, но в интерфейсе это не сказано

- Где: `server/src/backup/cron.ts` (используются `getHours` и `getDay` часов процесса); в `installer/templates/orbit.compose.yaml` TZ не задан, значит UTC. Поле в `console/src/Backups.tsx:129`, «Следующий запуск» в `Backups.tsx:226` показывается сырым ISO с `Z`.
- Сценарий: администратор вводит `0 3 * * *`, рассчитывая на 3:00 по Москве, а бэкап идёт в 6:00 по Москве.
- Исправление: в `console/src/text.ts` к подписи поля добавить «(UTC)», `next_run` показывать через `toLocaleString`. Окна обслуживания уже переводятся из местного времени в ISO (`normalizeWindow`), их не трогать.
- Сделано (ветка fix/audit).

### 8. [x] Длинное уведомление Telegram при сбое отправляется заново целиком

- Где: `server/src/notifier/queue.ts`, цикл по `parts` в `tick`.
- Сценарий: сообщение длиннее 4096 символов разбито на 2 части. Часть 2 упала (сеть или 429), строка уходит на повтор, и часть 1 приходит в чат второй раз.
- Исправление: хранить номер последней отправленной части в строке очереди (новая колонка, миграция) или принять это поведение и написать комментарий `shortcut:`.
- Сделано (ветка fix/audit): комментарий `shortcut:`. Миграция не делалась: она повышает `user_version`, и откат образа Orbit после неё не стартует («БД новее известных миграций»).

### 9. [x] Функция `msg` скопирована в 16 файлов

- `const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))`. Экспортировать один раз и импортировать: около −15 строк.
- Сделано (ветка fix/audit): `msg` в `server/src/util.ts`, 16 копий сервера заменены (функции `msg` в консоли другие).

### 10. [x] Ответы 502 и 503 при перезапуске Komodo выкидывают администратора из сессии

- Где: `server/src/komodo/client.ts`, `getUser` (около строки 368); вызывается из `authenticate` в `server/src/auth/index.ts` раз в 30 с.
- Сценарий: при обновлении Komodo (A13) Core перезапускается, nginx отвечает 502, сессия удаляется, и администратору приходится заново входить с 2FA посреди обновления.
- Исправление: возвращать null только на 401 и 500 (на неверный JWT Komodo отвечает 500), на 502, 503 и 504 бросать ошибку. Тест на каждый код.
- Сделано (ветка fix/audit): 502–504 бросают `KomodoError`, прочие не-200 по-прежнему null (безопасный исход). Запрос в это время получает ошибку, сессия остаётся.

### 11. [x] Пометки «не проверено на стенде» устарели

- Где: 30 TODO, см. `grep -rn "TODO" server/src modules console/src`. Подтверждено на стенде: форма ответа ListVariables (`docs/m2/stand-results.md:44`), создание alerter `orbit` в A7 (`docs/m5/stand-results.md:54`). Пометки в `server/src/komodo/client.ts` около строк 221 и 333–348 устарели.
- Исправление: сверить каждую пометку с `docs/m*/stand-results.md` и снять подтверждённые. Остальные оставить.
- Сделано (ветка fix/audit): сняты ListVariables, DeployStackIfChanged без изменений, `_id.$oid` Update, права группы по `_id`, ListAlerters, GetAlerter, CreateAlerter, `requires: "None"` (2), login панели. Осталось 19 пометок, на стенде они не подтверждены (CreateServiceUser и CreateApiKeyForServiceUser в m1 проверены только по docs.rs).

### 12. [x] Пользователи панели молча обрезаются на 100 тысячах

- Где: `modules/remnawave/hooks/lib/panel.ts`, `listUsernames` (цикл до `start < 100_000`).
- Исправление: если после цикла `total` больше собранного, вызывающий код (`options`) возвращает `degraded` с сообщением, что список неполный.
- Сделано (ветка fix/audit): `listUsernames` возвращает `{names, complete}`.

## Что проверено и замечаний не вызвало

Вход и лимиты попыток, защита от CSRF (Origin), мастер первого запуска; одноразовые токены бэкапов и приём файлов потоком; приёмники `/hooks` (секреты через `timingSafeEqual`), защита от выхода за пределы пути; применение UFW (таймер отката, подтверждение, повторы); `controller-upgrade.sh` и `controller-restore.sh` (снимки, откат по шагам, дамп удаляется на любом выходе); установщик; копия базы через `VACUUM INTO`; шаблоны (секреты как `[[VAR]]`, параметры модулей ограничены схемами); консоль без `innerHTML`; подключение серверов; хуки bedolaga; проба мониторинга (socks); очередь уведомлений; планировщики.

## Не проверялось

Глубоко не читались: `server/src/render/context.ts`, `server/src/topology/validate.ts`, `server/src/plan/plan.ts`, `server/src/incidents/engine.ts`, `server/src/monitoring/gatus.ts` и `collect.ts`, хуки remnawave кроме install, grant и options, логика экранов консоли. Они покрыты эталонными и модульными тестами. Стенд и CI не запускались: тесты `orbit-backup.sh` на Windows пропускаются (см. память «Backup script tests CI-only»).
