# Модуль firewall-ufw

Поставщик возможности `firewall.ufw` (ADR 0005). Модуль не выполняет команд сам: ядро (`server/src/firewall/`) рендерит шаблоны, запускает их на сервере через терминал Komodo от root и передаёт вывод чтения хуку `discover`. Ролей у модуля нет.

## Состав

| Файл | Назначение |
| --- | --- |
| `templates/read.sh` | Чтение состояния, только чтение. Секции `### orbit:<имя>`, в конце `### orbit:end`. Без ufw секции `status` и `added` пусты, `ufw-version` равна `none` |
| `templates/apply.sh.hbs` | Применение. Контекст: `{apply_id, rollback_seconds, install, add: [{port: number \| [a,b], proto, from: string \| null, comment}], remove: string[][], docker}` |
| `templates/confirm.sh.hbs` | Подтверждение связи (CR-26). Контекст: `{apply_id, ssh_port, ssh_from: string[]}` (адреса в каноне ufw), ожидаемые строки `ufw show added` шаблон собирает сам |
| `templates/check.sh.hbs` | Проверка портов снаружи с хоста мониторинга. Контекст: `{targets: [{address, port, proto}]}` |
| `hooks/discover.ts` | Разбор вывода `read.sh` (`input.observed`) в `FirewallState`. Нет `observed` или нет `### orbit:end`: `status: fail` |

## Порядок применения

0. Если таймер отката ещё взведён (идёт окно прошлого неподтверждённого применения), выход с кодом 3 до копии: точку возврата не затираем.
1. `install`: `apt-get install ufw`, если команды нет.
2. Копия `/etc/ufw/*.rules`, `ufw.conf`, `/etc/default/ufw` в `/var/lib/orbit/ufw-backup/`.
3. Запись `/usr/local/sbin/orbit-ufw-rollback` и юнитов `orbit-ufw-rollback.service` и `.timer`, `daemon-reload`, `enable`, `restart`.
4. Проверка `NextElapseUSecMonotonic` ≠ `infinity`: иначе выход с кодом 3 до любых изменений правил.
5. `default deny incoming`, `default allow outgoing`, затем `add`, затем `remove` (SSH не теряется при смене порта или адреса), `ufw --force enable`, вывод `ufw status verbose`.

Откат: возвращает файлы из копии, включает UFW заново, если в копии `ENABLED=yes` (иначе выключает), затем `systemctl disable --now` своего таймера, удаляет юниты. Таймер `OnActiveSec`, `AccuracySec=1s`, `RemainAfterElapse=false`, `OnBootSec` не используется (срабатывает сразу при большом аптайме). Стенд U2: `enable --now` не перевзводит таймер, который уже «active» в памяти, поэтому `restart`. Подтверждение (`confirm.sh`) при успехе снимает таймер и юниты, при неудаче печатает причины и выходит с кодом 3: таймер остаётся и откатит.

Идентификатор применения (`apply_id`, UUID от ядра): `apply.sh` после взвода таймера пишет его в `/var/lib/orbit/ufw-apply-id` и печатает `ORBIT-ROLLBACK-ARMED` (ненулевой код без метки: правила не менялись; с меткой: исход неизвестен, вернёт таймер). `confirm.sh`: таймер взведён и id совпал: проверки, при успехе запись id в `/var/lib/orbit/ufw-confirmed-id` и `CONFIRMED`; таймера нет и `ufw-confirmed-id` равен id: `CONFIRMED` (повтор после потерянного ответа); иначе код 3 «откат уже сработал, новые правила не стоят».

Терминалы Komodo (стенд U11, второй вызов в тот же терминал обрывает первый): применение и подтверждение `orbit-firewall`, чтение `orbit-firewall-read`, проверка снаружи `orbit-firewall-check`.

## Свои и чужие правила

Правило с комментарием `orbit:` считается своим, даже если его добавили руками (ADR 0005): ядро может изменить или удалить его по плану. Ключ сравнения: порт, протокол, источник, метка в ключ не входит. Повторный `ufw allow` с тем же ключом и другой меткой переписывает метку (стенд, ufw 0.36.2), поэтому смена метки это только `add`. Адреса источников ядро приводит к канону ufw (без `/32` и `/128`, биты хоста CIDR обнулены, IPv6 сжат), иначе `show added` не совпал бы с желаемым. Правила без метки `orbit:` не трогаются, кроме отмеченных в `delete_foreign`.

## Порты Docker (`close_published`, ТЗ 11, ADR 0008)

`firewall.per_server.<id>.close_published: [{port, proto, allow_from?}]` действует только при `manage: true`; без `allow_from` порт открыт адресам администратора. Правила строит `server/src/firewall/docker.ts`, они входят в шаг `firewall.apply` с тем же таймером отката.

- Блок между `# orbit-docker-begin` и `# orbit-docker-end` в конце `after.rules` (IPv4) и `after6.rules` (IPv6): для каждого порта `RETURN` разрешённым адресам, затем `DROP`, только для `--ctstate DNAT`. Контекст `apply.sh`: `docker: {v4, v6, ports} | null` (`v4: null`: блок убрать и очистить цепочку).
- `read.sh` читает `iptables -S DOCKER-USER`, `ip6tables -S DOCKER-USER` и оба файла.
- Бэкенд nftables: план с управлением UFW отклоняется целиком (ТЗ 11, CR-52), контейнеры теряли бы выход в сеть.
- Порты не меняются (остальные правила применяются): бэкенд неизвестен; в цепочке или файлах есть чужие правила `DOCKER-USER`.
- Отказ до изменений, если внешний интерфейс сервера сам мост `br-*` или Docker не направляет трафик в DOCKER-USER.
- Перед применением сохраняется живая цепочка (`iptables-save`), откат возвращает её через `iptables-restore --noflush`.
- Мосты Docker со своим именем (`com.docker.network.bridge.name`) под `RETURN` не попадают: контейнер из такой сети не достучится до закрытого порта через внешний адрес сервера.
- После `ufw reset` блока в файлах нет, а правила в ядре остаются до перезагрузки: если список портов пуст, Orbit их сам не снимет.
- Проверено на стенде 24.12.2026 (docs/m7/stand-results.md, «Работа 8»; Docker 28.5.2 и 29.10.2): закрытие, `ufw reload`, перезапуск Docker, перезагрузка, снятие, откат по таймеру.
- Не проверено на стенде: отказы при чужих правилах `DOCKER-USER` и внешнем интерфейсе `br-*`, отдельное действие правил IPv6 (порт по IPv6 режет и сам UFW).

## Требования к ядру

- Шаг сервера с непригодными данными (порт SSH из топологии не слушает sshd, нет источников SSH, недопустимое значение) пропускается с предупреждением, план остальных серверов строится. Порты sshd приходят списком (`sshd_ports`).
- Источник с подсетью `/0` записывается как правило без источника («с любого адреса»). При `IPV6=no` правила с источником IPv6 пропускаются с предупреждением: ufw их отвергает.
- Значения в `add` ядро проверяет само: адреса IP/CIDR, порты числами, `comment` по `orbit:[a-z0-9.:-]+`. Шаблон дополнительно берёт `from` и `comment` в `{{sh}}` (кавычки не выходят из слова, тест `comment с кавычкой`).
- `remove`: список токенов команд удаления (`string[][]`), без префикса `ufw` (`["delete","allow","from","10.0.0.1","to","any","port","22","proto","tcp","comment","orbit:ssh"]`; значение comment без кавычек). Берёт ядро из `ObservedRule.delete_argv` (разбор `hooks/lib/parse.ts`; неразобранная форма даёт `null`, такое правило удалить нельзя). Шаблон пишет `ufw <токены>` (токены уже начинаются с `delete`), каждый токен через `{{sh}}`, без `eval`.
- Форма добавления совпадает с `show added` (проверена на стенде U1): с источником `ufw allow from <from> to any port <port> proto <proto> comment '<comment>'`, без источника `ufw allow <port>/<proto> comment '<comment>'`. Диапазон портов пишется `a:b`.
- Контроллер: periphery в контейнере не видит ufw и systemd хоста. Ядро оборачивает все скрипты в `docker run --rm -i --privileged --pid=host --net=host --entrypoint nsenter <образ periphery> -t 1 -m -u -n -i -- sh -c 'bash -c "$(base64 -d)"'`, скрипт идёт в stdin в base64 и исполняется не из stdin (стенд U4, A6). Это вынужденное отклонение от ТЗ (доступ periphery к сокету Docker и так равен root на хосте).

## Формат вывода check.sh

Одна строка на цель: `<адрес> <порт> <proto> <результат>`. Для tcp проверка `timeout 3 bash -c '</dev/tcp/<адрес>/<порт>'` (IPv6-адрес как есть, стенд U5): код 0 `open`; 124 `closed` (DROP); код 1 и `Connection refused` в stderr `filtered-pass` (файрвол пропустил, никто не слушает); иначе `unknown`. UDP всегда `unknown`.

## Особенности терминала Komodo

- Терминал агента Komodo работает как TTY: `systemctl show` в stdout без `--no-pager` запускает less, его ESC-последовательности ломали заголовки секций read.sh (стенд M4, A6). Вызовы systemctl, которые пишут в stdout, идут с `--no-pager`; подстановки `$(...)` не TTY.
- Параллельный вызов в тот же терминал обрывает выполняющуюся команду (U11), поэтому у применения, чтения и проверки свои терминалы: `orbit-firewall`, `orbit-firewall-read`, `orbit-firewall-check`.

## Проверено на стенде (A6, 16.12.2026)

Ubuntu 24.04 (ctl с periphery в контейнере, main, node1, node2) и Debian 13 (deb): включение UFW из Console, подтверждение связи, откат по таймеру при остановке агента и при перезагрузке до подтверждения, удаление чужого правила (v4 и v6), проверка снаружи с хоста monitoring, обнаружение публикации Docker в обход UFW. Подробности: docs/m4/stand-results.md.

## Не проверено на стенде

- Диапазоны портов (`a:b`, в UFW требуют proto): формы `show added` и удаления.
- Чистый Debian 13 без ufw (установка `apt-get install ufw`): на стенде ufw уже стоит.
- Ubuntu 26.04 (нет VM).
- Правила `deny`, `limit`, `reject` и формы `show added` вне перечисленных разбираются как «неизвестная форма» (`port: 0`, `proto: any`, `raw` сохранён), ядро считает их чужими.
- Capability названа `firewall.ufw` (схема реестра требует точку), в постановке было `firewall`.
