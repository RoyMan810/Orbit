# M8: отправка конфигурации в приватный Git-репозиторий и чтение обратно

Дата: 24.12.2026. ТЗ: 4.4, 5, 16.3. Источники читались через инструмент, который пересказывает страницы; цитаты ниже взяты из его выдачи, важные перед решением стоит открыть по ссылке.

Условные пометки: **да** подтверждено источником; **не подтверждено** источника не нашёл (это не опровержение).

## Вывод

Рекомендация по умолчанию: **git CLI + openssh-client в образе, SSH deploy key (ed25519) с правом записи, ключ создаёт Orbit, ключ хоста администратор подтверждает при настройке, без `--force`**.

Доводы:

- один способ для GitHub, GitLab, Gitea, Forgejo и своего сервера (нужен только SSH);
- приватный ключ не покидает Orbit, в интерфейсе копируют только открытый;
- у GitHub ключ ограничен одним репозиторием и не истекает, у GitLab доступен на Free (project access token на gitlab.com платный);
- не нужны API поставщика и новые npm-зависимости.

Минусы: порт 22 бывает закрыт (у GitHub есть `ssh.github.com:443`); защиту приватности репозитория ключом проверить нельзя (см. п. 6); deploy key может переписать историю, если ветка не защищена.

| № | Подпункт | Статус |
|---|---|---|
| 1 | Права и сроки | частично: GitHub и GitLab подтверждены, Gitea/Forgejo частично |
| 2 | Чем отправлять | частично: точный прирост образа не измерен |
| 3 | Подлинность сервера, передача секретов | подтверждено |
| 4 | Чужие коммиты и ошибки push | частично: тексты отказов поставщиков не подтверждены официально |
| 5 | Недоступность | подтверждено по документации, поведение на стенде не проверено |
| 6 | Проверка приватности | частично: надёжно доказать приватность общим способом нельзя |
| 7 | Безопасный импорт | подтверждено по документации, рецепт на стенде не проверен |

## Доказательства

### 1. Способы доступа и минимальные права

| Способ | Один репозиторий | Переписать историю | Защита ветки | Срок |
|---|---|---|---|---|
| GitHub deploy key (write) | да | да, если ветка не защищена | обход не описан; в rulesets есть отдельный bypass `DeployKey` | не истекает |
| GitHub fine-grained PAT (`Contents: write` + `Metadata: read`) | да, по выбору репозиториев | да, если ветка не защищена | по правам владельца (не подтверждено) | любой, возможен `none`; политика организации может ограничить |
| GitLab deploy key (RW) | нет: один ключ можно включить в нескольких проектах (ключ Orbit включают в одном) | да, если force push разрешён | пускают, только если ключ добавлен в «Allowed to push and merge» и владелец имеет доступ | можно задать дату |
| GitLab project access token (`write_repository`) | да | по роли и настройке ветки | по роли | по умолчанию не более 365 дней |
| Gitea deploy key (write) | ключ репозитория (не подтверждено цитатой) | зависит от защиты ветки | можно добавить в allowlist | не подтверждено |
| Gitea token `write:repository` | **не подтверждено** ограничение одним репозиторием (у Forgejo есть «Specific repositories») | по правам владельца | по правам владельца | не подтверждено |

GitHub deploy keys, <https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys>:
«Deploy keys only grant access to a single repository», «read-only by default», «Deploy keys are credentials that don't have an expiry date», и предупреждение: «Deploy keys with write access can perform the same actions as an organization member with admin access» (или collaborator в личном репозитории).

GitHub PAT, <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens>:
«Each token can be further limited to only access specific repositories», «Infinite lifetimes are allowed but may be blocked by a maximum lifetime policy», «GitHub automatically removes personal access tokens that haven't been used in a year»; организация может требовать одобрения. `GET /repos/{owner}/{repo}` относится к Metadata: <https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>.

GitHub защита веток: «By default, GitHub blocks force pushes on all protected branches» (<https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches>). Защищённые ветки в приватных репозиториях перечислены у Pro, Team, Enterprise, но не у Free (<https://docs.github.com/en/get-started/learning-about-github/githubs-plans>). Rulesets: `DeployKey` среди `actor_type` для bypass (<https://docs.github.com/en/rest/repos/rules>).

GitLab deploy keys, <https://docs.gitlab.com/user/project/deploy_keys/>: «A read-write deploy key can read from, and write to, the repository», «Shareable between multiple projects», «Deploy keys belong to a specific user» (блокировка владельца отключает ключ), Tier: Free, Premium, Ultimate. Защищённая ветка: «the creator of the deploy key must have access to the branch»; <https://docs.gitlab.com/user/project/repository/branches/protected/>: «You can push to a protected branch with a deploy key», «The default branch for your repository is protected by default».

GitLab project access token, <https://docs.gitlab.com/user/project/settings/project_access_tokens/>: «On GitLab.com, project access tokens require a Premium or Ultimate subscription»; на Self-Managed «available with any license»; без даты срок 365 дней. Область: «write_repository: Grants read and write access (pull and push)» (<https://docs.gitlab.com/security/tokens/access_token_scopes/>).

Gitea: <https://docs.gitea.com/usage/access-control/protected-branches>: «Each action has its own allowlist of users, teams and deploy keys with write access». Токены: <https://docs.gitea.com/development/api-usage> (`read:`/`write:`, `public-only`; ограничение одним репозиторием и срок не описаны). Forgejo: <https://forgejo.org/docs/latest/user/authentication/token-scope/>: «limited to the repositories selected». В результатах поиска всплыл advisory про write deploy key и LFS в Gitea 1.25.5 (<https://github.com/advisories/GHSA-rh79-75qm-gwjr>), детали не проверял.

### 2. Чем отправлять

| Вариант | Оценка |
|---|---|
| git CLI + openssh-client | Один код для всех поставщиков, SSH и HTTPS. Цена: размер образа |
| isomorphic-git | Документация описывает только HTTPS: «Git does all its authentication using HTTPS Basic Authentication» (<https://isomorphic-git.org/docs/en/authentication>). Поддержка SSH **не подтверждена**. Последний релиз v1.45.16 от 21.12.2026 (<https://github.com/isomorphic-git/isomorphic-git/releases>), то есть проект живой. Новая npm-зависимость |
| REST API | Отдельный клиент на каждого поставщика, только токены (deploy key в REST не используется), свой сервер с «голым» git не покрыт. API коммитов подробно не изучал |

Размеры (Debian trixie, amd64, Installed-Size). Node 26: вариант по умолчанию trixie (<https://raw.githubusercontent.com/nodejs/docker-node/main/versions.json>); какая база у закреплённого в Dockerfile digest, проверить на стенде.

| Пакет | КБ |
|---|---|
| git 2.47.3 (<https://packages.debian.org/trixie/git>) | 49 154 |
| libperl5.40 (<https://packages.debian.org/trixie/amd64/libperl5.40>) | 29 322 |
| perl-modules-5.40 (<https://packages.debian.org/trixie/perl-modules-5.40>) | 19 993 |
| openssh-client 10.0p1 (<https://packages.debian.org/trixie/openssh-client>) | 5 011 |

git зависит от `perl`, поэтому прирост будет порядка 100 МБ или больше (плюс git-man, libcurl и прочее; сумму не измерял). `ca-certificates` и `ssh-client` у git только в Recommends: при `--no-install-recommends` перечислить явно.

**Подводный камень в нашем Dockerfile.** Там `USER 10001:10001` без записи в `/etc/passwd`. `ssh` вызывает `getpwuid(getuid())` и при отсутствии пользователя пишет «No user exists for uid» и завершается с кодом 255 (<https://raw.githubusercontent.com/openssh/openssh-portable/V_10_0_P1/ssh.c>). Нужен `useradd --uid 10001`. Права ключа: режим `077` должен быть нулевым у владельца-процесса, иначе «Permissions ... are too open» (<https://raw.githubusercontent.com/openssh/openssh-portable/V_10_0_P1/authfile.c>); 600 и владелец 10001 подходят.

### 3. Подлинность сервера и секреты

SSH (<https://man.openbsd.org/ssh_config>): при `StrictHostKeyChecking=yes` ssh «will never automatically add host keys»; `accept-new` добавляет новые ключи автоматически; `BatchMode=yes` отключает запросы; `IdentitiesOnly=yes` берёт только заданный ключ.

Отпечатки Ed25519:

- GitHub `SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU` (<https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints>);
- GitLab.com `SHA256:eUXGGm1YGsMAS7vkcx6JOJdOGHPem5gQp4taiCfCLB8` (<https://docs.gitlab.com/user/gitlab_com/>).

Предложение: при настройке Orbit получает ключ хоста (`ssh-keyscan`), показывает отпечаток, администратор подтверждает, дальше `yes`. Зашивать ключи поставщиков в образ не надо (устаревают, свой сервер всё равно не покрыт). Порт 443 у GitHub: хост `ssh.github.com` (<https://docs.github.com/en/authentication/troubleshooting-ssh/using-ssh-over-the-https-port>), в known_hosts запись `[ssh.github.com]:443`.

Ключ передаётся через `GIT_SSH_COMMAND`, «interpreted by the shell» (<https://git-scm.com/docs/git>): в строке только пути самого Orbit, никакого ввода пользователя.

HTTPS с токеном (запасной путь):

- `GIT_ASKPASS`: git запускает программу и читает пароль из stdout (<https://git-scm.com/docs/gitcredentials>); скрипт печатает переменную окружения, токен не попадает в argv, URL и `.git/config`. `credential.helper=""` сбрасывает список помощников (там же), иначе помощник может сохранить токен.
- Вариант: `http.extraHeader` через `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`, которые добавляются в конфигурацию процесса (<https://git-scm.com/docs/git-config>).
- Свой УЦ: `http.sslCAInfo`, он же `GIT_SSL_CAINFO` (там же). `GIT_SSL_NO_VERIFY` не использовать.
- Трассировка: git по умолчанию скрывает «Authorization:» (`GIT_TRACE_REDACT`, <https://git-scm.com/docs/git>). Всё равно не включать trace и вычищать URL с userinfo из сообщений.

### 4. Чужие коммиты и ошибки

`git push` «refuses to update a remote ref that is not an ancestor»; `--force-with-lease=<ref>:<expect>` перезаписывает, только если на сервере ровно `<expect>`. Формы без значения «experimental» и обесцениваются фоновым fetch (<https://git-scm.com/docs/git-push>).

| Поведение | Плюсы и минусы |
|---|---|
| Остановиться и показать расхождение | Ничего не теряется, но экспорт стоит до действия человека |
| **Коммит поверх вершины удалённой ветки** (рекомендую) | История сохраняется, `--force` не нужен, посторонние файлы (README) остаются. Ручные правки файлов Orbit заменяются, но видны в истории; показывать предупреждение, если вершина не равна последнему отправленному SHA |
| Принудительная перезапись | Теряет чужую историю, ломается на защищённой ветке. Не делать |

ТЗ 5 («вручную не правится») допускает второй вариант; выбор за заказчиком.

Пустой репозиторий или нет ветки: `ls-remote --exit-code` даёт код 2, «no matching refs» (<https://git-scm.com/docs/git-ls-remote>); тогда коммит без родителя. Защищённая ветка: обычный push ключом может быть отвергнут (см. п. 1), это показывается администратору.

Разбор `push --porcelain`: строка `<flag>\t<from>:<to>\t<summary> (<reason>)`, `!` = отказ; «rejected» git не отправлял (не fast-forward), «remote rejected» отказал сервер (хук, настройки), «remote failure» нет отчёта (<https://git-scm.com/docs/git-push>). Причины в git 2.47.3: `non-fast-forward`, `fetch first`, `stale info`, `remote failed to report status` (<https://raw.githubusercontent.com/git/git/v2.47.3/transport.c>).

Классы ошибок (запускать с `LC_ALL=C`; неизвестное показывать как есть, «исход неизвестен»):

| Класс | Признак | Подтверждение |
|---|---|---|
| Нет доступа (SSH) | `Permission denied (publickey).` | [GitHub](https://docs.github.com/en/authentication/troubleshooting-ssh/error-permission-denied-publickey) |
| Нет доступа (HTTPS) | `Authentication failed for '...'`, `returned error: 403` | первое: [remote-curl.c](https://raw.githubusercontent.com/git/git/v2.47.3/remote-curl.c); второе не подтверждено |
| Нет репозитория | HTTPS `repository '...' not found`; SSH `Repository not found` | HTTPS: remote-curl.c; SSH не подтверждено |
| Нет сети | `Could not resolve host`, `Connection timed out`, `unable to access` | `unable to access` есть в remote-curl.c; строки ssh не подтверждены |
| Подменён ключ хоста | `Host key verification failed` | не подтверждено |
| Non-fast-forward | `!` + `[rejected]` (`fetch first` / `non-fast-forward`) | transport.c |
| Хук или защита ветки | `!` + `[remote rejected]` + причина от сервера, строки `remote:` | общий вид: git-push; тексты GitHub (`GH006`), GitLab (`You are not allowed to push code to protected branches`), Gitea не разбирать как контракт |
| Push protection GitHub | `[remote rejected]`, строки `remote:` с типом секрета и путём | пример вывода: [docs](https://docs.github.com/en/code-security/secret-scanning/working-with-secret-scanning-and-push-protection/working-with-push-protection-from-the-command-line); код `GH013` виден только в сообществе, не подтверждён |

Достаточно кодом различать: не прошёл `ls-remote`/`fetch` (доступ или сеть, по stderr), `[rejected]` (повторить fetch и коммит), `[remote rejected]` (показать строки `remote:` администратору).

Push protection репозитория «Requires GitHub Secret Protection»; пользовательская защита описана для публичных репозиториев (<https://docs.github.com/en/code-security/concepts/secret-security/about-push-protection>).

### 5. Недоступность сервера

- SSH: `ConnectTimeout`, `ServerAliveInterval`, `ServerAliveCountMax` (<https://man.openbsd.org/ssh_config>).
- HTTPS: перенос прерывается, если скорость ниже `http.lowSpeedLimit` дольше `http.lowSpeedTime` (<https://git-scm.com/docs/git-config>).
- `GIT_TERMINAL_PROMPT=0`: git не спрашивает в терминале (<https://git-scm.com/docs/git>).
- Поверх всего внешний таймаут процесса в Node (`execFile` с `timeout`, например 60 с). Убивает ли он дочерний ssh, проверить на стенде.
- Очередь: применение конфигурации не должно ждать Git и падать из-за него. Хранить один признак «не отправлено», одна отправка за раз, повтор с растущей паузой. Накопленные ревизии сливаются в один коммит с текущим состоянием и номерами ревизий в сообщении. Если нужен коммит на каждую ревизию, отправлять снимки из журнала по порядку (дороже; решает заказчик).
- Статус в интерфейсе: «отправлено ревизией N» / «отстаёт с ...», не «ок» по умолчанию.

### 6. Приватен ли репозиторий

- Общий способ: анонимный `git ls-remote https://host/path.git` (без конфигов, помощников и запросов). **Успех = репозиторий читается всем**, экспорт блокировать. Неудача приватности не доказывает: сеть, другой HTTPS-адрес у своего сервера, HTTPS выключен, GitLab `internal` (виден авторизованным пользователям инстанса). HTTPS-адрес из SSH-адреса выводится только эвристикой.
- API: GitHub отдаёт `private`/`visibility` (<https://docs.github.com/en/rest/repos/repos#get-a-repository>), но нужен токен с Metadata read. GitLab: `visibility` = `private|internal|public`, без авторизации только публичные проекты (<https://docs.gitlab.com/api/projects/>). Deploy key в REST не работает, поэтому API в варианте по умолчанию не использовать.
- Предложение: анонимная проверка при настройке и перед отправкой плюс явное подтверждение администратора «репозиторий приватный». В интерфейсе честно: «публичный доступ не обнаружен».

### 7. Безопасное чтение при импорте

- Не делать checkout и не клонировать с рабочим деревом: bare-репозиторий во временном каталоге, свой `GIT_DIR`, удалить после операции. «it is safe to clone ... and inspect them»; опасны чужие `.git` с конфигом и хуками (<https://git-scm.com/docs/git>, SECURITY).
- Хуки берутся из `$GIT_DIR/hooks` или `core.hooksPath` (<https://git-scm.com/docs/githooks>), из репозитория не копируются.
- `.gitattributes` только называет filter, сам фильтр задаётся в конфигурации; smudge работает при checkout (<https://git-scm.com/docs/gitattributes>). Без checkout и с пустыми конфигами не выполняется.
- Submodules: `--no-recurse-submodules` (<https://git-scm.com/docs/git-fetch>).
- Симлинки и submodule: по `git ls-tree` принимать только режим `100644` (не `120000`, не `160000`).
- Читать `git cat-file blob`, размер заранее `git cat-file -s` (предел, например 1 МиБ на файл). `--depth=1 --no-tags` ограничивает объём; клиентского лимита на размер fetch я не нашёл (не подтверждено), поэтому таймаут и при желании tmpfs.
- `transfer.fsckObjects=true`: fetch прерывается на повреждённых и опасных объектах, но это не карантин (<https://git-scm.com/docs/git-config>).
- `safe.directory` не нужен (каталог создаёт сам Orbit); `safe.bareRepository=explicit` совместим с явным `GIT_DIR` (там же).
- `protocol.allow=never` + `protocol.ssh.allow=always` (там же: `ext` опасен). URL проверять: только `ssh://` или `user@host:path` (и `https://`, если выбран HTTPS), не начинается с `-`.
- YAML из репозитория это недоверенный ввод: та же проверка схемой, что и в интерфейсе, затем черновик и план.

## Точный набор команд и окружения (вариант по умолчанию, проверен на стенде M8 с Gitea: docs/m8/stand-results.md, E2)

Ключ: `ssh-keygen -t ed25519 -N "" -C orbit-export -f $SECRETS/git_ed25519` (600). Ключ хоста: `ssh-keyscan -t ed25519 [-p PORT] HOST`, после подтверждения в `known_hosts`.

```sh
export LC_ALL=C
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_DIR="$TMP/repo.git" GIT_INDEX_FILE="$TMP/index"
export GIT_AUTHOR_NAME=Orbit GIT_AUTHOR_EMAIL=orbit@localhost
export GIT_COMMITTER_NAME=Orbit GIT_COMMITTER_EMAIL=orbit@localhost
export GIT_SSH_COMMAND="ssh -F /dev/null -i $SECRETS/git_ed25519 -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$KNOWN_HOSTS -o GlobalKnownHostsFile=/dev/null -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
export GIT_CONFIG_COUNT=4
export GIT_CONFIG_KEY_0=protocol.allow     GIT_CONFIG_VALUE_0=never
export GIT_CONFIG_KEY_1=protocol.ssh.allow GIT_CONFIG_VALUE_1=always
export GIT_CONFIG_KEY_2=core.hooksPath     GIT_CONFIG_VALUE_2=/dev/null
export GIT_CONFIG_KEY_3=transfer.fsckObjects GIT_CONFIG_VALUE_3=true

git init -q --bare "$GIT_DIR"
export GIT_WORK_TREE="$TMP/empty"; mkdir "$GIT_WORK_TREE"   # иначе update-index --force-remove: «must be run in a work tree» (стенд M8)
git ls-remote --exit-code "$URL" refs/heads/main        # 0 есть ветка, 2 нет; прочее ошибка
git fetch -q --depth=1 --no-tags --no-recurse-submodules "$URL" refs/heads/main

# отправка
git read-tree FETCH_HEAD                                # пропустить, если ветки нет
git ls-files -z -- komodo | git update-index -z --force-remove --stdin   # убрать исчезнувшие toml
h=$(git hash-object -w --stdin < topology.yaml)
git update-index --add --cacheinfo "100644,$h,topology.yaml"
t=$(git write-tree)                                     # равно FETCH_HEAD^{tree}: коммит не нужен
c=$(git commit-tree "$t" -p FETCH_HEAD -m "orbit: revision N")   # без -p для пустого репозитория
git push --porcelain "$URL" "$c:refs/heads/main"        # [rejected] -> повторить с fetch

# импорт
git ls-tree FETCH_HEAD -- topology.yaml                 # требовать 100644 blob
git cat-file -s FETCH_HEAD:topology.yaml                # предел размера
git cat-file blob FETCH_HEAD:topology.yaml
```

Имя ветки `main` взято для примера; в настройке либо поле «ветка», либо определять через `ls-remote --symref URL HEAD`.

## Что это меняет в ТЗ

Обязательных изменений нет. Возможные уточнения (через CR, по решению заказчика): в 16.3 указать способ доступа (SSH deploy key), поведение при чужих коммитах и слиянии накопленных ревизий. В образ добавляются git, openssh-client, ca-certificates и пользователь 10001.

## Запасной вариант

Если SSH недоступен (порт закрыт, поставщик только HTTPS): тот же git CLI, HTTPS и токен через `GIT_ASKPASS` (GitHub fine-grained PAT, GitLab project token на платном или self-managed, токен отдельного служебного пользователя Gitea). Добавлять, когда понадобится. Таблицу 21.1 ТЗ в рамках задачи не читал.

## Что проверить на стенде

Нужны: Docker на orbit-ctl, тестовые репозитории (локальный Gitea/Forgejo; по разрешению заказчика приватные на GitHub и GitLab).

1. База закреплённого digest и фактический прирост образа после `apt-get install --no-install-recommends git openssh-client ca-certificates`.
2. `ssh` под uid 10001 с `useradd` и без него.
3. Весь набор команд: `ls-files`/`update-index --force-remove` в bare-репозитории, пустой репозиторий, отсутствующая ветка, push коммита из shallow-репозитория, повтор без изменений.
4. Реальные тексты stderr и porcelain: чужой ключ, ключ read-only, нет репозитория, нет сети, сменившийся ключ хоста, non-fast-forward, защищённая ветка, отклоняющий pre-receive хук.
5. Обрыв сети во время push: срабатывают ли таймауты, не остаётся ли процесс ssh.
6. Deploy key на защищённой ветке в Gitea и GitLab; GitHub Free: есть ли защита у приватного репозитория.
7. Анонимный `ls-remote` на публичном и приватном репозитории каждого поставщика.
8. Импорт репозитория с симлинком, submodule, `.gitattributes` и большим файлом.
