# M4: исследование UFW, iptables-restore, systemd, Docker (для modules/firewall-ufw)

Дата: 2026-12-15. Уже проверено на стенде в M0, не переисследовалось: `docs/m0/stand-results.md` (фаза G, ч. 2, П9) и `docs/m0/П9.md`. Здесь только то, чего там нет.

Как проверялось: WebFetch страниц man и исходников (sources.debian.org, версия ufw 0.36.2-9, iptables 1.8.11-2). Context7 в сессии не был доступен как инструмент, поэтому через него ничего не сверялось. Страницы Ubuntu man (manpages.ubuntu.com), packages.ubuntu.com/search, git.netfilter.org и git.launchpad.net не ответили (таймаут или Anubis), вместо них использованы manpages.debian.org и sources.debian.org (те же версии ufw 0.36.2). Часть цитат получена через пересказ WebFetch (малая модель): строгая дословность гарантируется только для коротких кусков в кавычках; где пересказ противоречил стенду, приоритет у стенда.

## Вывод (по подпунктам задачи)

| # | Подпункт | Статус |
| --- | --- | --- |
| 1 | Синтаксис UFW, сравнение правил, delete/insert, comment, dry-run, reset | Подтверждено по man и исходнику. Нумерация v4/v6 при insert и формат `show added` и `status verbose` частично: только на стенде |
| 2 | Идемпотентность блока `:DOCKER-USER - [0:0]` в after.rules при `ufw reload` | Подтверждено для iptables-legacy и iptables-nft (1.8.11): объявление существующей пользовательской цепочки при `-n` очищает её. Для iptables 1.8.10 (Ubuntu 24.04) исходник не читался |
| 3 | systemd: постоянные юниты, OnActiveSec/OnBootSec, AccuracySec | Подтверждено по man. Критичная ловушка: `OnBootSec=` в прошлом срабатывает сразу при активации таймера |
| 4 | Docker: backend, DOCKER-USER, IPv6, inspect | Частично. Поле `FirewallBackend` подтверждено (API 1.49+). Backend по умолчанию iptables подтверждён стендом M0 (29.10.2) и текстом доков, а не явной фразой «default». UDP через conntrack: по man, не на стенде |
| 5 | Ubuntu 26.04 / Debian 13: версии ufw, установка по умолчанию, бэкенд | Версии подтверждены. «ufw установлен по умолчанию в Ubuntu Server» не подтверждено (доки: «disabled by default», про установку молчат). Debian: не установлен (не подтверждено прямой цитатой) |
| 6 | Проверка «порт закрыт» через `/dev/tcp` | Частично: синтаксис bash подтверждён, что Debian/Ubuntu bash собран с net-redirections, цитаты нет (флаг не отключён в debian/rules). DROP vs REJECT: политика по умолчанию DROP подтверждена; для правила `ufw deny` DROP выведен, не процитирован. UDP снаружи надёжно не проверить: логический вывод, цитаты нет |

## 1. UFW

### 1.1 Синтаксис

ufw(8) (https://manpages.debian.org/trixie/ufw/ufw.8.en.html, пакет 0.36.2-9):

```
ufw [--dry-run] [delete] [insert NUM] [prepend] allow|deny|reject|limit [in|out [on INTERFACE]]
    [log|log-all] [proto PROTOCOL] [from ADDRESS [port PORT | app APPNAME]]
    [to ADDRESS [port PORT | app APPNAME]] [comment COMMENT]
ufw [--dry-run] route [delete] [insert NUM] [prepend] allow|deny|reject|limit [in|out on INTERFACE]
    [log|log-all] [proto PROTOCOL] [from ADDRESS [port PORT | app APPNAME]]
    [to ADDRESS [port PORT | app APPNAME]] [comment COMMENT]
```

(Для обычного правила строка синтаксиса собрана по структуре man и цитате route; полная строка обычного правила дословно не выведена WebFetch, сверить `man ufw` на стенде.)

- "Both syntaxes support specifying a comment for the rule." Простая форма `ufw allow 25/tcp`, полная `ufw deny proto tcp from 10.0.0.0/8 to 192.168.0.1 port 25`.
- Для route: "ufw route allow in on eth0 out on eth1 to 12.34.45.67 port 80 proto tcp": порт относится к адресу `to`, то есть к порту контейнера после DNAT (согласуется со стендом M0: `ufw route allow ... port <порт контейнера>`).
- Forwarding для route настраивается отдельно в `/etc/ufw/sysctl.conf` (из man); на стенде M0 без `net.ipv4.ip_forward=1` Docker 29 не стартовал после перезагрузки.
- `ufw allow` без `proto`/адреса действует на оба стека: "Rules that match both IPv4 and IPv6 addresses apply to both IP versions."

### 1.2 Как ufw сравнивает правила (исходник src/common.py и src/backend_iptables.py, 0.36.2-9)

https://sources.debian.org/data/main/u/ufw/0.36.2-9/src/backend_iptables.py, функция `set_rule`:

```python
ret = UFWRule.match(r, rule)
if ret == 0 and not found and not inserted:
    found = True
    if not rule.remove:
        newrules.append(rule.dup_rule())
elif ret == -2 and rule.remove and rule.comment == '':
    # Allow removing a rule if the comment is empty
    found = True
elif ret < 0 and not rule.remove and not inserted:
    # If only the action is different, replace the rule if it's not to be removed.
    found = True
    modified = True
    newrules.append(rule.dup_rule())
else:
    newrules.append(r)
```

`UFWRule.match` (src/common.py): поля dport, sport, protocol, src, dst, v6, dapp, sapp, интерфейсы, direction, forward сравниваются сначала; затем: все совпало и `x.action == y.action and x.logtype == y.logtype and x.comment == y.comment` даёт 0; "Found exact match, excepting comment" (совпало всё кроме comment) даёт -2; иначе -1 (различается action/logtype). `fuzzy_dst_match` comment не сравнивает.

Следствия (вывод из кода, на стенде проверить):

| Операция | Результат |
| --- | --- |
| `ufw allow X comment 'a'`, правило X с comment 'a' уже есть | ret=0, found, not modified: «Skipping adding existing rule» (и «(v6)» для v6) |
| то же с другим comment 'b' | ret=-2 даёт `modified=True`, правило заменяется, comment обновляется; ответ «Rule updated». Man: "For existing rules, specifying a different comment updates the comment and specifying '' removes the comment (note, 'insert' and 'prepend' cannot be used to update the comment)." |
| `ufw allow X` без comment, существует X с comment 'a' | ret=-2 (comment '' != 'a'), не remove: считается изменением, comment СТИРАЕТСЯ (правило заменяется копией без comment). Опасно: повторный `allow` без comment затирает метку `orbit:` |
| `ufw delete allow X` (без comment), существует X с comment | ret=-2, `rule.comment == ''`: правило УДАЛЯЕТСЯ. Удаляет и с меткой, и без |
| `ufw delete allow X comment 'orbit:1'`, существует X без comment или с другим | ret=-2, comment не пуст: не удаляется, «Could not delete non-existent rule» |
| `ufw delete allow X comment 'orbit:1'`, comment совпадает | ret=0, удаляется |
| `ufw allow` vs `ufw deny` на тот же tuple (ret=-1) | существующее правило заменяется новым (action меняется на месте), не добавляется второе |
| `ufw insert N ...`, такое правило уже есть | «Skipping inserting existing rule» |

Для Orbit: удалять по точной спецификации с тем же comment (или без comment, если нужно удалить независимо от метки, но это затронет и чужое правило без метки с тем же tuple). Повторное применение того же правила всегда с тем же comment.

### 1.3 Нумерация, insert, prepend, delete

- Man: "ufw insert 3 deny to any port 22 from 10.0.0.135 proto tcp" (позиция 3); "ufw prepend deny from 1.2.3.4" (в начало списка своего IP-типа); "ufw delete 3"; "ufw delete deny 80/tcp".
- Man: "If you have IPv6 enabled and are deleting a generic rule that applies to both IPv4 and IPv6 (eg 'ufw allow 22/tcp'), deleting by rule number will delete only the specified rule. To delete both with one command, prefix the original rule with **delete**."
- Код: у `set_rule` свой список (`self.rules` для v4, `self.rules6` для v6), позиция проверяется по длине выбранного списка. То есть позиция в `insert NUM` по смыслу номер в списке своего стека. Как именно `insert NUM` отображается из сквозной нумерации `status numbered` для v6-правил, по коду не выведено: не подтверждено. На стенде проверить, прежде чем использовать insert при включённом IPv6.
- Номера сдвигаются после каждого delete; по номеру удалять нельзя без повторного чтения `status numbered`. Рекомендация для Orbit: delete по спецификации.

### 1.4 Отчёты и статус

- `ufw show added`: "The added report displays the list of rules as they were added on the command-line." Список отчётов из man: raw, builtins, before-rules, user-rules, after-rules, logging-rules, listening, added. Точный формат строк (`ufw allow 443/tcp comment 'orbit:test'`) на стенде M0 подтверждён частично (comment текстом); заголовок вывода и кавычки сверить на стенде.
- `ufw status verbose`: man: "Use **status verbose** for extra information." Содержимое (Logging, Default: deny (incoming)...) в man не процитировано: не подтверждено, снять вывод на стенде.
- `ufw status` не показывает правила из `*.rules` кроме ufw-managed: "`ufw status` only shows rules added with ufw" (ufw-framework(8)).
- `--dry-run`: man: "don't modify anything, just show the changes". Код: в `set_rule` ветка «Could not delete non-existent rule» при dry-run не срабатывает (`not self.dryrun`), то есть при `--dry-run` делит несуществующего правила ошибки не будет. Не использовать `--dry-run` как проверку существования правила.

### 1.5 Политики по умолчанию, IPv6, логи

- `/etc/default/ufw` (conf/ufw.defaults 0.36.2-9): `IPV6=yes`, `DEFAULT_INPUT_POLICY="DROP"`, `DEFAULT_OUTPUT_POLICY="ACCEPT"`, `DEFAULT_FORWARD_POLICY="DROP"`, `MANAGE_BUILTINS=no`. Комментарий: "Set to yes to apply rules to support IPv6 (no means only IPv6 on loopback accepted). You will need to 'disable' and then 'enable' the firewall for the changes to take affect."
- `ufw default deny incoming` -> `DEFAULT_INPUT_POLICY="DROP"` (код `set_default_policy`: deny даёт "DROP", reject даёт "REJECT", allow даёт "ACCEPT"). `ufw default deny routed` аналогично для `DEFAULT_FORWARD_POLICY` (имя переменной для routed выведено из структуры, не процитировано). Man: "Note that existing rules will have to be migrated manually when changing the default policy."
- Логи: "ufw defaults to a loglevel of 'low'".

### 1.6 reload, enable, состояние

- Состояние enabled: переменная `ENABLED` в `/etc/ufw/ufw.conf` (ufw-init-functions: `if [ "$ENABLED" = "yes" ] ...`; в `ufw_stop` без `--force` при `ENABLED != yes` stop не выполняется). Само значение `ENABLED=yes` в ufw.conf в этой выдаче не процитировано, но имя переменной подтверждено.
- Man: "When running **ufw enable** or starting **ufw** via its initscript, **ufw** will flush its chains. This is required so **ufw** can maintain a consistent state, but it may drop existing connections (eg ssh)." "By default, **ufw** will prompt when enabling the firewall while running under ssh. This can be disabled by using '**ufw --force enable**'."
- `ufw_reload` (ufw-init-functions, https://sources.debian.org/data/main/u/ufw/0.36.2-9/src/ufw-init-functions): before.init stop, `ufw_stop`, after.init stop, before.init start, `ufw_start`, after.init start; только при ENABLED=yes. `ufw_start` читает ENABLED, IPV6, MANAGE_BUILTINS.
- Порядок загрузки (ufw_start): 1) `before${type}.rules`, 2) `after${type}.rules`, 3) цепочки пользователя + `user${type}.rules`, 4) подключение `-A ufw-before-input -j ufw-user-input`, 5) политики по умолчанию. Каждый restore: `$exe-restore -n < "$FILE"`. Ошибка отсутствующего файла: `error="yes"`.
- `ufw reload` пересобирает цепочки ufw; цепочки Docker не трогает при `MANAGE_BUILTINS=no` ("By default, ufw only touches its own chains."); на стенде M0 DOCKER-USER переживал `ufw reload` и `disable/enable`.
- `ufw --force reset`: man: "Disables and resets firewall to installation defaults." Код `reset()`: для файлов user.rules, before.rules, after.rules, user6.rules, before6.rules, after6.rules выполняется `os.rename(i, "%s.%s" % (i, time.strftime("%Y%m%d_%H%M%S")))` в том же каталоге `/etc/ufw/` (пример `/etc/ufw/after.rules.20261215_101500`), потом копируются дефолты из share. Если бэкап с таким именем есть, "already exists. Aborting". ВАЖНО: reset также откатывает `after.rules`, то есть сносит блок DOCKER-USER; ufw.conf и /etc/default/ufw в список `.rules` не входят (Orbit не должен использовать reset как «очистку своих правил»).

## 2. Идемпотентность блока в after.rules при `ufw reload`

- ufw (ufw-init-functions): "The file uses `-n` on every restore. The literal string `--noflush` does not appear." Для before, after и user: `$exe-restore -n < "$AFTER_RULES"`. `-n` это короткая форма `--noflush` (iptables-restore(8): "Don't flush the previous contents of the table. If not specified, both commands flush (delete) all previous contents of the respective table." https://manpages.debian.org/trixie/iptables/iptables-restore.8.en.html). Сам man про объявления цепочек `:CHAIN` молчит.
- iptables-legacy, iptables/iptables-restore.c (1.8.11-2, https://sources.debian.org/data/main/i/iptables/1.8.11-2/iptables/iptables-restore.c), ветка `:`:
  ```c
  } else if ((buffer[0] == ':') && (in_table)) {
      if (cb->ops->builtin(chain, handle) <= 0) {
          if (noflush && cb->ops->is_chain(chain, handle)) {
              DEBUGP("Flushing existing user defined chain '%s'\n", chain);
              if (!cb->ops->flush_entries(chain, handle))
  ```
  То есть при noflush существующая пользовательская цепочка (DOCKER-USER) очищается, затем правила из блока добавляются заново: дубли не копятся.
- iptables-nft, iptables/nft.c `nft_chain_restore` (1.8.11-2): существующая цепочка не пересоздаётся, но ставится в очередь `__nft_rule_flush(h, table, chain, false, created)` (rules очищаются), `NFT_COMPAT_CHAIN_USER_ADD` пропускается, EEXIST не возвращается. xtables-restore.c: ветка `:` вызывает `cb->chain_restore` и игнорирует EEXIST. Итог: поведение то же (очистка + повторное наполнение).
- Для ip6tables: тот же код (ip6tables-restore в legacy, `xtables-restore` с семейством ip6 в nft); `after6.rules` грузится тем же `$exe-restore -n`. Явной проверки ip6 по исходникам не делали: считать идентичным, проверить на стенде.
- Побочный эффект: между `:DOCKER-USER - [0:0]` и новыми правилами пользовательские правила Docker в этой цепочке, добавленные не через after.rules, тоже стираются при каждом `ufw reload`. Это следует из flush: блок должен быть единственным владельцем DOCKER-USER (Docker своих правил в ней не держит; в 28.2.2 убран явный RETURN). Не подтверждено на стенде: цепочка DOCKER-USER в момент reload может пересоздаваться Docker (см. п. 4).
- Версия iptables на Ubuntu 24.04 (1.8.10) и 26.04: исходник не читался. Проверить на стенде: `ufw reload` 3 раза подряд и `iptables -S DOCKER-USER | wc -l` не растёт.

## 3. systemd

Источники: https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html, systemd.service.html, systemctl.html.

- `OnActiveSec=`: "Defines a timer relative to the moment the timer unit itself is activated." `OnBootSec=`: "Defines a timer relative to when the machine was booted up."
- Ловушка: "If a timer configured with `OnBootSec=` or `OnStartupSec=` is already in the past when the timer unit is activated," таймер "will immediately elapse and the configured unit is started." Про остальные директивы: "This is not the case for timers defined in the other directives." Следствие: `systemctl enable --now` для таймера с `OnBootSec=120` на сервере с аптаймом дни сработает немедленно и откатит правила. Для постоянного таймера безопасно: `OnActiveSec=` (срабатывает через N от активации, в том числе от активации при загрузке, если таймер включён в timers.target). Проверить на стенде.
- Что откат должен делать после перезагрузки: стенд M0 показал, что transient-таймер не переживает reboot. Постоянный `.timer` с `OnActiveSec=` и `WantedBy=timers.target` сработает через N после следующей загрузки, пока не будет отменён (`disable`). Вывод из man, не проверен на стенде. Это либо защита (нужна), либо нежелательный откат после подтверждения: подтверждение должно удалять юниты.
- `RemainAfterElapse=`: "If true, a timer will stay loaded, and its state remains queryable even after it elapsed", по умолчанию true; "If false, an elapsed timer unit that cannot elapse anymore is unloaded once its associated unit deactivated again." Для самоудаления: после срабатывания таймер остаётся (loaded, inactive/elapsed), без повтора, пока не будет перезапущен или перезагружен хост (прямой цитаты «не повторяется» в man нет; не подтверждено, проверить `list-timers`).
- `AccuracySec=`: "Specify the accuracy the timer shall elapse with. Defaults to 1min." Срабатывание может сдвигаться в пределах окна. Для отката задавать `AccuracySec=1s` в `[Timer]`; для `systemd-run`: `--timer-property=AccuracySec=1s` (опция `--timer-property` в man systemd-run сверена не была: не подтверждено).
- `Unit=`: "If not specified, this value defaults to a service that has the same name as the timer unit, except for the suffix." То есть `orbit-ufw-rollback.timer` запускает `orbit-ufw-rollback.service`.
- Автозависимости: таймер получает `Requires=`/`After=` на `sysinit.target` (если не `DefaultDependencies=no`) и `Before=` на свою службу. `WantedBy=` в systemd.timer(5) не описан: это `[Install]` из systemd.unit(5) (не открывалась); включение на загрузку делает `systemctl enable`, `--now` ещё и запускает: "If this is desired, combine this command with the `--now` switch"; `disable` "does not implicitly stop the units that are being disabled", нужно `disable --now`.
- Service: `Type=oneshot`: "the service manager will consider the unit up after the main process exits"; `RemainAfterExit` "Defaults to no"; `ExecStart=-cmd`: сбой "is recorded, but has no further effect and is considered equivalent to success."
- `systemctl daemon-reload`: "Reload the systemd manager configuration." Нужен после записи/удаления файлов юнитов в `/etc/systemd/system/`.
- Проверка взведённости: `systemctl list-timers orbit-ufw-rollback.timer` (колонки NEXT, LEFT, LAST, PASSED: "NEXT shows the next time the timer will run."); `systemctl is-active orbit-ufw-rollback.timer` даёт код 0 только при active: "Returns an exit code `0` if at least one is active, or non-zero otherwise."
- Самоудаление: прямой фичи в systemd нет; схема: `ExecStart=/usr/local/sbin/orbit-ufw-rollback.sh`, в конце скрипта `systemctl disable orbit-ufw-rollback.timer; rm -f /etc/systemd/system/orbit-ufw-rollback.{service,timer}; systemctl daemon-reload`. Нюанс: скрипт, запущенный из службы, не должен делать `systemctl stop` самой службы синхронно (зависнет); использовать `--no-block` или `systemd-run --on-active=1s`. Это дизайн, не цитата: проверить на стенде.
- Отмена по подтверждению: `systemctl disable --now orbit-ufw-rollback.timer`, удалить файлы, `systemctl daemon-reload`, `systemctl reset-failed orbit-ufw-rollback.service` при необходимости ("Reset the failed state").
- Если пришлось выбирать: запасной вариант из M0 (`systemd-run --on-active=120s --unit=... --collect`) проверен на стенде и проще; постоянные юниты нужны только если требуется пережить перезагрузку.

## 4. Docker

- Backend: docs.docker.com/engine/network/packet-filtering-firewalls/: "Docker Engine option `firewall-backend` can be used to select whether iptables or nftables is used." и "By default, Docker Engine creates its firewall rules using iptables." Стенд M0: Docker 29.10.2 и 28.5.2 по умолчанию `iptables`. Явной фразы про default в справочнике опции не найдено.
- `GET /info` v1.49: "`GET /info` now returns a `FirewallBackend` containing information about the daemon's firewalling configuration." (https://docs.docker.com/reference/api/engine/version-history/). Схема FirewallInfo: `Driver` (string, "The name of the firewall backend driver.") и `Info` (массив пар label/value, "should not be considered stable"). По коду libnetwork (28.5.2) Driver принимает `iptables`, `iptables+firewalld`, `nftables`. Значит `docker info --format '{{json .FirewallBackend}}'` даст объект вида `{"Driver":"iptables",...}` (точный вывод не проверен; на не-Linux поле отсутствует). Парсить поле `Driver`; на Docker старше 28.1 поля нет (трактовать как iptables). Версию, где поле появилось, брать как API 1.49 (Docker 28.0/28.1; соответствие версии Docker не подтверждено).
- DOCKER-USER: "A placeholder for user-defined rules that will be processed before rules in the `DOCKER-FORWARD` and `DOCKER` chains." Пакеты в ней уже прошли DNAT, поэтому для фильтра по исходному порту нужен conntrack: `-m conntrack --ctorigdstport` (пример из доков: `iptables -I DOCKER-USER -p tcp -m conntrack --ctorigdst 198.51.100.2 --ctorigdstport 80 -j ACCEPT`). Docker 28.2.2: "When creating the iptables `DOCKER-USER` chain, do not add an explicit `RETURN` rule" (https://docs.docker.com/engine/release-notes/28/). Что Docker создаёт цепочку при старте и вставляет jump из FORWARD: на стенде M0 цепочка была пустой на 28.5.2 и 29.10.2 (iptables), текст про jump из `FORWARD`/`DOCKER-FORWARD` в доках не процитирован. Что Docker делает с содержимым DOCKER-USER при рестарте: на стенде правило пережило `systemctl restart docker`.
- UDP: `iptables-extensions(8)`: `[!] --ctorigdstport port[:port]`: "Match against original/reply source/destination port (TCP/UDP/etc.) or GRE key." (https://manpages.debian.org/trixie/iptables/iptables-extensions.8.en.html). То есть conntrack работает и для UDP (`-p udp -m conntrack --ctorigdstport N ! --ctorigsrc IP -j DROP`). На стенде M0 проверялся только TCP: UDP проверить. Публикация: `-p 8080:80/udp` (port-publishing docs).
- IPv6 публикации: port-publishing docs: "port bindings with no host address specified will work for any IPv6 address on the host"; "`--userland-proxy=true` (default)": по умолчанию пользовательский прокси включён (docker-proxy). `[::]::80` публикует только IPv6. Стенд M0: без IPv6 в Docker v6 обслуживает docker-proxy и идёт через INPUT/UFW (закрыто), v4 обходит UFW.
- Рекомендация Docker: порт на loopback: "only the Docker host can access the published container port" при `127.0.0.1` в `-p`; публикация на определённый хост-адрес (`-p 192.168.1.100:8080:80`). DOCKER-USER в странице port-publishing не упомянут как рекомендация; он описан в firewall-iptables как место для пользовательских правил. Docker также предупреждает: "Publishing container ports is insecure by default." В Docker 29 с nftables DOCKER-USER нет: "In Docker's nftables implementation, there is no `DOCKER-USER` chain." (https://docs.docker.com/engine/network/firewall-nftables/); "It will report an error if forwarding is needed, but not already enabled."
- `docker inspect`: поля `HostConfig.PortBindings`, `NetworkSettings.Ports`, `HostConfig.NetworkMode` в справочнике Engine API не цитировались (поиск по version-history нашёл только изменение API 1.52: пустые `PortBindings` «backfilling» объявлен устаревшим, будущая версия уберёт пустые списки). Формат `HostIp`/`HostPort` и пустой `HostIp` стенд M0 проверил (раздел С-П9-6). Учитывать пустые `PortBindings` и необходимость читать `NetworkSettings.Ports` как фактические.

## 5. Ubuntu 26.04, Debian 13

- Версии ufw: Ubuntu 24.04 (noble) 0.36.2-6, Ubuntu 26.04 (resolute) 0.36.2-9build1 (https://launchpad.net/ubuntu/+source/ufw; https://packages.ubuntu.com/resolute/ufw); Debian 13 (trixie) 0.36.2-9, bookworm 0.36.2-1, sid 0.36.2-10 (https://packages.debian.org/search?keywords=ufw). Версия 0.36.2 везде, исходник 0.36.2-9 применим; различия патчей 0.36.2-6 и 0.36.2-9 не сравнивались. Замечание: на стенде M0 ufw был 0.36.2 на Ubuntu 24.04; стенд для 26.04 в M0 не поднимали.
- Зависимости (trixie и resolute): `iptables`, `python3`, `debconf`, `procps`, `ucf`; Suggests `rsyslog`. Значит `apt install ufw` ставит iptables.
- Установлен ли по умолчанию: Ubuntu Server docs (https://ubuntu.com/server/docs/how-to/security/firewalls/): "The default firewall configuration tool for Ubuntu is `ufw`." и "`ufw` by default is initially disabled." Что пакет присутствует в cloud-образах, в доках явно не сказано; не подтверждено. Debian wiki: "simply installing the firewall will not turn it on automatically, nor it will have any rule set by default." и `apt install ufw` как шаг установки; предустановку в Debian не упоминает. Orbit должен делать `command -v ufw || apt-get install -y ufw`.
- iptables backend: Debian iptables 1.8.11-2 в `postinst` регистрирует альтернативы: `--install /usr/sbin/iptables iptables /usr/sbin/iptables-legacy 10` и `... /usr/sbin/iptables-nft 20`: в автоматическом режиме выбирается nft (приоритет 20). Стенд M0 на Debian 13: `iptables-nft`. Ubuntu 24.04/26.04: цитата не получена (packages.ubuntu.com для iptables не открывалась); в M0 стенд Ubuntu 24.04 использует iptables-nft по факту стенда не зафиксирован отдельно: не подтверждено. Проверить `update-alternatives --display iptables` на 24.04 и 26.04.

## 6. Проверка закрытости порта снаружи

- bash: GNU manual, Redirections: "If host is a valid hostname or Internet address, and port is an integer port number or service name, Bash attempts to open the corresponding TCP socket." `/dev/udp/host/port` аналогично для UDP. В `debian/rules` bash 5.2.37-2 нет `--disable-net-redirections`; значит действует умолчание configure (включено). Подтвердить на стенде: `bash -c 'exec 3<>/dev/tcp/127.0.0.1/22' && echo open`. Для Ubuntu 24.04/26.04 `debian/rules` не открывали.
- Внимание: `/dev/tcp` работает только в `bash`, не в `sh` (dash на Debian/Ubuntu); запускать `timeout 5 bash -c '</dev/tcp/HOST/PORT'` (код 0: соединение; 1: отказ (RST/ICMP); 124: таймаут `timeout`). Redirection `<` на `/dev/tcp` открывает сокет; для надёжности использовать `exec 3<>/dev/tcp/H/P`.
- DROP или REJECT: `DEFAULT_INPUT_POLICY="DROP"`; `ufw default deny incoming` пишет `"DROP"` (код `set_default_policy`); `reject` отдельное действие, `--reject-with tcp-reset` для TCP-port правил. Что `ufw deny <rule>` даёт `-j DROP`, в просмотренной выдаче `format_rule` не показан (он в common.py): не подтверждено. На стенде M0 при `deny incoming` «Connection timed out» (SSH), то есть клиент видит таймаут, а не отказ. Различие «закрыт DROP» (таймаут) и «закрыт, потому что никто не слушает» (отказ RST): оба означают «недоступен».
- Обход: Docker `-p 0.0.0.0:X` даёт 200 (стенд M0), а не таймаут.
- UDP: у UDP нет рукопожатия; `/dev/udp` открывается всегда, отправка не подтверждает доставку, ответ придёт только если служба отвечает на пробу, ICMP port unreachable может быть подавлен лимитом или DROP. Следовательно, закрытость UDP снаружи без ответа службы надёжно не проверить (логический вывод, подтверждающей цитаты нет). Для UDP проверять правило в `iptables -S`/`ufw status` и счётчики, а не проб.

## Что это меняет в ТЗ

1. Раздел 11: сравнение правил ufw учитывает comment (код `UFWRule.match`): повторный `ufw allow` без comment затирает метку, удаление без comment удаляет правило с меткой. Orbit всегда передаёт и сравнивает `comment 'orbit:...'` и удаляет по полной спецификации.
2. Блок DOCKER-USER в after.rules идемпотентен при `ufw reload` (flush существующей цепочки при `-n`), но он единственный владелец цепочки; чужие правила в DOCKER-USER стираются при reload.
3. Откат: `OnBootSec=` нельзя использовать в постоянном таймере (срабатывает сразу, если время прошло); `AccuracySec` по умолчанию 1min.
4. `ufw --force reset` сносит after.rules (бэкап `*.rules.YYYYmmdd_HHMMSS` в /etc/ufw/): Orbit не использует reset в штатной работе.
5. `docker info` читать как `FirewallBackend.Driver`, значения: `iptables`, `iptables+firewalld`, `nftables`.
6. `ufw` может отсутствовать: установка перед применением.

## Запасной вариант (таблица 21.1)

Если идемпотентность блока after.rules не подтвердится на 24.04/26.04: удалять и перезаписывать блок целиком (маркеры `# orbit-begin`/`# orbit-end`) перед `ufw reload`, либо отдельный systemd-юнит, применяющий DOCKER-USER после docker.service. Если постоянные юниты откатов ломают (OnBootSec и т.п.): `systemd-run --on-active=120s --unit=... --collect` (проверено в M0). Если `/dev/tcp` недоступен: `curl --connect-timeout`.

## Таблица: вопрос, вывод, источник, что проверить на стенде

| Вопрос | Вывод | Источник | Что проверить на стенде |
| --- | --- | --- | --- |
| Учитывает ли ufw comment при сравнении | Да: совпадение всего кроме comment даёт -2; add обновляет comment, delete без comment удаляет любое, delete с другим comment не удаляет | src/common.py `UFWRule.match`, src/backend_iptables.py `set_rule` (0.36.2-9) | 5 сценариев из п. 1.2 на 24.04, 26.04, Debian 13 |
| Повторный allow того же правила | «Skipping adding existing rule» (v6: с « (v6)») | `set_rule`, ветка `elif found and not rule.remove and not modified` | Точный текст ответа и код возврата |
| Повторный allow с другим comment | Обновляет comment, «Rule updated» | man ufw: "specifying a different comment updates the comment" | Текст и `ufw show added` |
| delete по номеру или по правилу | По номеру только одно из пары v4/v6, по правилу обе; номера сдвигаются | ufw.8 | Что delete по правилу без comment удаляет пару |
| insert и v4/v6 | Позиция по списку своего стека; соответствие сквозному номеру `status numbered` не выведено | `set_rule` (`rules6`) | `insert 1` при IPv6=yes: в какое место попадают v4 и v6 |
| `--dry-run` | Показывает изменения, не применяет; для delete отсутствующего правила ошибки нет | ufw.8, `set_rule` | Вывод для add/delete |
| `show added`, `status verbose` формат | Построчный список, comment текстом (M0); verbose: не подтверждено | ufw.8, M0 | Снять образец вывода с default policies и logging |
| default deny incoming/routed | `DEFAULT_INPUT_POLICY="DROP"`, FORWARD DROP по умолчанию; существующие правила не мигрируют | conf/ufw.defaults, man | `/etc/default/ufw` после команд |
| Где состояние enabled | `ENABLED` в `/etc/ufw/ufw.conf` | ufw-init-functions | `cat /etc/ufw/ufw.conf` до и после enable/disable |
| reload/enable и after.rules | Все restore идут с `-n`: before, after, затем user | ufw-init-functions | Порядок, `iptables -S` |
| reset и бэкапы | Переименование шести `*.rules` в `*.rules.YYYYmmdd_HHMMSS` в `/etc/ufw/`; ufw.conf и default не трогает | `reset()` | Содержимое /etc/ufw после reset |
| `:DOCKER-USER - [0:0]` при `-n` | Очищает существующую цепочку, дубли не копятся (legacy и nft, iptables 1.8.11) | iptables-restore.c, nft.c `nft_chain_restore` | 3 раза `ufw reload`, `iptables -S DOCKER-USER`; то же `ip6tables`; iptables 1.8.10 на 24.04 |
| Постоянный timer+service | `OnActiveSec=` безопасен; `OnBootSec=` в прошлом срабатывает сразу | systemd.timer(5) | `enable --now` на хосте с большим аптаймом, срабатывание после reboot, самоудаление |
| AccuracySec | По умолчанию 1min | systemd.timer(5) | Точность `AccuracySec=1s` в `systemd-run` и в unit |
| Проверка взведённости | `list-timers`, `is-active` (код 0 только active) | systemctl(1) | Вывод для elapsed-таймера |
| Backend Docker и формат | `FirewallBackend.Driver`: iptables / iptables+firewalld / nftables; поле с API 1.49 | Engine API, libnetwork | `docker info --format '{{json .FirewallBackend}}'` на 28.x и 29.x |
| DOCKER-USER для UDP | `--ctorigdstport` для TCP/UDP | iptables-extensions(8) | Публикация `-p X:Y/udp` и правило DROP |
| Docker IPv6, userland-proxy | `--userland-proxy=true` по умолчанию; без host-адреса работает для любого IPv6 | port-publishing docs | Уже в M0 для TCP; повторить для UDP |
| Рекомендованный Docker способ ограничить порт | `127.0.0.1` в `-p` или конкретный host-адрес; DOCKER-USER для пользовательских правил | port-publishing, firewall-iptables | M0 (R3 подтверждён) |
| ufw в образах | Ubuntu: «disabled by default» (установка не подтверждена); Debian: нужно ставить | ubuntu.com docs, Debian wiki | `dpkg -l ufw` на чистых образах 24.04, 26.04, Debian 13 |
| iptables backend на Ubuntu | Debian: nft приоритет 20; Ubuntu: не подтверждено | iptables.postinst 1.8.11-2 | `update-alternatives --display iptables` |
| `/dev/tcp` | Синтаксис в manual; сборка Debian не отключает | GNU bash manual, debian/rules | `timeout 5 bash -c '</dev/tcp/H/P'` коды 0/1/124 |
| deny даёт DROP или REJECT | Политика DROP; правило `deny` DROP не процитировано | ufw.defaults, `set_default_policy` | Таймаут vs отказ при `ufw deny <port>` |
| UDP закрытость снаружи | Надёжно не проверяется (вывод) | цитаты нет | Только правило и счётчики |
