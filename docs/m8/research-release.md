# M8: публикация, подпись и проверка релиза Orbit

Исследование от 24.12.2026. Только чтение документации и кода, на стенде и пробном релизе ничего не проверялось.

## Вывод

### Рекомендация

1. Три образа в ghcr.io, публикация из GitHub Actions с `GITHUB_TOKEN`. Пакеты вручную сделать публичными (по разу на образ).
2. Релиз GitHub с включённой неизменяемостью. Ассеты: `get.sh`, `orbit-installer-<ver>.tar.gz` (install.sh и templates с зашитыми `ghcr.io/...@sha256:...`), `SHA256SUMS`, `SHA256SUMS.sig`.
3. Подпись: один ключ Ed25519, подписывается только `SHA256SUMS`. Проверка: `openssl pkeyutl -verify` на сервере, `crypto.verify` из `node:crypto` в контроллере. Новых зависимостей нет.
4. Приватный ключ хранится у владельца вне GitHub. Порядок выпуска: CI собирает образы и создаёт черновик релиза, владелец подписывает `SHA256SUMS` локально, прикладывает подпись и публикует.
5. Новые версии: существующий `latestRelease` в `server/src/updates/versions.ts`, плюс проверка подписи `SHA256SUMS` перед тем, как предложить обновление.

### Запасной вариант

Без своего ключа: `actions/attest` для образов и архива плюс неизменяемый релиз (аттестация релиза создаётся сама). Это самый малый объём кода вообще (ноль строк проверки), но сервер и контроллер подпись не проверяют: доверие держится на HTTPS и аккаунте GitHub. Проверить вручную можно только свежим `gh`. Брать, если заказчик не готов хранить ключ и считает пункт ТЗ 17 «Релизы Orbit подписываются» выполненным без автоматической проверки.

В таблице ТЗ 21.1 запасной вариант для этой темы не искался (ТЗ целиком не читался по условию задачи).

### По подпунктам

| № | Подпункт | Статус |
|---|---|---|
| 1 | ghcr: публикация, видимость, анонимный pull, цена | подтверждено; лимиты анонимного pull ghcr не подтверждены |
| 2 | Digest и `docker save/load` | частично: сохранение digest зависит от хранилища образов |
| 3 | Варианты подписи | подтверждено в основном; офлайн-проверка cosign не подтверждена |
| 4 | `curl \| sh` | подтверждено; подпись при первой установке почти ничего не добавляет |
| 5 | Доставка файлов, immutable releases | подтверждено |
| 6 | Проверка новых версий | подтверждено |
| 7 | Защита CI | в основном подтверждено, всё бесплатно для публичного репозитория |

## Доказательства

### 1. ghcr.io и Docker Hub

Источник по ghcr: [Working with the Container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

- `GITHUB_TOKEN` годится: «`GITHUB_TOKEN` to publish packages associated with the workflow repository». Нужно `permissions: packages: write`.
- Первая публикация: «When you first publish a package, the default visibility is private».
- Анонимный pull: «You can also access public container images anonymously».
- Метка: «we recommend adding the label `org.opencontainers.image.source` to your `Dockerfile`». Сейчас её нет ни в одном из трёх Dockerfile.
- Слой до 10 GB.
- Публичным делается вручную: Package settings, Danger Zone, Change visibility. «Once you make a package public, you cannot make it private again» ([настройка видимости](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)). Там же: связанный с репозиторием пакет наследует права, но не видимость.
- Цена: «GitHub Packages usage is free for public packages»; «Container image storage and bandwidth for the Container registry is currently free», об изменении предупредят минимум за месяц ([billing](https://docs.github.com/en/billing/concepts/product-billing/github-packages)).
- Лимиты анонимного pull из ghcr: не подтверждено (на двух страницах выше числа нет).
- Docker Hub на 24.12.2026: без входа «100 per IPv4 address or IPv6 /64 subnet» за 6 часов, Personal 200 ([usage](https://docs.docker.com/docker-hub/usage/)).

Для Orbit ghcr проще: не нужен отдельный аккаунт и секрет, и `fetchDigest` в `versions.ts` уже умеет ghcr анонимно.

### 2. Digest

- `docker/build-push-action`: выход `digest`, «the digest of the pushed image»; есть также `imageid` и `metadata` ([README](https://github.com/docker/build-push-action)).
- Для публичного репозитория «provenance attestations with `mode=max` are automatically added to the image» ([Docker docs](https://docs.docker.com/build/ci/github-actions/attestations/)). Вывод (не цитата): `digest` тогда указывает на index, а не на одиночный manifest. Закреплять надо именно то, что вернул выход; `provenance: false` убирает это, если мешает.
- «The containerd image store is the default storage backend for Docker Engine 29.0 and later on fresh installations»; обновлённые установки остаются на overlay2 ([containerd image store](https://docs.docker.com/engine/storage/containerd/)). То есть в поле встретятся оба хранилища.
- save/load: участник moby thaJeztah в [moby/moby#22011](https://github.com/moby/moby/issues/22011) (комментарий от 02.10.2026): с containerd store после `docker image save`/`load` digest и `RepoDigests` сохраняются, «identical to the image that's pushed»; без него известен только digest конфигурации образа. Это комментарий в issue, не документация.
- Следствие: сверять файл по manifest digest или по Image ID на двух хранилищах нельзя одним значением. То, что `.Id` в classic store равен config digest, а в containerd store manifest digest, по официальной документации не подтверждено (найдено только в сторонних PR).
- Что делает код сейчас: `server/src/updates/controller.ts` берёт `.Id` после `docker load` на том же хосте и сверяет с ним в `controller-upgrade.sh`. Это защищает от подмены тега между загрузкой и запуском, но не проверяет, что файл выпущен разработчиком: ожидаемого значения извне нет.
- Чем сверять файл: SHA-256 самого tar-файла из подписанного `SHA256SUMS`. Не зависит от хранилища. Файл релиза должен быть «under 2 GiB» ([about releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)); суммарный размер и трафик не ограничены. Текущий `MAX_IMAGE_BYTES` равен 3 GiB, реальный размер tar не измерялся.

### 3. Подпись

Пакеты в стандартных репозиториях:

| Инструмент | Ubuntu 24.04 (noble) | Debian 13 (trixie) | Источник |
|---|---|---|---|
| cosign | в списке серий нет (есть с 26.04: 2.6.2-1) | 2.5.0-2+b5 | [Launchpad](https://launchpad.net/ubuntu/+source/cosign), [Debian](https://packages.debian.org/search?keywords=cosign&searchon=names&suite=all&section=all) |
| gh | 2.45.0, universe | 2.46.0-3 | [Launchpad](https://launchpad.net/ubuntu/+source/gh), [Debian](https://packages.debian.org/search?keywords=gh&searchon=names&exact=1&suite=all&section=all) |
| minisign | 0.11-1, universe | 0.12-1 | [Launchpad](https://launchpad.net/ubuntu/+source/minisign), [Debian](https://packages.debian.org/search?keywords=minisign&searchon=names&suite=all&section=all) |

`gh attestation` появился в 2.49.0 ([релиз](https://github.com/cli/cli/releases/tag/v2.49.0): «introduces the `attestation` command set»), `gh release verify` и `verify-asset` в [2.81.0](https://github.com/cli/cli/releases/tag/v2.81.0). Значит, `gh` из репозиториев обоих дистрибутивов не подходит: нужен apt-репозиторий GitHub.

#### (а) cosign keyless через GitHub OIDC

- Проверка: `cosign verify-blob <file> --bundle ... --certificate-identity=... --certificate-oidc-issuer=...` ([verify](https://docs.sigstore.dev/cosign/verifying/verify/)).
- На чистом сервере: в noble пакета нет, ставить бинарь с GitHub, а его самого надо проверить (цепочка TUF в [инструкции](https://docs.sigstore.dev/cosign/system_config/installation/)).
- Офлайн: не подтверждено (на странице verify отдельной офлайн-команды для keyless нет).
- Долгоживущего ключа нет; доверие к OIDC GitHub, то есть захват репозитория или workflow даёт валидную подпись. Ротация не нужна.

#### (б) GitHub artifact attestations

- «Public repositories: Artifact attestations are available for all current GitHub plans» ([actions/attest](https://github.com/actions/attest)). Права: `id-token: write`, `attestations: write`, `artifact-metadata: write`. Для образа: `subject-name` без тега, `subject-digest`, опционально `push-to-registry`.
- `actions/attest-build-provenance` с v4 обёртка: «new implementations should use `actions/attest` instead» ([README](https://github.com/actions/attest-build-provenance)).
- Для публичных репозиториев используется Sigstore Public Good Instance с открытым журналом; «artifact attestations are *not* a guarantee that an artifact is secure»; SLSA v1.0 Build Level 2 ([concepts](https://docs.github.com/en/actions/concepts/security/artifact-attestations)).
- Вход в `gh`: без `--bundle` нужен, с `--bundle` проверка входа отключена: `cmdutil.DisableAuthCheckFlag(verifyCmd.Flags().Lookup("bundle"))` ([verify.go v2.108.0](https://raw.githubusercontent.com/cli/cli/v2.108.0/pkg/cmd/attestation/verify/verify.go); запрос на работу без токена [cli/cli#11803](https://github.com/cli/cli/issues/11803)).
- Офлайн: `gh attestation download`, `gh attestation trusted-root`, затем `verify --bundle --custom-trusted-root`; «You will not know if key material has been revoked since you last generated the trusted root file» ([offline](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/verify-attestations-offline)).
- Без `gh`: бандлы отдаёт REST `/repos/{o}/{r}/attestations/{digest}`. [Документация](https://docs.github.com/en/rest/repos/attestations) требует пользователя с read-доступом; запрос без токена к `cli/cli` 24.12.2026 вернул список (`bundle: null`, есть `bundle_url`), но это не документированное поведение. Проверка такого бандла через cosign: не подтверждено, не искалось в исходниках.
- Утечка и ротация: как у (а).

#### (в) cosign со своим ключом

- `cosign verify --key cosign.pub <image>` ([verify](https://docs.sigstore.dev/cosign/verifying/verify/)). Те же проблемы с установкой cosign на noble, плюс свой ключ и пароль. Преимуществ перед openssl для Orbit нет.

#### (г) Свой ключ, подпись `SHA256SUMS`

| | openssl Ed25519 | `ssh-keygen -Y` | minisign |
|---|---|---|---|
| Пакет на сервере | `install.sh` уже ставит `openssl` при отсутствии | openssh-client (наличие на чистых образах не проверено) | apt, universe |
| Проверка в контроллере (Node) | `node:crypto`, штатно | надо разбирать формат SSHSIG или класть бинарь в образ | разбор формата или бинарь |
| Офлайн | да | да | да |
| Отзыв и срок ключа | своими средствами | `valid-before`, файл отзыва `-r` | нет в просмотренной странице |

- openssl: «The option -rawin must be used with these algorithms with no -digest specified», вход только файлом, читается целиком ([pkeyutl 3.0](https://docs.openssl.org/3.0/man1/openssl-pkeyutl/)). Команды:
  `openssl pkeyutl -sign -inkey key.pem -rawin -in SHA256SUMS -out SHA256SUMS.sig`
  `openssl pkeyutl -verify -pubin -inkey orbit.pub -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig`
- ssh-keygen: `-Y sign`/`-Y verify`, allowed signers, namespace «used to prevent signature confusion» ([man](https://man.openbsd.org/ssh-keygen.1)).
- minisign: подписанный trusted comment против отката версии, ключ зашифрован паролем ([сайт](https://jedisct1.github.io/minisign/)).
- Node: `crypto.verify(null, data, publicKey, signature)` для Ed25519. Дословную цитату со страницы [nodejs.org/api/crypto](https://nodejs.org/api/crypto.html) получить не удалось (обрезка), проверить тестом.

Где ключ и чем грозит утечка (для (в) и (г)):

- Ключ вне GitHub (рекомендуется): зашифрован паролем (`openssl genpkey -algorithm ed25519 -aes256`), копия на внешнем носителе. Захват аккаунта GitHub тогда не позволяет выпустить релиз, который примет установленный контроллер.
- Ключ в секрете environment: удобнее, но это преимущество пропадает.
- Утечка: злоумышленнику нужны ещё и права на репозиторий, чтобы раздать подписанный файл по штатному адресу; при загрузке файлом достаточно уговорить администратора.
- Ротация: в Orbit зашиты два открытых ключа (рабочий и запасной, запасной лежит отдельно). Новый ключ приезжает релизом, подписанным действующим. Уже установленный контроллер, получивший только скомпрометированный ключ, отозвать удалённо нечем: переустановка или ручная замена.
- Потеря ключа без запасного: обновления перестают проходить проверку.

### 4. Что проверяет установщик при `curl | bash`

Честная модель угроз:

- Скрипт скачан по HTTPS с github.com. Кто может подменить скрипт (аккаунт GitHub, TLS), тот подменит и открытый ключ в нём. Проверка подписи внутри такого скрипта при первой установке от этого не защищает.
- Защита, которая реально есть: HTTPS; неизменяемый релиз (ассет нельзя заменить задним числом); digest образов внутри архива (подмена тега в ghcr не действует).
- Подпись даёт гарантию там, где ключ получен раньше или другим каналом: обновления из контроллера (ключ уже зашит), ручная проверка с отпечатком ключа из независимого источника.

Как делают официальные установщики:

- [get.docker.com](https://get.docker.com/): предлагает сначала прочитать скрипт и `--dry-run`; тело обёрнуто в функцию «so that we have some protection against only getting half the file during "curl | sh"»; проверки подписи самого скрипта нет.
- [komodo setup-periphery.py v2.3.4](https://raw.githubusercontent.com/moghtech/komodo/v2.3.4/scripts/setup-periphery.py): бинарь качается `curl -f`, контрольные суммы и подписи не проверяются.
- cosign: [инструкция](https://docs.sigstore.dev/cosign/system_config/installation/) требует проверять бинарь вручную до использования.

Рабочая схема:

```
get.sh (ассет релиза, всё тело в функции)
  скачать orbit-installer-<ver>.tar.gz, SHA256SUMS, SHA256SUMS.sig
  openssl pkeyutl -verify (ключ зашит в get.sh)
  sha256sum -c --ignore-missing SHA256SUMS
  распаковать, exec bash install.sh "$@" </dev/tty
  (install.sh: образы по зашитым digest)
```

- Это `| bash`, не `| sh`: `install.sh` использует `pipefail`, массивы, `[[ ]]`.
- Интерактивность: в `curl | bash` stdin занят скриптом, поэтому `ask()` с `[ -t 0 ]` умрёт «терминала нет». `</dev/tty` при запуске `install.sh` решает это без правки `ask()`. Без управляющего терминала (cloud-init) перенаправление упадёт: сначала проверить `{ : </dev/tty; } 2>/dev/null`, иначе запускать без него.
- Команда в документации должна быть с `-f`: `curl -fsSL https://github.com/<o>/<r>/releases/latest/download/get.sh | sudo bash`.

### 5. Релиз GitHub

- Адрес: `releases/latest/download/<asset>` ([linking](https://docs.github.com/en/repositories/releasing-projects-on-github/linking-to-releases)). `get.sh` должен внутри ссылаться на свой тег (`releases/download/vX.Y.Z/...`), иначе между запросами может выйти новый релиз.
- Immutable releases ([concepts](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)): «Git tags cannot be moved», «Release assets cannot be modified or deleted»; заголовок, описание, признаки pre-release и latest редактируются; создание «automatically generates a release attestation»; имя тега нельзя использовать повторно даже после пересоздания репозитория.
- Включается в Settings репозитория, «Enable release immutability», действует только на новые релизы ([how-to](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/establish-provenance-and-integrity/prevent-release-changes)). Вывод: ассеты и подпись прикладывать к черновику до публикации.
- Проверка: `gh release verify <tag>`, `gh release verify-asset <tag> <path>` ([docs](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/verifying-the-integrity-of-a-release)). Нужен ли вход и есть ли офлайн-режим: не подтверждено.
- Фактически работает на `cli/cli`: API вернул `immutable: true` и `digest` у ассета v2.108.0.

### 6. Проверка новых версий

- `GET /repos/{o}/{r}/releases/latest`: «the most recent non-prerelease, non-draft release, sorted by the created_at attribute», где `created_at` это дата коммита релиза ([REST releases](https://docs.github.com/en/rest/releases/releases?apiVersion=2022-11-28)). Исправление старой ветки может оказаться «latest»: сравнивать версии (`isOlder` уже есть) или задавать `make_latest`. В схеме ответа есть `immutable` и `assets[].digest`.
- Без токена «60 requests per hour», считается по IP ([rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)). Проверки раз в сутки укладываются; обработка `RateLimitError` в `versions.ts` есть.
- ETag: `if-none-match` даёт `304`, но 304 не тратит лимит только если «the request was made while correctly authorized with an `Authorization` header» ([best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)). Без токена ETag для лимита бесполезен, не делать.
- Альтернатива через ghcr: `HEAD /v2/<repo>/manifests/<tag>` уже в `fetchDigest`, но список версий и заметки релиза проще взять из Releases. Лимиты ghcr не подтверждены.

### 7. Защита CI

- Actions по полному SHA: «helps mitigate the risk of a bad actor adding a backdoor»; права `GITHUB_TOKEN` по умолчанию только чтение, повышать по job ([secure use](https://docs.github.com/en/actions/reference/security/secure-use)). Сейчас в `ci.yml` `@v4`, права `contents: read`.
- Dependabot: экосистемы `github-actions`, `npm`, `docker` поддерживаются ([ecosystems](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories)); комментарий с версией рядом с SHA обновляется ([changelog](https://github.blog/changelog/2022-10-31-dependabot-now-updates-comments-in-github-actions-workflows-referencing-action-versions/)). Для `docker` security updates не поддерживаются.
- Rulesets (в том числе для тегов) доступны в публичных репозиториях на GitHub Free ([about rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets); формулировка получена из поисковой выдачи по docs.github.com, при прямом чтении страницы плашка доступности не попала в текст).
- Environment: на Free, Pro, Team «required reviewers are only available for public repositories»; деплой можно ограничить шаблоном тегов ([environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)). Владелец один: «prevent self-review» не включать, иначе одобрить будет некому. При ручной подписи и публикации черновика environment не обязателен.

## Что это меняет в ТЗ

Изменения смысла не обязательны, нужны уточнения (CR на усмотрение заказчика):

- ТЗ 17: что значит «подписываются»: Ed25519-подпись `SHA256SUMS`, ключ у владельца, проверка в `get.sh` и при обновлении контроллера; границу гарантии при первой установке записать честно.
- ТЗ 13: реестр ghcr.io; при загрузке файлом сверять SHA-256 файла с подписанным `SHA256SUMS` (сейчас внешней проверки нет). Решить, обязательна ли подпись для локальной сборки.
- ТЗ 16.1: команда `curl ... | sudo bash`.

Сопутствующие работы (вне исследования): метка `org.opencontainers.image.source` в трёх Dockerfile; заменить `DEFAULT_ORBIT_IMAGE`; перевести пробу и образ бэкапа с локальной сборки на готовые образы (шаблоны модулей, метки хеша `orbit.probe.sha256`, `orbit.backup.sha256`); LICENSE и CHANGELOG.

## Что проверить на стенде и пробном релизе

Пробный релиз (нужно разрешение на тег и публикацию пакетов; тег неизменяемого релиза повторно не использовать):

1. Публикация трёх образов с `GITHUB_TOKEN`, ручное переключение в public, `docker pull` по digest без входа с чистой VM.
2. Что возвращает `outputs.digest` при включённом provenance и принимает ли его `fetchDigest` и `docker pull`.
3. Immutable release: черновик, ассеты, подпись, публикация; `gh release verify`, нужен ли вход.
4. Размер `docker save` образа Orbit (предел ассета 2 GiB).

Стенд (снимки и разрешение заказчика):

5. Чистые Ubuntu 24.04 и Debian 13: `openssl pkeyutl -verify -rawin` с подписью, сделанной на машине владельца (в том числе openssl из Git for Windows); та же подпись в `node:crypto` внутри образа.
6. `curl | sudo bash`: вопросы через `/dev/tty`, запуск с параметрами (`bash -s -- --orbit-domain ...`), запуск без терминала.
7. `docker save`/`load` на Docker 29 с containerd store и с overlay2: `.Id`, `RepoDigests`, имя образа при сохранении по `tag@digest`; проходит ли сверка `ORBIT_IMAGE_ID` в `controller-upgrade.sh`.
