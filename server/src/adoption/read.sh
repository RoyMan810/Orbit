# Чтение сервера для принятия: только чтение, на диск ничего не пишет. Секции с маркерами, в конце `### orbit:end`.
# Ядро добавляет перед скриптом SALT, PUBLIC_ENV, DATABASE_ENV и STATIC_FILES (discover.ts). Разбор: inventory.ts.
# Значения секретов не выводятся: env контейнеров только по именам из PUBLIC_ENV, из адресов postgres:// в DATABASE_ENV только имя базы, .env и compose только хешами с солью,
# из конфигурации nginx и Caddy только разрешённые директивы, адреса назначения без путей.
export LC_ALL=C LANGUAGE=C GIT_OPTIONAL_LOCKS=0
set -o pipefail
# предупреждения программ в терминале смешались бы с выводом; свои ошибки идут в fd 3
exec 3>&2 2>/dev/null
# ORBIT_ROOT только для тестов: префикс путей конфигурации хоста
ROOT=${ORBIT_ROOT:-}
s() { echo "### orbit:$1"; }
fail() { echo "orbit: $1" >&3; exit 1; }
command -v docker >/dev/null || fail 'нет docker'
command -v ss >/dev/null || fail 'нет ss'

s docker
v=$(docker version -f '{{.Server.Version}}') || fail 'docker version'
echo "engine $v"
v=$(docker compose version --short) || fail 'docker compose version'
echo "compose $v"

s projects
docker compose ls -a --format json || fail 'docker compose ls'
ids=$(docker ps -aq --no-trunc) || fail 'docker ps'

s containers
# id берётся из shell: поле .Id переключает docker inspect на разбор «сырого» JSON, где отсутствующий Health или имя
# bind-монтирования становятся ошибкой шаблона. Остальные имена полей совпадают в обоих режимах.
# Порты берутся действующие: случайный порт (-p 80) в настройках не назван. У остановленного контейнера действующих нет.
for c in $ids; do
  printf '{"id":"%s",' "$c"
  docker inspect -f '"name":{{json .Name}},"image":{{json .Config.Image}},"image_id":{{json .Image}},"created":{{json .Created}},"started":{{json .State.StartedAt}},"status":{{json .State.Status}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}""{{end}},"restarts":{{.RestartCount}},"network_mode":{{json .HostConfig.NetworkMode}},"ports":{{if .NetworkSettings.Ports}}{{json .NetworkSettings.Ports}}{{else}}{{json .HostConfig.PortBindings}}{{end}},"mounts":[{{range $i, $m := .Mounts}}{{if $i}},{{end}}{"type":{{json $m.Type}},"name":{{json $m.Name}},"source":{{json $m.Source}},"destination":{{json $m.Destination}},"rw":{{json $m.RW}}}{{end}}],"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"files":{{json (index .Config.Labels "com.docker.compose.project.config_files")}},"dir":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},"version_label":{{json (index .Config.Labels "org.opencontainers.image.version")}},"source_label":{{json (index .Config.Labels "org.opencontainers.image.source")}}}' "$c" || fail 'docker inspect'
done

# Имя базы из postgres://…@хост/имя. Адрес не по форме (незакодированные / ? @ в пароле) не выводится: в «имя» попал бы кусок пароля.
urlre='^postgres(ql)?([+][a-z0-9]+)?://[^/@?]*@[^/@?]+/([A-Za-z0-9_-]+)([?][^@]*)?$'
s env
for c in $ids; do
  docker inspect -f '{{range .Config.Env}}{{.}}{{"\x00"}}{{end}}' "$c" | while IFS= read -r -d '' kv; do
    name=${kv%%=*}
    val=${kv#*=}
    if [[ " $DATABASE_ENV " == *" $name "* && $val =~ $urlre ]]; then
      printf '%s\t%s\t%s\n' "$c" "$name" "${BASH_REMATCH[3]}"
      continue
    fi
    # адрес есть, имя не разобрано: само значение не выводится, только знак
    if [[ " $DATABASE_ENV " == *" $name "* && ${val,,} == *postgres*://* ]]; then printf '%s\t%s\t?\n' "$c" "$name"; continue; fi
    case " $PUBLIC_ENV " in *" $name "*) ;; *) continue ;; esac
    case $val in *$'\n'* | *$'\t'*) continue ;; esac
    printf '%s\t%s\t%s\n' "$c" "$name" "$val"
  done || fail 'docker inspect env'
done

s images
if [ -n "$ids" ]; then
  images=$(docker inspect -f '{{.Image}}' $ids | sort -u) || fail 'docker inspect image'
  # образ мог быть удалён при живом контейнере: это не ошибка, digest просто неизвестен
  for i in $images; do
    if d=$(docker image inspect -f '{{json .RepoDigests}}' "$i"); then printf '%s\t%s\n' "$i" "$d"; fi
  done
fi

pairs=$(for c in $ids; do
  docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}{{"\t"}}{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$c" || exit 1
done) || fail 'docker inspect labels'
list=$(printf '%s\n' "$pairs" | while IFS=$'\t' read -r dir files; do
  [ -n "$dir" ] || continue
  printf '%s\t%s\n' "$dir" "$dir/.env"
  IFS=, read -r -a arr <<<"$files"
  for f in "${arr[@]}"; do [ -z "$f" ] || printf '%s\t%s\n' "$dir" "$f"; done
done | sort -u)
dirs=$(printf '%s\n' "$list" | cut -f1 | sort -u)

s files
while IFS=$'\t' read -r dir f; do
  [ -n "$f" ] || continue
  h=-
  if [ -f "$f" ]; then
    h=$({ printf %s "$SALT"; cat -- "$f"; } | sha256sum) || fail 'чтение файла проекта'
    h=${h%% *}
  fi
  printf '%s\t%s\t%s\n' "$dir" "$f" "$h"
done <<<"$list"

# Разбор .env как в compose: export, кавычки (в том числе значение на несколько строк: ключи PEM), комментарии, CRLF.
# Многострочное значение обязательно склеивается: иначе строка base64 с `=` на конце ушла бы в вывод как имя переменной.
kvre='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_.-]*)[[:space:]]*=[[:space:]]*(.*)$'
dq='^(([^"\\]|\\.)*)"'
sq="^([^']*)'"
dotenv() {
  local line more name val re h
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    [[ $line =~ $kvre ]] || continue
    name=${BASH_REMATCH[2]}
    val=${BASH_REMATCH[3]}
    re=
    case $val in \"*) re=$dq ;; \'*) re=$sq ;; esac
    if [ -n "$re" ]; then
      val=${val:1}
      until [[ $val =~ $re ]]; do
        IFS= read -r more || [ -n "$more" ] || break
        val+=$'\n'${more%$'\r'}
      done
      [[ $val =~ $re ]] && val=${BASH_REMATCH[1]}
    else
      val=${val%%[[:space:]]#*}
      val=${val%"${val##*[![:space:]]}"}
    fi
    h=$(printf '%s%s' "$SALT" "$val" | sha256sum)
    printf '%s\t%s\t%s\n' "$1" "$name" "${h%% *}"
  done <"$1/.env"
}
s dotenv
while IFS= read -r dir; do
  if [ -n "$dir" ] && [ -f "$dir/.env" ]; then dotenv "$dir"; fi
done <<<"$dirs"

s git
# fsmonitor выключен: настройка чужого репозитория не должна запускать программы от root
g() { git -c safe.directory='*' -c core.fsmonitor=false -C "$dir" "$@"; }
while IFS= read -r dir; do
  [ -n "$dir" ] && [ -e "$dir/.git" ] || continue
  if desc=$(g describe --tags --always) && st=$(g status --porcelain --untracked-files=no); then
    exact=$(g describe --tags --exact-match)
    printf '%s\tref\t%s\t%s\n' "$dir" "$desc" "$exact"
    while IFS= read -r l; do [ -z "$l" ] || printf '%s\tM\t%s\n' "$dir" "${l:3}"; done <<<"$st"
  else
    printf '%s\tunknown\n' "$dir"
  fi
done <<<"$dirs"

s listen
usre='"([^"]*)",pid=([0-9]+)'
ss -H -tlnp | while read -r _ _ _ addr _ users; do
  port=${addr##*:}
  [ "$port" = 80 ] || [ "$port" = 443 ] || continue
  # shellcheck disable=SC1007  # намеренно присваиваются пустые строки
  proc= cid=
  if [[ $users =~ $usre ]]; then
    proc=${BASH_REMATCH[1]}
    # id контейнера в cgroup отличает nginx в host-сети от службы хоста
    cid=$(grep -o '[0-9a-f]\{64\}' "/proc/${BASH_REMATCH[2]}/cgroup" | head -n 1)
  fi
  printf '%s\t%s\t%s\t%s\n' "$port" "${addr%:*}" "$proc" "$cid"
done || fail 'ss'

# Только разрешённые директивы nginx. san: схема, хост и порт без пути (пути бывают секретными).
NGINX_AWK='
function san(u,  scheme) {
  scheme = ""
  if (match(u, /^[A-Za-z][A-Za-z0-9+.-]*:\/\//)) { scheme = substr(u, 1, RLENGTH); u = substr(u, RLENGTH + 1) }
  if (u ~ /^unix:/) return scheme "unix:"
  sub(/[\/?#].*$/, "", u)
  sub(/^.*@/, "", u)
  return scheme u
}
function emit(line) { gsub(/[\r\n]/, " ", line); print src "\t" file "\t" line }
function clean(x) { gsub(/[\t\r\n]/, " ", x); return x }
function push() { if (have) t[++nt] = tok; tok = ""; have = 0 }
function inside(name,  k) { for (k = 1; k <= depth; k++) if (head[k] == name) return 1; return 0 }
function rootok(  k) { for (k = 1; k <= depth; k++) if (head[k] == "location" && loc[k] != "/") return 0; return 1 }
function openb() {
  depth++
  head[depth] = nt ? t[1] : ""
  loc[depth] = nt == 2 ? t[2] : ""
  sni[depth] = head[depth] == "map" && t[2] == "$ssl_preread_server_name"
  var[depth] = t[3]
  if (head[depth] == "server") emit("server\t" (inside("stream") ? "stream" : "http"))
  if (head[depth] == "upstream") emit("upstream\t" clean(t[2]))
}
function closeb() {
  if (!depth) return
  if (head[depth] == "server" || head[depth] == "upstream") emit("end")
  depth--
}
function stmt(  d, i, line) {
  if (!nt) return
  d = t[1]
  if (head[depth] == "map") { if (sni[depth] && nt >= 2) emit("map\t" clean(var[depth]) "\t" clean(d) "\t" clean(san(t[2]))) }
  else if (head[depth] == "upstream") { if (d == "server") emit("upstream_server\t" clean(san(t[2]))) }
  else if (d == "listen" || d == "server_name") { line = d; for (i = 2; i <= nt; i++) line = line "\t" clean(t[i]); emit(line) }
  else if (d == "root" && rootok()) emit("root\t" clean(t[2]))
  else if (d == "proxy_pass") emit("proxy_pass\t" clean(san(t[2])))
  else if (d == "set" && t[3] ~ /^https?:\/\//) emit("proxy_pass\t" clean(san(t[3])))
}
{ text = text $0 "\n" }
END {
  n = length(text)
  for (i = 1; i <= n; i++) {
    c = substr(text, i, 1)
    if (c == "\\") { tok = tok c substr(text, ++i, 1); have = 1 }
    else if (q != "") { if (c == q) q = ""; else tok = tok c }
    else if ((c == "\"" || c == sq) && !have) { q = c; have = 1 }
    else if (c == "#" && !have) { while (i < n && substr(text, i, 1) != "\n") i++ }
    else if (c == "$" && substr(text, i + 1, 1) == "{" && (j = index(substr(text, i), "}"))) { tok = tok substr(text, i, j); i += j - 1; have = 1 }
    else if (c == " " || c == "\t" || c == "\r" || c == "\n") push()
    else if (c == ";") { push(); stmt(); nt = 0 }
    else if (c == "{") { push(); openb(); nt = 0 }
    else if (c == "}") { push(); closeb(); nt = 0 }
    else { tok = tok c; have = 1 }
  }
}'
# Только адреса сайтов, root и reverse_proxy. Caddyfile построчный: блок открывает `{` в конце строки.
# shortcut: сайт без фигурных скобок и include/import не разбираются; добавить, если встретятся на сервере.
CADDY_AWK='
function san(u,  scheme) {
  scheme = ""
  if (match(u, /^[A-Za-z][A-Za-z0-9+.-]*:\/\//)) { scheme = substr(u, 1, RLENGTH); u = substr(u, RLENGTH + 1) }
  sub(/[\/?#].*$/, "", u)
  sub(/^.*@/, "", u)
  return scheme u
}
function emit(line) { print src "\t" file "\t" line }
function upstreams(from, to,  k) { for (k = from; k <= to; k++) if (t[k] !~ /^[\/@*]/) emit("proxy_pass\t" san(t[k])) }
function pathed(  k) { for (k = 2; k <= depth; k++) if (scoped[k]) return 1; return 0 }
{
  sub(/\r$/, "")
  sub(/(^|[ \t])#.*$/, "")
  n = split($0, t)
  if (!n) next
  for (i = 1; i <= n; i++) { first = substr(t[i], 1, 1); if (first == "\"" || first == "`") t[i] = substr(t[i], 2, length(t[i]) - 2) }
  if (t[1] == "}") { if (depth) { if (depth == 1 && site) { emit("end"); site = 0 } depth-- } next }
  if (t[n] == "{") {
    depth++
    head[depth] = t[1]
    scoped[depth] = 0
    for (i = 2; i < n; i++) if (t[i] ~ /^[\/@]/) scoped[depth] = 1
    if (depth == 1) {
      addr = pending " " $0
      pending = ""
      sub(/\{[ \t]*$/, "", addr)
      gsub(/,/, " ", addr)
      m = split(addr, a)
      if (m && a[1] !~ /^\(/) { site = 1; emit("server\thttp"); for (i = 1; i <= m; i++) emit("server_name\t" san(a[i])) }
    } else if (site && t[1] == "reverse_proxy") upstreams(2, n - 1)
    next
  }
  if (!depth) { if (t[n] ~ /,$/) pending = pending " " $0; next }
  if (!site) next
  if (t[1] == "root" && !pathed() && (n == 2 || t[2] == "*") && t[n] ~ /^\//) emit("root\t" t[n])
  else if (t[1] == "reverse_proxy") upstreams(2, n)
  else if (head[depth] == "reverse_proxy" && t[1] == "to") upstreams(2, n)
}'

mounts=$(for c in $ids; do
  m=$(docker inspect -f '{{range .Mounts}}{{.Source}}{{"\t"}}{{.Destination}}{{println}}{{end}}' "$c") || exit 1
  while IFS= read -r l; do [ -z "$l" ] || printf '%s\t%s\n' "$c" "$l"; done <<<"$m"
done) || fail 'docker inspect mounts'
web_file() { # источник, вид, путь на хосте, путь для показа
  case $2 in
  nginx) awk -v src="$1" -v file="$4" -v sq="'" "$NGINX_AWK" "$3" ;;
  *) awk -v src="$1" -v file="$4" "$CADDY_AWK" "$3" ;;
  esac || fail 'разбор конфигурации ingress'
}
# в смонтированном каталоге и на хосте читаются только файлы конфигурации (не ключи и не сертификаты)
web=$(
  for f in "$ROOT"/etc/nginx/nginx.conf "$ROOT"/etc/nginx/conf.d/*.conf "$ROOT"/etc/nginx/sites-enabled/*; do
    [ ! -f "$f" ] || web_file host nginx "$f" "${f#"$ROOT"}"
  done
  [ ! -f "$ROOT/etc/caddy/Caddyfile" ] || web_file host caddy "$ROOT/etc/caddy/Caddyfile" /etc/caddy/Caddyfile
  while IFS=$'\t' read -r cid from to; do
    case $to in
    /etc/nginx | /etc/nginx/*) kind=nginx ;;
    /etc/caddy | /etc/caddy/* | */Caddyfile) kind=caddy ;;
    *) continue ;;
    esac
    if [ -f "$from" ]; then
      case $to in *.conf | */sites-enabled/* | *Caddyfile | *.caddy) web_file "$cid" "$kind" "$from" "$from" ;; esac
    elif [ -d "$from" ]; then
      while IFS= read -r f; do
        case $f in *.conf | */sites-enabled/* | *Caddyfile | *.caddy) [ ! -f "$f" ] || web_file "$cid" "$kind" "$f" "$f" ;; esac
      done < <(find "$from" -maxdepth 3 \( -type f -o -type l \) | sort)
    fi
  done <<<"$mounts"
) || exit 1
s web
[ -z "$web" ] || printf '%s\n' "$web"

s static
printf '%s\n' "$web" | while IFS=$'\t' read -r src _ directive root _; do
  [ "$directive" = root ] && [[ $root == /* ]] || continue
  dir=$ROOT$root
  if [ "$src" != host ]; then
    # путь внутри контейнера переводится в путь хоста по самому длинному монтированию
    # shellcheck disable=SC1007  # намеренно присваиваются пустые строки
    dir= best=0
    while IFS=$'\t' read -r cid from to; do
      [ "$cid" = "$src" ] && [[ $root/ == "${to%/}"/* ]] && [ ${#to} -gt $best ] || continue
      best=${#to}
      dir=$from${root#"${to%/}"}
    done <<<"$mounts"
  fi
  [ -n "$dir" ] && [ -d "$dir" ] || continue
  for f in $STATIC_FILES; do [ ! -f "$dir/$f" ] || printf '%s\t%s\t%s\n' "$src" "$root" "$f"; done
done | sort -u

s end
