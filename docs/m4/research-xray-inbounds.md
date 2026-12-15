# Xray inbound: порты и транспорт (TCP/UDP) для правил UFW

Состояние: Xray-core main на 2026-12-15 (коммит не фиксировался), документация xtls.github.io/en.
Контекст7 не использовался: источники только официальные страницы и исходники (raw.githubusercontent.com/XTLS/Xray-core/main/...).

## Вывод

| Подпункт | Статус |
|---|---|
| 1. Протокол → TCP/UDP, `settings.network` | частично: shadowsocks и tunnel подтверждены, hysteria/wireguard/socks подтверждены, vless/vmess/trojan/http по коду не открывал |
| 2. streamSettings.network → UDP | подтверждено (kcp, hysteria, xhttp+h3); quic удалён |
| 3. Формы `port` | подтверждено |
| 4. `listen` / fallbacks | подтверждено (listen); fallbacks по коду не открывал |

## Доказательства

### 3. Формы `port`
- Doc (inbound.html): число; строка `"1234"`; диапазон `"5-10"`; список `"11,13,15-17"` (можно смешивать); `"env:PORT"`.
- Код `infra/conf/common.go` PortList.UnmarshalJSON: принимает JSON-число или строку, `strings.Split(listStr, ",")`, элемент с `-` или `env:` идёт в `parseStringPort`, иначе `parseIntPort`. Значение env-переменной разбирается тем же парсером (может быть и диапазоном). Инвертированный диапазон ("80-20") на этом пути не проверяется.
- Каждый порт диапазона получает свой worker (`app/proxyman/inbound/always.go`: `for port := pr.From; port <= pr.To; port++`), TCP и/или UDP по `Network()` прокси. Doc: «Listening on a port range that is too large may cause a significant increase in resource usage».
- Значение `env:` в Orbit разрешить нельзя (на хосте неизвестно): помечать «не вычислено».

### 4. listen
- Doc: по умолчанию `"0.0.0.0"`; `"::"` оба стека; абсолютный путь или `@...` = unix-сокет; «When filling in a Unix domain socket, `port` and `allocate` will be ignored».
- Код `infra/conf/xray.go`: для unix `receiverSettings.PortList = nil`; без listen порт обязателен; домен, не являющийся путём или `@`/`localhost`, отвергается.
- Правило: внешний порт открывать только если listen пуст, `0.0.0.0`, `::` или внешний IP хоста. `127.0.0.1`, `::1`, `localhost`, `/...`, `@...` = во внешний UFW не открывать. Другой конкретный IP (не loopback): порт слушается, правило по ситуации (не подтверждено, как UFW ведёт себя с секундарным IP: проверить на стенде).
- Fallbacks (vless/trojan `settings.fallbacks[].dest`): не открывал код. По документации fallbacks направляют соединение внутрь, на своём порту не слушают, отдельный внешний порт не создают. Ссылка на документацию не получена: не подтверждено.

### 1. Протокол → сеть (по `settings` и транспорту)
Механизм (`always.go`): worker TCP создаётся, если `proxy.Network()` содержит TCP; UDP-worker, если содержит UDP; unix-worker, если UNIX и нет порта. Цитата: `if net.HasNetwork(nl, net.Network_TCP)` / `if net.HasNetwork(nl, net.Network_UDP)`.

| protocol | Слушает | Источник |
|---|---|---|
| shadowsocks | `settings.network`: `"tcp"` (по умолчанию), `"udp"`, `"tcp,udp"`. Пусто → TCP | doc inbounds/shadowsocks.html: «The default value is "tcp"»; `proxy/shadowsocks/server.go` Network(): `if len(list)==0 { list = append(list, net.Network_TCP) }` |
| tunnel (dokodemo-door) | `settings.network`, по умолчанию `"tcp"`; значения как у ss. Доп.: `portMap` при нескольких портах | doc inbounds/tunnel.html: «Default: "tcp"»; dokodemo-door = старое имя |
| socks | TCP; UDP через UDP ASSOCIATE (`settings.udp`, по умолчанию false) | `proxy/socks/server.go` Network() = `{TCP}`; doc socks.html «Whether to enable UDP protocol support», default false. Порт UDP-relay: не подтверждено (по doc берётся IP из `ip`, отдельный порт не выяснял) |
| http | TCP | по коду не проверял: не подтверждено |
| vless, vmess, trojan | TCP по протоколу; UDP только если транспорт UDP (п.2) | по коду не проверял Network(): не подтверждено |
| wireguard | UDP на порт inbound | `proxy/wireguard/server.go`: `Network()` пустой, но Start() открывает `internet.ListenSystemPacket(... &net.UDPAddr{` |
| hysteria | UDP (QUIC), `settings.version = 2`; нужен streamSettings.network=`hysteria` | doc inbounds/hysteria.html, transports/hysteria.html «underlying QUIC transport for Hysteria2», «quic native udp». `proxy/hysteria/server.go` Network() = `{TCP}`, то есть сам Network() не показатель: UDP определяет транспорт |

Важно: `Network()` прокси не равно факту UDP. Для hysteria и wireguard он возвращает TCP/пусто, а сокет UDP. Правило нужно строить по таблице, а не по Network().

### 2. streamSettings.network
Имена (`infra/conf/transport_internet.go`): `raw|tcp`, `xhttp|splithttp` (синонимы), `kcp|mkcp`, `grpc`, `ws|websocket`, `httpupgrade`, `hysteria`, `masque`, `xdrive`. Удалены с ошибкой: `h2`, `h3`, `http`, `quic` («QUIC transport ... → XHTTP stream-one H3»). Для masque и xdrive сеть не выяснял: не подтверждено.

| network | Протокол |
|---|---|
| raw/tcp, ws, grpc, httpupgrade | TCP |
| xhttp/splithttp | TCP, но UDP если TLS `alpn` ровно `["h3"]` (только UDP, TCP не слушается) |
| kcp/mkcp | UDP («mKCP uses UDP to simulate TCP connections») |
| hysteria | UDP |
| masque, xdrive | не подтверждено |

XHTTP h3 (`transport/internet/splithttp/hub.go`): `l.isH3 = len(tlsConfig.NextProtos) == 1 && tlsConfig.NextProtos[0] == "h3"`; при true — `internet.ListenSystemPacket` + QUIC; иначе `ListenSystem` TCP/unix. «The code never does both»: при `alpn: ["h3","h2"]` isH3 false → только TCP. Документация xhttp.html про h3 ничего не говорит.

## Правило rawInbound → [{port|range, proto}]
1. `listen` пуст/`0.0.0.0`/`::` → внешний; loopback/unix/`@` → пропустить. `port` отсутствует при unix.
2. Порты: разобрать `port` (число / строка / запятые / диапазоны); `env:` → «не вычислено».
3. Протоколы (объединение):
   - TCP по умолчанию для vless/vmess/trojan/http/socks/shadowsocks/tunnel;
   - shadowsocks, tunnel: взять `settings.network` (split по `,`), пусто → tcp;
   - socks: UDP как отдельный порт не открывать (не подтверждено);
   - wireguard: только UDP;
   - hysteria (protocol hysteria или stream network hysteria): только UDP;
   - stream `kcp/mkcp`: только UDP (вместо TCP);
   - stream `xhttp/splithttp` с `tlsSettings.alpn == ["h3"]`: только UDP;
   - иначе по транспорту TCP.
4. Поле Remnawave `network` (часто null) не использовать как источник; брать rawInbound.
5. Reality/TLS-ключи не читать и не логировать.

## Что это меняет в ТЗ
Правило «порт ноды = TCP» неверно: нужны оба протокола у shadowsocks `tcp,udp`, только UDP у hysteria/kcp/xhttp-h3/wireguard; порт может быть диапазоном или списком. UFW: `ufw allow 1000:2000/tcp` (диапазон через двоеточие, указывать протокол обязательно; синтаксис UFW не проверял).

## Запасной вариант (21.1)
Если разбор rawInbound не уверен: показывать в плане оба протокола (tcp и udp) как предложение с подтверждением оператора, либо ручной ввод порта/протокола.

## Что проверить на стенде
- ss-inbound `tcp,udp` (уже подтверждён), hysteria v2 и kcp: `ss -lntu` на ноде, сверить с правилом.
- XHTTP с alpn `["h3"]` и `["h3","h2"]`: что слушается.
- inbound с диапазоном `"1000-1002"` и списком: `ss -lntu`.
- socks с `udp:true`: какие UDP-порты открываются.
- fallbacks vless: нет ли своего порта.
- Версия Xray на ноде Remnawave (код читался на main, возможны отличия).
