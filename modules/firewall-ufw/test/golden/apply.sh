# Применение правил UFW: копия состояния, юниты отката, правила, включение. Сначала add, потом remove.
set -eu
command -v ufw >/dev/null || { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y ufw; }
# идёт окно отката прошлого неподтверждённого применения: копию (точку возврата) не затираем
[ "$(systemctl show orbit-ufw-rollback.timer -p NextElapseUSecMonotonic --value)" = infinity ] || { echo "идёт окно отката прошлого применения: подтвердите или дождитесь отката"; exit 3; }
B=/var/lib/orbit/ufw-backup
rm -rf $B; mkdir -p $B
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
ufw allow from '192.168.56.1' to any port 22 proto tcp comment 'orbit:ssh'
ufw allow 443/tcp comment 'orbit:ingress'
ufw allow from 'fd17::1' to any port 2000:3000 proto udp comment 'orbit:range'
ufw 'delete' 'allow' '8099/tcp' 
ufw 'delete' 'allow' 'from' '10.10.0.0/24' 'to' 'any' 'port' '9100' 'proto' 'tcp' 'comment' 'node-exporter' 
ufw --force enable
# таймер сработал посреди применения: часть новых правил легла поверх отката
[ "$(systemctl show orbit-ufw-rollback.timer -p NextElapseUSecMonotonic --value)" != infinity ] || { echo "применение дольше 120 с, таймер отката уже сработал"; exit 1; }
ufw status verbose
