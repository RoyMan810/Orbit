# Рендерер: контракт контекста для авторов модулей

Шаблон роли (`*.hbs`) рендерится Handlebars в строгом режиме (`strict`, `noEscape`, только встроенные хелперы): неизвестная переменная роняет рендер (`RenderError`). Логику топологии считает ядро, шаблон только подставляет и перебирает; одни и те же шаблоны работают для 1 и для 10 серверов.

Контекст (тип `RenderContext` в `context.ts`):

- `server.id`, `server.address`: сервер, на котором рендерится роль (`address` может быть `null`);
- `role`: имя роли; `module.id`, `module.version`, `module.config`: параметры модуля из топологии (секретов там нет);
- `module.config`: с подставленными `default` из `config_schema` модуля; `role_config`: параметры этого экземпляра роли (`servers[].role_config.<роль>`, схема в `roles.<роль>.config_schema` манифеста) тоже с `default`; без схемы `{}`;
- `placed_roles`: для каждой известной роли список id серверов топологии, где она стоит (пусто, если не размещена): `{{#if placed_roles.[subscription-page]}}`; `local_roles`: то же для этого сервера, булево (`{{#if local_roles.panel}}`);
- `domains`: все домены топологии, ключ → домен (`{{domains.panel}}`);
- `secrets`: имя из `stack.secrets` роли → `[[<МОДУЛЬ>_<ИМЯ>]]` (`{{secrets.APP_SECRET}}`). Значение подставит Komodo из секретной Variable; в `environment` стека те же секреты попадают в `.env` строками `ИМЯ=[[VARIABLE]]`;
- `endpoints[<capability>]` и `endpoints.roles.<роль>`: адрес роли с `expose`, которая выдаёт эту возможность (`provides` роли или модуля). Правило R2: поставщик на том же сервере → `http://127.0.0.1:<порт>`, на другом → `https://<домен domain_key>`. Для имён с точкой: `{{endpoints.[remnawave.api]}}`;
- `ingress` (только у роли `ingress`): `type` и `sites[]` = `{domain, domain_key, upstream, kind, role, module, allow, restricted, routes}` для всех `expose` ролей сервера, включая controller (Orbit, Komodo); отсортированы по домену. `allow` непуст только у сайтов контроллера (адреса администратора), иначе `null`;
  - `routes[]` = `{path, upstream, strip_prefix}`: маршруты по путям на домене сайта, заданные в манифесте как `expose.routes: [{path, role, strip_prefix?}]` (`path` по шаблону `^/([A-Za-z0-9._~-]+/)+$`: не `/`, без `; { } " $` и пробелов, в одном expose уникален; routes допустимы только у expose вида http и webhook, у ws ошибка загрузки; `role` из того же модуля, должна иметь `expose`, стоять на том же сервере, иначе R4). `upstream` = `http://127.0.0.1:<порт первого expose роли-цели>`. Порядок: длинные пути раньше; без маршрутов `[]`. Ingress-модуль обязан вывести для каждого маршрута отдельный location перед корневым; при `strip_prefix` префикс `path` срезается до передачи (nginx: `proxy_pass <upstream>/;`), иначе путь передаётся как есть. ingress-nginx рисует маршруты в видах сайта http и webhook; ingress-caddy обязан рисовать то же;
- `admin_allow_from`: адреса администратора.

`stack.env_template` (путь к шаблону): если задан, `environment` стека рендерится из него и заменяет автоматические строки по `stack.secrets`; секреты в нём как `{{secrets.ИМЯ}}`. `stack.hook_secrets`: секреты только для хуков роли (хук получает их на входе); в `.env` не попадают. Если хук возвращает такой секрет в `secrets`, ядро сразу создаёт или обновляет Variable `<МОДУЛЬ>_<ИМЯ>` (так сохраняется токен, выпущенный в `wire`).

Имя стека Komodo: `<serverId>-<роль>`. Имя секретной Variable: `variableName(moduleId, секрет)`, например `REMNAWAVE_APP_SECRET`.

Golden-тесты: эталоны лежат в `<каталог модуля>/test/golden/<фикстура>/<сервер>/<стек>/<файл>` (`_environment`: строки environment). Обновить: `UPDATE_GOLDEN=1 npm test`, изменения эталонов смотрите в ревью.

## Поля манифеста для плана и применения (T5)

- файл стека `on_change`: `redeploy` (по умолчанию; compose-файл всегда так), `restart` (с `services`: перезапуск этих сервисов через `config_files[].requires: Restart`) или `reload` (команда `stack.reload`, контейнер не перезапускается);
- `stack.reload: {service, command}`: выполняется как `cd <run_directory> && docker compose -p <project> exec -T <service> sh -c '<command>'` через терминал Komodo. Строка берётся только из манифеста;
- `stack.reload: {host_command}` (вместо service и command): `cd <run_directory> && <host_command>` в терминале сервера; для служб, чью перезагрузку ведёт скрипт стека (ingress-nginx: `sh ./certs.sh reload`);
- роль `requires_address: true` (по умолчанию false): у сервера с такой ролью должен быть корректный адрес (IPv4, IPv6 или имя хоста), иначе ошибка R1 до применения;
- `stack.scheduled_reload: {host_command}`: планировщик раз в сутки выполняет `cd <run_directory> && <host_command>` в терминале каждого сервера applied-топологии с этой ролью (у ingress роль берётся из модуля `ingress-<тип>` сервера). Вывод: `reloaded` (в журнал как succeeded), `unchanged` (журнал не пишется), `issue-failed` (failed). Ядро имён модулей не знает;
- смена типа ingress на сервере (`servers[].ingress`): стек `<сервер>-ingress` один, а `run_directory` и `project_name` у модулей разные, поэтому вместо `stack.update` план даёт один опасный шаг `ingress.switch` (с перезапуском), затем запись файлов нового стека, `DeployStack`, reload и хуки. Применение: `GetStack` (прежняя конфигурация), `DestroyStack` (освобождает 80/443; файлы и тома остаются), `UpdateStack` новой конфигурацией; после деплоя `curl -sk --resolve <домен>:443:127.0.0.1` по каждому домену сайтов сервера (код кроме 000 = отвечает, до 5 попыток). Нет ответа: откат (`DestroyStack` нового, `UpdateStack` прежней конфигурации, `DeployStack`), итог failed; сбой посреди отката или прерывание = unknown, повтор применения доводит до желаемого;
- роль `restart_dangerous: true`: шаги, перезапускающие роль, требуют `confirm_dangerous` при применении (ТЗ 5).

Хуки получают на stdin `{hook, module, role, server, context, secrets}` (secrets только из `stack.secrets` и `stack.hook_secrets` роли), отвечают JSON `{status: ok|degraded|fail, message?, secrets?, options?}`; код выхода 0 успех, 10 исход неизвестен, иное ошибка.
- Хук `options` (CR-18) только читает и возвращает `options: {<имя свойства config_schema верхнего уровня>: [{const, title}]}` (формат `oneOf` JSON Schema; например `{config_profile: [{const: '<uuid>', title: 'Default'}]}`). Консоль (`applyOptions`) подставляет список в `oneOf` поля. При `degraded` отдаётся `options: {}`, поле остаётся свободным вводом. Маршрут `/api/modules/:id/options` при `degraded` отдаёт и `message` хука.
- `stack.pre_deploy` (манифест): шаблон Handlebars команды shell, рендерится ядром в одну строку (хелпер `sh` экранирует значение для shell) и кладётся в `config.pre_deploy {path:'', command, shell_mode:true}` стека; изменение даёт шаг stack.update.
- Хелпер `b64` (рядом с `sh`): base64 значения, для многострочных данных в pre_deploy (команда сворачивается в одну строку).
- Хелпер `eq`: строгое равенство двух значений, `{{#if (eq module.config.run_mode "webhook")}}`.
- `stack.admin_secrets: true`: в контекст попадает `admin_secrets` в форме config модуля со ссылками `[[VARIABLE]]` на заданные writeOnly-поля (`admin_secrets.custom_certs.<домен>.key`; пусто, если секрета нет), чтобы pre_deploy мог их использовать (K3). Смена rev такого секрета, как и смена только pre_deploy, даёт деплой (`force`) без пометки «перезапуск» (compose и .env не менялись, K6) и `reload`, если у стека он есть.
- `stack.post_deploy`: то же после `compose up` (`config.post_deploy`, проверено на стенде M2; рабочий каталог run_directory);

### Хук grant и requires[].secret (CR-22)

Потребитель возможности объявляет в `requires[]` (роли или модуля) необязательные `secret` (имя секрета UPPER_SNAKE) и `scopes` (права; ядро их не толкует). Секрет потребителя это Variable `variableName(<модуль потребителя>, secret)`; в шаблоны он попадает как обычный (`{{secrets.ИМЯ}}`), если роль перечислила его в `stack.secrets`. Генерацию хуком install и `variable.create` ядро для него не планирует.

Если Variable ещё нет, план ставит шаг `<стек потребителя>:hook:grant:<ИМЯ>` перед шагами потребителя (после развёртывания и wire поставщика). Поставщик: размещённая роль, которая provides возможность (expose не требуется; R6 и план ищут одинаково); локальная выигрывает. Хук grant поставщика получает стандартный вход (`secrets` по правилам роли-поставщика) плюс `grant: {capability, scopes, consumer: {module, role, server}}` и отвечает `{status: 'ok', secret: '<значение>'}`; ядро сразу сохраняет значение в Variable потребителя. Значение не попадает в журнал и события. Код 10: исход неизвестен. Нет хука grant у поставщика: ошибка проверки топологии R6.

Ограничение: Variable одна на модуль, поэтому scopes берутся как объединение (уникально, по алфавиту) у всех размещённых ролей модуля с тем же `requires[].secret`. Токен выпускается один раз: при смене scopes позже он сам не перевыпускается (чтобы выдать новый набор, удалите Variable потребителя и примените план; прежний токен с тем же именем хук удалит).

Имена Variable секретов администратора (writeOnly) должны быть уникальны среди всех модулей: проверка при сохранении черновика (400 с путями полей); имена доменов в `custom_certs` ingress-nginx и ingress-caddy только в нижнем регистре.

Ограничения смены ingress: если после прерванной смены вернуть в черновике прежний тип ingress, план даст обычный stack.update без DestroyStack нового проекта, и тот может держать 80/443 (проверить на стенде; до проверки после прерванной смены сначала довести её повтором). Имя токена grant строится по роли-потребителю, а Variable одна на модуль: если при повторной выдаче потребителем окажется другая роль модуля, токен с прежним именем останется в панели.

## Секреты от администратора (writeOnly, ADR 0004)

Поле `config_schema` модуля с `writeOnly: true` (на любой глубине, в том числе значение внутри словаря `additionalProperties`, например `certs.<домен>.key`) это секрет, который вводит администратор. Код модуля не нужен: Console рисует поле пароля по схеме.

- Имя секрета: путь полей через `_`, всё кроме `[A-Za-z0-9]` заменяется на `_`, UPPER_SNAKE: `bot_token` → `BOT_TOKEN`, `certs.panel.example.com.key` → `CERTS_PANEL_EXAMPLE_COM_KEY`. Variable Komodo: `variableName(модуль, имя)`, например `BEDOLAGA_BOT_TOKEN`. Чтобы роль получила секрет в `.env`, имя перечисляется в `stack.secrets` роли (подстановка `{{secrets.BOT_TOKEN}}` как у обычных секретов).
- `PUT /api/draft` вырезает значение из топологии до записи в БД и пишет его в секретную Variable от имени администратора; в черновике остаётся маркер `{"$secret": "set", "rev": <мс>}`. Пустое или пропущенное поле = «не менять» (остаётся маркер прошлого черновика). `GET /api/draft` отдаёт только маркер.
- `contentEncoding: "base64"` у поля: в Variable кладётся base64 введённого текста (Komodo отвечает 400 на управляющие символы, K4; так хранится PEM-ключ). Без него значение с управляющими символами отклоняется ответом 400.
- Проверка схемы считает маркер заданным значением; `required` (в том числе в `if/then`) по writeOnly-полю без значения даёт ошибку «Задайте «<title>» в форме модуля <id>».
- План: Variable уже создана при сохранении, поэтому `variable.create` и хук install по такому секрету не планируются (install не должен его выдавать). Komodo `DeployStackIfChanged` не видит смену секретной Variable (K1), поэтому смена `rev` относительно применённой топологии даёт роли, у которой секрет в `stack.secrets`, принудительный деплой «перезапуск» (опасный при `restart_dangerous`).
- В `module.config` шаблонов writeOnly-поле остаётся маркером: значение берите через `secrets`, не через `module.config`.
