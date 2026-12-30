# Подтверждение связи: агент отвечает, значит SSH-правила и порт верны; успех снимает откат
# вывод ufw и bash разбирается по-английски, а локаль сервера может быть любой; ufw (Python) ставит LANGUAGE выше LC_ALL
export LC_ALL=C LANGUAGE=C
ID='11111111-2222-3333-4444-555555555555'
# откат первым делом удаляет метку применения; пока он идёт, его юнит не inactive
rolled_back() {
  [ "$(systemctl show orbit-ufw-rollback.service -p ActiveState --value)" != inactive ] || [ "$(cat /var/lib/orbit/ufw-apply-id 2>/dev/null)" != "$ID" ]
}
if [ "$(systemctl show orbit-ufw-rollback.timer -p NextElapseUSecMonotonic --value)" = infinity ]; then
  # таймера нет: либо уже подтверждено (потерян ответ), либо подтверждение оборвалось после снятия таймера, либо откат сработал
  if [ "$(cat /var/lib/orbit/ufw-confirmed-id 2>/dev/null)" = "$ID" ]; then echo CONFIRMED; exit 0; fi
  if rolled_back; then echo "откат уже сработал, новые правила не стоят"; exit 3; fi
fi
[ "$(cat /var/lib/orbit/ufw-apply-id 2>/dev/null)" = "$ID" ] || { echo "таймер взведён другим применением, новые правила не подтверждены"; exit 3; }
P=$(sshd -T | awk '/^port /{print $2}')
ok=1
printf '%s\n' "$P" | grep -qx '22' || { echo "sshd слушает: $P; ожидался 22"; ok=0; }
ufw status | grep -q '^Status: active' || { echo "ufw не активен"; ok=0; }
ADDED=$(ufw show added)
printf '%s\n' "$ADDED" | grep -qxF "ufw allow from "'192.168.56.1'" to any port 22 proto tcp comment 'orbit:ssh'" || { echo "нет правила SSH от "'192.168.56.1'; ok=0; }
printf '%s\n' "$ADDED" | grep -qxF "ufw allow from "'fd17::1'" to any port 22 proto tcp comment 'orbit:ssh'" || { echo "нет правила SSH от "'fd17::1'; ok=0; }
if [ $ok = 1 ]; then
  systemctl disable --now orbit-ufw-rollback.timer || { echo "таймер отката не снят"; exit 3; }
  # таймер мог сработать, пока шли проверки выше
  if rolled_back; then echo "откат уже сработал, новые правила не стоят"; exit 3; fi
  echo "$ID" > /var/lib/orbit/ufw-confirmed-id
  rm -f /etc/systemd/system/orbit-ufw-rollback.timer /etc/systemd/system/orbit-ufw-rollback.service
  systemctl daemon-reload
  echo CONFIRMED
else
  echo NOT-CONFIRMED
  exit 3
fi
