# Проверка портов снаружи с хоста мониторинга; вывод: `<адрес> <порт> <proto> <результат>`
chk() {
  err=$(timeout 3 bash -c '</dev/tcp/$0/$1' "$1" "$2" 2>&1 >/dev/null); rc=$?
  case $rc in
    0) r=open ;;
    124) r=closed ;;
    1) case $err in *"Connection refused"*) r=filtered-pass ;; *) r=unknown ;; esac ;;
    *) r=unknown ;;
  esac
  echo "$1 $2 tcp $r"
}
chk '192.168.56.12' 22
chk 'fd17::2' 443
echo '192.168.56.12' 1234 udp unknown
