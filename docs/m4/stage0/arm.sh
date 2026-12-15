# этап 0 M4: копия состояния UFW и постоянные юниты отката (прототип шаблона modules/firewall-ufw)
set -e
B=/var/lib/orbit/ufw-backup
rm -rf $B; mkdir -p $B
cp -a /etc/ufw/*.rules /etc/ufw/ufw.conf $B/
cp -a /etc/default/ufw $B/default-ufw
cat > /usr/local/sbin/orbit-ufw-rollback <<'X'
#!/bin/sh
# Orbit: возврат UFW к копии /var/lib/orbit/ufw-backup, затем удаление своих юнитов
B=/var/lib/orbit/ufw-backup
echo "rollback start $(date +%T) uptime=$(cut -d' ' -f1 /proc/uptime)" >> /var/log/m4-rb.log
cp -a $B/*.rules $B/ufw.conf /etc/ufw/
cp -a $B/default-ufw /etc/default/ufw
if grep -q '^ENABLED=yes' /etc/ufw/ufw.conf; then ufw --force disable; ufw --force enable; else ufw --force disable; fi
systemctl disable --now orbit-ufw-rollback.timer
rm -f /etc/systemd/system/orbit-ufw-rollback.timer /etc/systemd/system/orbit-ufw-rollback.service
systemctl daemon-reload
echo "rollback done $(date +%T) $(ufw status | head -1)" >> /var/log/m4-rb.log
X
chmod 755 /usr/local/sbin/orbit-ufw-rollback
printf '[Unit]\nDescription=Orbit: UFW rollback\n[Service]\nType=oneshot\nExecStart=/usr/local/sbin/orbit-ufw-rollback\n' > /etc/systemd/system/orbit-ufw-rollback.service
printf '[Unit]\nDescription=Orbit: UFW rollback timer\n[Timer]\nOnActiveSec=%s\nAccuracySec=1s\nRemainAfterElapse=false\n[Install]\nWantedBy=timers.target\n' "${ROLLBACK_S:-60}" > /etc/systemd/system/orbit-ufw-rollback.timer
systemctl daemon-reload
systemctl enable orbit-ufw-rollback.timer
systemctl restart orbit-ufw-rollback.timer
systemctl is-active orbit-ufw-rollback.timer
systemctl list-timers orbit-ufw-rollback.timer --no-pager | sed -n 2p
echo "armed $(date +%T)" >> /var/log/m4-rb.log
