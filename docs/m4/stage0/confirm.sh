# этап 0 M4: подтверждение связи (CR-26) и отмена отката
P=$(sshd -T | awk '/^port /{print $2; exit}')
ok=1
[ "$P" = "$SSH_PORT" ] || { echo "sshd слушает $P, ожидался $SSH_PORT"; ok=0; }
ufw status | grep -q '^Status: active' || { echo "ufw не активен"; ok=0; }
for a in $ADMIN; do ufw show added | grep -qx "ufw allow from $a to any port $SSH_PORT proto tcp comment 'orbit:ssh'" || { echo "нет orbit:ssh для $a"; ok=0; }; done
if [ $ok = 1 ]; then systemctl disable --now orbit-ufw-rollback.timer; rm -f /etc/systemd/system/orbit-ufw-rollback.timer /etc/systemd/system/orbit-ufw-rollback.service; systemctl daemon-reload; echo "confirmed $(date +%T)" | tee -a /var/log/m4-rb.log; else echo NOT-CONFIRMED; exit 3; fi
