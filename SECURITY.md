[Русский](#политика-безопасности) · [English](#security-policy)

# Политика безопасности

## Сообщить об уязвимости

Не открывайте публичный issue. Используйте приватный отчёт GitHub: вкладка **Security → Report a vulnerability** в этом репозитории. Мы ответим в течение 7 дней.

Укажите: версию Orbit, шаги воспроизведения, ожидаемое и фактическое поведение, оценку последствий. Не присылайте пароли, токены и ключи, даже для проверки. Опишите, что видите, и мы запросим нужное отдельно.

## Поддерживаемые версии

После выпуска 1.0 исправления получает только последний выпуск Orbit (последний релиз на GitHub). Исправления выходят новым релизом, старые версии не исправляются. Обновитесь через раздел «Обновления» в интерфейсе.

## Модель доверия

- **Контроллер имеет полный доступ ко всем серверам.** На каждом сервере работает агент Komodo, который выполняет команды, поступающие от контроллера. Взлом контроллера означает доступ ко всем серверам.
- **Вход.** В Orbit и Komodo входит только администратор. Вход требует двухфакторный код (TOTP). Других учётных записей и ролей нет.
- **Доступ по адресам.** Сайт Orbit по умолчанию открыт с любого адреса: его защищают пароль и двухфакторный код. Интерфейс Komodo и веб мониторинга (у него нет своего входа) снаружи закрыты для всех. Если в «Настройках», раздел «Доступ», задан список адресов администратора, Orbit и веб мониторинга открыты только этим адресам, а Orbit ещё и подключённым серверам. Интерфейс Komodo список открывает, только если у установки есть отдельный домен Komodo. Komodo серверам не показывается: с адреса ноды в интернет выходят и клиенты VPN. Агенты серверов подключаются по своим парам ключей. Приёмники событий и передача копий открыты для всех адресов и защищены секретом или одноразовым кодом в адресе.
- **Подбор пароля.** Не больше 5 неудачных попыток за 15 минут с одного адреса (IPv6: с одной подсети /64) и на одно имя. Устройство, с которого уже входили с кодом, получает подписанную cookie на 180 дней и считается отдельно, поэтому чужой перебор не закрывает вход администратору. Новый браузер без этой cookie чужой перебор закрыть может: войдите с прежнего устройства или перезапустите Orbit на контроллере (`docker restart orbit-orbit-1`), это обнуляет счётчики. Cookie отдельно не отзывается.
- **Файрвол.** Входящий трафик на серверах закрыт правилами UFW. Откуда разрешён SSH, администратор выбирает при включении управления файрволом: с указанных адресов или с любого. Порт управления ноды открыт только адресу панели.
- **Секреты.** Пароли, токены и ключи хранятся в секретах Komodo и в каталоге секретов контроллера. В Git, журнал и логи они не попадают.
- **Образы и модули.** Образы закреплены по digest. Модули принимаются только после ревью.

## Как проверить подпись релиза

Каждый релиз подписан ключом владельца. Установщик и Orbit проверяют подпись перед установкой и обновлением. Проверить файлы можно вручную:

```bash
gh release download v1.1.0 -R RoyMan810/Orbit -p SHA256SUMS -p SHA256SUMS.sig
openssl pkeyutl -verify -pubin -inkey installer/keys/release.pub.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig
sha256sum -c --ignore-missing SHA256SUMS
```

`openssl` должен вывести `Signature Verified Successfully`, `sha256sum` для каждого файла `OK`. Если подпись не сходится, файлы не устанавливайте и сообщите через приватный отчёт.

**Важно.** При первой установке подпись не защищает от подмены `get.sh`: он загружается по HTTPS с GitHub, и тот, кто может его подменить, подменит и ключ внутри него. Подпись защищает обновления и ручную проверку файлов, когда ключ получен заранее.

## Что делать при подозрении на взлом

Действуйте быстро. Смена секретов описана в [docs/secrets.md](docs/secrets.md) (на русском). Там перечислены порядок и последствия каждой смены.

### Взлом контроллера

1. Закройте доступ к контроллеру: ограничьте порт 443 правилами UFW или оставьте только свой адрес. Это остановит дальнейшее проникновение, но не отменяет смену секретов.
2. Считайте все серверы скомпрометированными. Через контроллер можно выполнить команду на каждом из них.
3. Смените секреты по [docs/secrets.md](docs/secrets.md): пароль администратора Komodo и 2FA, пароль базы и ключи сессий Komodo, токены и ключи панели, ключи нод, пароли баз панели и бота, токен бота Telegram, ключ шифрования бэкапов, ключ экспорта в Git, секреты приёмников событий.
4. Проверьте журнал Orbit и историю действий Komodo. Удалите чужие токены в панели и Komodo.
5. Восстанавливайте контроллер только из копии, снятой до взлома. Копия старше смены секретов вернёт отозванные ключи, поэтому после восстановления смените секреты повторно.
6. Если вы считаете, что проблема в самом Orbit, сообщите через приватный отчёт.

### Взлом одного сервера

1. Считайте сервер скомпрометированным. На нём работает агент Komodo с полным доступом к этому серверу.
2. Уберите сервер: «Серверы», страница этого сервера, кнопка «Убрать сервер», затем примените план. Если связи с сервером нет, кнопка называется «Забыть сервер». Остановите агент на сервере (служба `periphery`), если он ещё на связи.
3. Смените секреты, которые были на этом сервере: ключ нод `SECRET_KEY` и пароли баз на нём, API-токен панели и токен страницы подписки, если они там работали, ключ бота, если бот там. Порядок и последствия — в [docs/secrets.md](docs/secrets.md). Если на сервере делались бэкапы, замените ключ бэкапов («Настройки» → «Заменить ключ», затем подтвердите, что сохранили новый): туда мог попасть служебный ключ. Он открывает копии сервисов всех серверов, но не копии контроллера.
4. Проверьте правила UFW и журнал сервера. Новый агент подключается только новой командой из интерфейса.
5. Если сервер был точкой наблюдения, назначьте другую на экране «Мониторинг», «Откуда проверять», и примените план: Orbit должен проверять сервисы с другого адреса.

---

# Security policy

## Report a vulnerability

Do not open a public issue. Use a private GitHub report: **Security → Report a vulnerability** in this repository. We will respond within 7 days.

Include the Orbit version, steps to reproduce, the expected and the actual behaviour, and your assessment of the impact. Do not send passwords, tokens or keys, even for verification. Describe what you see; we will ask for anything else separately.

## Supported versions

After the 1.0 release, only the latest release of Orbit (the latest release on GitHub) receives fixes. Fixes come as a new release; older versions are not patched. Update in the "Updates" section of the interface.

## Trust model

- **The controller has full access to all servers.** Each server runs a Komodo agent that executes commands sent by the controller. A compromised controller means access to every server.
- **Login.** Only the administrator logs in to Orbit and Komodo. Login requires a two-factor code (TOTP). There are no other accounts and no roles.
- **Access by address.** By default the Orbit site is open from any address: it is protected by a password and a two-factor code. The Komodo interface and the monitoring web page (which has no login of its own) are closed from outside. If the administrator's address list is filled in "Настройки" (Settings), section "Доступ" (Access), Orbit and the monitoring page are open only to these addresses, and Orbit also to the connected servers. The list opens the Komodo interface only if the installation has a separate Komodo domain. Server agents connect with their own key pairs. Event receivers and backup transfers are open to all addresses and protected by a secret or a one-time code in the address.
- **Password guessing.** At most 5 failed attempts per 15 minutes from one address (IPv6: one /64 subnet) and for one user name. A device that has already logged in with a code gets a signed cookie for 180 days and is counted separately, so guessing by others does not lock the administrator out. The cookie cannot be revoked on its own.
- **Firewall.** Incoming traffic on the servers is closed by UFW rules. When firewall management is turned on, the administrator chooses where SSH is allowed from: the listed addresses or any address. The node management port is open only to the panel's address.
- **Secrets.** Passwords, tokens and keys are stored in Komodo secrets and in the controller's secrets directory. They do not go to Git, the journal or the logs.
- **Images and modules.** Images are pinned by digest. Modules are accepted only after review.

## How to verify the release signature

Each release is signed with the owner's key. The installer and Orbit check the signature before installing or updating. You can check the files yourself:

```bash
gh release download v1.1.0 -R RoyMan810/Orbit -p SHA256SUMS -p SHA256SUMS.sig
openssl pkeyutl -verify -pubin -inkey installer/keys/release.pub.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig
sha256sum -c --ignore-missing SHA256SUMS
```

`openssl` must print `Signature Verified Successfully`, and `sha256sum` must print `OK` for each file. If the signature does not match, do not install the files and report it through a private report.

**Important.** During the first installation the signature does not protect against a replaced `get.sh`: it is downloaded over HTTPS from GitHub, and anyone who can replace it can also replace the key inside it. The signature protects updates and manual checks, when the key was received earlier.

## What to do if you suspect a compromise

Act quickly. Secret rotation is described in [docs/secrets.md](docs/secrets.md) (in Russian). It lists the order and the effects of each change.

### Controller compromise

1. Close access to the controller: restrict port 443 with UFW rules or leave only your own address. This stops further intrusion but does not replace secret rotation.
2. Treat all servers as compromised. The controller can run commands on every one of them.
3. Rotate the secrets following [docs/secrets.md](docs/secrets.md): the Komodo administrator password and 2FA, the Komodo database password and session keys, the panel tokens and keys, the node keys, the panel and bot database passwords, the Telegram bot token, the backup encryption key, the Git export key and the event receiver secrets.
4. Check the Orbit journal and the Komodo action history. Delete unknown tokens in the panel and in Komodo.
5. Restore the controller only from a copy made before the compromise. A copy older than a secret rotation brings back revoked keys, so rotate the secrets again after the restore.
6. If you think the problem is in Orbit itself, report it through a private report.

### Compromise of one server

1. Treat the server as compromised. It runs a Komodo agent with full access to that server.
2. Remove the server: "Серверы" (Servers), the page of this server, button "Убрать сервер" (Remove server), then apply the plan. If there is no connection to the server, the button is "Забыть сервер" (Forget server). Stop the agent on the server (the `periphery` service) if it is still connected.
3. Rotate the secrets that were on this server: the node key `SECRET_KEY` and the database passwords on it, the panel API token and the Subscription Page token if they were used there, the bot key if the bot runs there. The order and the effects are in [docs/secrets.md](docs/secrets.md). If the server made backups, replace the backup key ("Settings") and confirm that you saved the new one: the service key may have been exposed there. It opens the service copies of all servers, but not the controller copies.
4. Check the UFW rules and the server journal. A new agent connects only with a new command from the interface.
5. If the server was a monitoring point, assign another one on the "Мониторинг" (Monitoring) screen, "Откуда проверять" (Check from), and apply the plan, so that Orbit checks services from another address.
