# Чтение состояния UFW и Docker: только чтение, секции с маркерами, в конце `### orbit:end`. Разбор: hooks/discover.ts
# вывод ufw и bash разбирается по-английски, а локаль сервера может быть любой; ufw (Python) ставит LANGUAGE выше LC_ALL
export LC_ALL=C LANGUAGE=C
s() { echo "### orbit:$1"; }
s os; . /etc/os-release; echo "$ID $VERSION_ID"
s ufw-version; command -v ufw >/dev/null && ufw version | sed -n 1p || echo none
s ufw-conf; grep -h '^ENABLED=' /etc/ufw/ufw.conf 2>/dev/null; grep -h '^IPV6=' /etc/default/ufw 2>/dev/null
# без ufw секции status и added честно пусты
s status; command -v ufw >/dev/null && ufw status verbose 2>&1
s added; command -v ufw >/dev/null && ufw show added 2>&1
s sshd-port; sshd -T 2>/dev/null | awk '/^port /{print $2}'
s rollback-timer; systemctl --no-pager show orbit-ufw-rollback.timer -p ActiveState,NextElapseUSecMonotonic
s docker-backend; docker info --format '{{json .FirewallBackend}}' 2>&1
s ip-forward; sysctl -n net.ipv4.ip_forward
s docker-published; for c in $(docker ps -q 2>/dev/null); do docker inspect -f '{{.Name}}|{{.HostConfig.NetworkMode}}|{{json .NetworkSettings.Ports}}' $c; done
s docker-user; iptables -S DOCKER-USER 2>/dev/null || echo none
s docker-user6; ip6tables -S DOCKER-USER 2>/dev/null || echo none
# echo после cat: файл без перевода строки в конце не должен склеиться с заголовком следующей секции
s after-rules; cat /etc/ufw/after.rules 2>/dev/null; echo
s after6-rules; cat /etc/ufw/after6.rules 2>/dev/null; echo
s end
