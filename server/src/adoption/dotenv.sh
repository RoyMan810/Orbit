# Чтение и построчная правка .env принятого проекта (ТЗ 15). Перед скриптом Orbit задаёт: DIR, SALT, MODE (read, write, restore),
# PROJECT и MAIN (проект compose и контейнер роли),
# NAMES (несекретные), SECRETS (секретные), SUM (хеш .env из плана) и массив NEW (имя -> новое значение).
# Файл целиком с сервера не уходит: наружу идут только значения несекретных параметров и хеш с солью.
export LC_ALL=C
die() { echo "orbit: $1"; exit 1; }
cd "$DIR" || die 'каталог проекта не найден'
[ -f .env ] && [ ! -L .env ] || die 'в каталоге проекта нет обычного файла .env'
sum() { { printf %s "$SALT"; cat "$1"; } | sha256sum | cut -d' ' -f1; }
swap() { chmod --reference=.env "$tmp" && chown --reference=.env "$tmp" && mv -f "$tmp" .env || die 'файл .env не записан'; }

if [ "$MODE" = restore ]; then
  [ "$(sum .env)" = "$SUM" ] && exit 0
  # копия могла остаться от прошлой правки
  [ -f .env.orbit-backup ] && [ "$(sum .env.orbit-backup)" = "$SUM" ] || die 'прежнего .env в копии .env.orbit-backup нет'
  # правка повторяется над копией: так видно, тот ли сейчас .env, который записал Orbit
  src=.env.orbit-backup
else
  src=.env
fi

have=$(sum .env)
[ "$MODE" != write ] || [ "$have" = "$SUM" ] || die 'файл .env изменился после построения плана, постройте его заново'
# разбор как в read.sh, но значения такие, какими их видит docker compose: "NAME= # c" для него значение "# c"
kvre='^([[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_.-]*)[[:space:]]*=[[:space:]]*)(.*)$'
dq='^(([^"\\]|\\.)*)"'
sq="^([^']*)'"
mainenv=
if [ "$MODE" = read ]; then
  mainenv=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$MAIN") || die "контейнер $MAIN не прочитан"
  mainenv=$'\n'$mainenv$'\n'
fi
declare -A seen
keys=()
out=
eol=
next() {
  if IFS= read -r raw; then eol=$'\n'; return 0; fi
  eol=
  [ -n "$raw" ]
}
while next; do
  line=${raw%$'\r'}
  whole=$raw$eol
  if [[ ! $line =~ $kvre ]]; then out+=$whole; continue; fi
  # shellcheck disable=SC1007  # намеренно присваиваются пустые строки
  head=${BASH_REMATCH[1]} name=${BASH_REMATCH[3]} val=${BASH_REMATCH[4]} rest= re= multi=
  case $val in \"*) re=$dq ;; \'*) re=$sq ;; esac
  if [ -n "$re" ]; then
    val=${val:1}
    until [[ $val =~ $re ]]; do
      multi=1
      next || die 'в файле .env не закрыта кавычка'
      whole+=$raw$eol
      val+=$'\n'${raw%$'\r'}
    done
    rest=${val:${#BASH_REMATCH[0]}}
    val=${BASH_REMATCH[1]}
    # без кавычек решётка вплотную стала бы частью значения
    [[ $rest != \#* ]] || rest=" $rest"
  elif [[ $val == \#* ]]; then
    rest=" $val"
  else
    all=$val
    val=${val%%[[:space:]]#*}
    val=${val%"${val##*[![:space:]]}"}
    rest=${all:${#val}}
  fi
  keys+=("$name")
  case " $NAMES $SECRETS " in
    *" $name "*)
      [ -z "${seen[$name]}" ] || die "параметр $name задан в .env несколько раз: оставьте одну строку"
      [ -z "$multi" ] || die "значение $name в .env занимает несколько строк: Orbit его не меняет"
      [[ $rest =~ ^[[:space:]]*(#.*)?$ ]] || die "строку $name в .env Orbit не разобрал: после значения стоит лишний текст"
      seen[$name]=1
      if [ "$MODE" = read ]; then
        case " $SECRETS " in
          *" $name "*) if [ -n "$val" ]; then echo "orbit-secret: $name"; fi ;;
          *) echo "orbit-param: $name $(printf %s "$val" | base64 -w0)" ;;
        esac
        [[ $mainenv == *$'\n'"$name=$val"$'\n'* ]] || echo "orbit-stale: $name"
      elif [ -n "${NEW[$name]+x}" ]; then
        new=${NEW[$name]}
        # пустое значение перед комментарием compose прочёл бы как сам комментарий
        [ -n "$new" ] || [ -z "$rest" ] || new='""'
        whole=$head$new$rest
        [[ $raw == *$'\r' ]] && whole+=$'\r'
        whole+=$eol
      fi
      ;;
  esac
  out+=$whole
done <"$src"
if [ "$MODE" = read ]; then
  # тот же .env бывает в env_file и у соседей (в официальном compose панели у базы): деплой пересоздаст и их
  list=$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Names}}') || die 'список контейнеров проекта не прочитан'
  for c in $list; do
    [ "$c" != "$MAIN" ] || continue
    env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$c") || die "контейнер $c не прочитан"
    env=$'\n'$env
    all=${keys[0]:+1} own=
    for name in "${keys[@]}"; do [[ $env == *$'\n'"$name="* ]] || all=; done
    for name in $NAMES $SECRETS; do [[ $env != *$'\n'"$name="* ]] || own=1; done
    [ -z "$all$own" ] || echo "orbit-also: $c"
  done
  echo "orbit-sum: $have"
  exit 0
fi
for name in "${!NEW[@]}"; do
  [ -z "${seen[$name]}" ] || continue
  [ -z "$out" ] || [[ $out == *$'\n' ]] || out+=$'\n'
  out+=$name=${NEW[$name]}$'\n'
done
if [ "$MODE" = restore ]; then
  printf %s "$out" | cmp -s - .env || die 'файл .env изменили во время процедуры: прежние значения лежат в .env.orbit-backup, верните их сами'
fi
tmp=$(mktemp .orbit-env.XXXXXX) || die 'нет места или прав на запись'
trap 'rm -f "$tmp"' EXIT
if [ "$MODE" = restore ]; then
  cat .env.orbit-backup >"$tmp" || die 'файл .env не записан'
  swap
  exit 0
fi
printf %s "$out" >"$tmp" || die 'файл .env не записан'
cp -p --remove-destination .env .env.orbit-backup || die 'копия .env не записана'
swap
