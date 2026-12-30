# Применение правил UFW: копия состояния, юниты отката, правила, включение. Сначала add, потом remove.
set -eu
# идёт окно отката прошлого неподтверждённого применения: копию (точку возврата) не затираем
[ "$(systemctl show orbit-ufw-rollback.timer -p NextElapseUSecMonotonic --value)" = infinity ] || { echo "идёт окно отката прошлого применения: подтвердите или дождитесь отката"; exit 3; }
# внешний интерфейс среди мостов Docker: RETURN для сетей Docker пропустил бы всех
! { ip -o route show default; ip -6 -o route show default; } 2>/dev/null | grep -qE ' dev (docker0|br-)' || { echo "внешний интерфейс сервера сам является мостом br-*: порты Docker так не закрыть"; exit 3; }
iptables -S FORWARD | grep -q -- '-j DOCKER-USER' || { echo "Docker не направляет трафик в DOCKER-USER (iptables выключен в настройках Docker?): порты так не закрыть"; exit 3; }
B=/var/lib/orbit/ufw-backup
rm -rf $B; mkdir -p $B
# живая цепочка: файлы её не заменяют, ufw disable правил DOCKER-USER не снимает
for t in iptables ip6tables; do $t-save -t filter 2>/dev/null | grep -E '^(\*filter|COMMIT|:DOCKER-USER |-A DOCKER-USER )' > $B/$t.docker || :; done
cp -a /etc/ufw/*.rules /etc/ufw/ufw.conf $B/
cp -a /etc/default/ufw $B/default-ufw
cat > /usr/local/sbin/orbit-ufw-rollback <<'ORBIT_ROLLBACK_EOF'
#!/bin/sh
# Orbit: возврат UFW к копии /var/lib/orbit/ufw-backup, затем удаление своих юнитов
# сбой: выход с ошибкой до снятия таймера, иначе «прежние правила возвращены» сказано при выключенном файрволе
B=/var/lib/orbit/ufw-backup
# метка применения снимается первой: по ней confirm.sh узнаёт, что откат начался
rm -f /var/lib/orbit/ufw-apply-id
cp -a $B/*.rules $B/ufw.conf /etc/ufw/ || exit 1
cp -a $B/default-ufw /etc/default/ufw || exit 1
if grep -q '^ENABLED=yes' /etc/ufw/ufw.conf; then ufw --force disable; ufw --force enable || exit 1; else ufw --force disable || exit 1; fi
# --noflush заменяет только цепочки, названные в файле
for t in iptables ip6tables; do
  if grep -q '^:DOCKER-USER ' $B/$t.docker; then $t-restore --noflush < $B/$t.docker || exit 1; else $t -F DOCKER-USER 2>/dev/null; fi
done
systemctl disable --now orbit-ufw-rollback.timer
rm -f /etc/systemd/system/orbit-ufw-rollback.timer /etc/systemd/system/orbit-ufw-rollback.service
systemctl daemon-reload
ORBIT_ROLLBACK_EOF
chmod 755 /usr/local/sbin/orbit-ufw-rollback
cat > /etc/systemd/system/orbit-ufw-rollback.service <<'ORBIT_UNIT_EOF'
[Unit]
Description=Orbit: UFW rollback
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/orbit-ufw-rollback
ORBIT_UNIT_EOF
cat > /etc/systemd/system/orbit-ufw-rollback.timer <<'ORBIT_UNIT_EOF'
[Unit]
Description=Orbit: UFW rollback timer
[Timer]
OnActiveSec=120
AccuracySec=1s
RemainAfterElapse=false
[Install]
WantedBy=timers.target
ORBIT_UNIT_EOF
systemctl daemon-reload
systemctl enable orbit-ufw-rollback.timer
# restart, не enable --now: уже сработавший или активный в памяти таймер enable не перевзводит
systemctl restart orbit-ufw-rollback.timer
[ "$(systemctl show orbit-ufw-rollback.timer -p NextElapseUSecMonotonic --value)" != infinity ] || { echo "таймер отката не взведён, правила не тронуты"; exit 3; }
# метка для ядра: дальше ненулевой код значит «правила могли измениться, вернёт таймер»; id нужен confirm.sh
echo '11111111-2222-3333-4444-555555555555' > /var/lib/orbit/ufw-apply-id
echo ORBIT-ROLLBACK-ARMED
# сбой после взвода: вернуть прежние правила сразу, не ждать таймер (откат идемпотентен: если его прервут, таймер повторит)
trap 'rc=$?; if [ $rc -ne 0 ]; then /usr/local/sbin/orbit-ufw-rollback && echo ORBIT-ROLLED-BACK; fi' EXIT
ufw default deny incoming
ufw default allow outgoing
# замена блока Orbit в конце файла новым из stdin (пустой stdin: блок убрать); копия cp -p сохраняет права и владельца
orbit_block() {
  t=$(mktemp "$1.orbit.XXXXXX")
  cp -p "$1" "$t"
  # блок без конца: не трогаем файл, иначе стёрли бы всё после начала
  awk '$0=="# orbit-docker-begin"{skip=1;next} skip{if($0=="# orbit-docker-end")skip=0;next} {print} END{if(skip)exit 1}' "$1" > "$t" || { rm -f "$t"; return 1; }
  cat >> "$t"
  mv "$t" "$1"
}
orbit_block /etc/ufw/after.rules <<'ORBIT_DOCKER_EOF'
# orbit-docker-begin
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080 -j DROP
COMMIT
# orbit-docker-end
ORBIT_DOCKER_EOF
orbit_block /etc/ufw/after6.rules <<'ORBIT_DOCKER_EOF'
# orbit-docker-begin
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport 8080 -j DROP
COMMIT
# orbit-docker-end
ORBIT_DOCKER_EOF
ufw --force enable
# на уже включённом ufw enable может не перечитать after.rules
ufw reload
iptables -S DOCKER-USER | grep -qE '^-A DOCKER-USER -p tcp .*--ctorigdstport 8080( .*)? -j DROP$' || { echo "порт Docker 8080/tcp не закрыт"; exit 1; }
! grep -q '^IPV6=yes' /etc/default/ufw || ! ip6tables -S INPUT >/dev/null 2>&1 || ip6tables -S DOCKER-USER | grep -qE '^-A DOCKER-USER -p tcp .*--ctorigdstport 8080( .*)? -j DROP$' || { echo "порт Docker 8080/tcp не закрыт по IPv6"; exit 1; }
# таймер сработал посреди применения: часть новых правил легла поверх отката
[ "$(systemctl show orbit-ufw-rollback.timer -p NextElapseUSecMonotonic --value)" != infinity ] || { echo "применение дольше 120 с, таймер отката уже сработал"; exit 1; }
ufw status verbose
