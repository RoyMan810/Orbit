# Подтверждение связи (CR-26): агент отвечает, значит SSH-правила и порт верны; успех снимает откат
P=$(sshd -T | awk '/^port /{print $2}')
ok=1
printf '%s\n' "$P" | grep -qx '22' || { echo "sshd слушает: $P; ожидался 22"; ok=0; }
ufw status | grep -q '^Status: active' || { echo "ufw не активен"; ok=0; }
ADDED=$(ufw show added)
printf '%s\n' "$ADDED" | grep -qxF "ufw allow from "'192.168.56.1'" to any port 22 proto tcp comment 'orbit:ssh'" || { echo "нет правила SSH от "'192.168.56.1'; ok=0; }
printf '%s\n' "$ADDED" | grep -qxF "ufw allow from "'fd17::1'" to any port 22 proto tcp comment 'orbit:ssh'" || { echo "нет правила SSH от "'fd17::1'; ok=0; }
if [ $ok = 1 ]; then
  systemctl disable --now orbit-ufw-rollback.timer
  rm -f /etc/systemd/system/orbit-ufw-rollback.timer /etc/systemd/system/orbit-ufw-rollback.service
  systemctl daemon-reload
  echo CONFIRMED
else
  echo NOT-CONFIRMED
  exit 3
fi
