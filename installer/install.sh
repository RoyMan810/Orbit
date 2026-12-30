#!/usr/bin/env bash
# Установщик контроллера Orbit: Docker, Komodo 2.4.0 (FerretDB), Orbit, Gatus и проба (модуль monitoring-gatus), ingress (nginx модуля ingress-nginx), сертификат.
# Повторный запуск безопасен: секреты и выпущенный сертификат сохраняются. Описание: installer/README.md.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true
shopt -s inherit_errexit

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TPL="$SCRIPT_DIR/templates"
ROOT=${ORBIT_INSTALL_ROOT:-/opt/orbit}
# В архиве релиза рядом лежит полная ссылка на образ этой версии по digest; в клоне репозитория файла нет
IMAGE_REF="$SCRIPT_DIR/orbit-image.ref"

ORBIT_DOMAIN="" KOMODO_DOMAIN="" ACME_EMAIL="" TLS_CERT="" TLS_KEY="" TLS_CA="" ACME_STAGING="" ORBIT_IMAGE_FILE="" ORBIT_IMAGE=""

log() { printf '==> %s\n' "$*"; }
die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<USAGE
Использование: install.sh [параметры]
  --orbit-domain <домен>    домен Orbit
  --komodo-domain <домен>   отдельный домен для агентов серверов; нужен только при восстановлении копии контроллера с двумя доменами
  --acme-email <email>      выпуск сертификата Let's Encrypt (HTTP-01)
  --acme-staging            выпуск на staging Let's Encrypt (проверка на VPS; сертификат не доверенный)
  --tls-cert <файл> --tls-key <файл>   свой сертификат и ключ (PEM) вместо ACME
  --tls-ca <файл>           корневой сертификат УЦ (PEM), если свой сертификат выдан непубличным УЦ
  --orbit-image <образ>     образ Orbit (по умолчанию образ этого релиза)
  --orbit-image-file <tar>  загрузить образ из файла (docker save) после установки Docker; тег из --orbit-image или из вывода docker load
Недостающие параметры спрашиваются в терминале.
USAGE
}

while [ $# -gt 0 ]; do
  case $1 in
    --orbit-domain) ORBIT_DOMAIN=${2:?}; shift 2 ;;
    --komodo-domain) KOMODO_DOMAIN=${2:?}; shift 2 ;;
    --acme-email) ACME_EMAIL=${2:?}; shift 2 ;;
    --acme-staging) ACME_STAGING=1; shift ;;
    --tls-cert) TLS_CERT=${2:?}; shift 2 ;;
    --tls-key) TLS_KEY=${2:?}; shift 2 ;;
    --tls-ca) TLS_CA=${2:?}; shift 2 ;;
    --orbit-image) ORBIT_IMAGE=${2:?}; shift 2 ;;
    --orbit-image-file) ORBIT_IMAGE_FILE=${2:?}; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "неизвестный параметр: $1" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "запускать от root"

check_os() {
  [ -r /etc/os-release ] || die "нет /etc/os-release"
  local id version_id
  id=$(. /etc/os-release && echo "${ID:-}")
  version_id=$(. /etc/os-release && echo "${VERSION_ID:-0}")
  [ "$(dpkg --print-architecture 2>/dev/null)" = amd64 ] || die "поддерживается только amd64"
  case $id in
    ubuntu) [ "$(printf '%s\n24.04\n' "$version_id" | sort -V | head -n1)" = 24.04 ] || die "нужен Ubuntu 24.04 или новее" ;;
    debian) [ "${version_id%%.*}" = 13 ] || die "нужен Debian 13" ;;
    *) die "поддерживаются Ubuntu 24.04+ и Debian 13, найдено: $id" ;;
  esac
}

ask() { # ask VAR "вопрос"
  local var=$1 answer
  if [ -n "${!var}" ]; then return 0; fi
  [ -t 0 ] || die "не задан параметр для $var, а терминала нет"
  read -r -p "$2: " answer
  printf -v "$var" '%s' "$answer"
}

retry() { # retry команда...: соединения с CDN рвутся, повтор продолжает скачивание с уже полученных слоёв
  local i
  for i in 1 2 3 4 5; do
    "$@" && return 0
    [ "$i" = 5 ] || { log "Сбой скачивания (попытка $i из 5), повтор через $((i * 10)) с"; sleep $((i * 10)); }
  done
  return 1
}

valid_domain() { [[ $1 =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$ ]]; }

# Порты 80/443 заняты не нашим nginx? (0 = заняты чужим)
port_busy_by_other() {
  # без канала в grep -q: под pipefail его ранний выход при большом выводе менял бы результат
  local out
  if out=$(docker ps --filter name='^orbit-nginx$' --filter status=running -q) && [ -n "$out" ]; then return 1; fi
  out=$(ss -ltnpH "( sport = :80 or sport = :443 )") && [ -n "$out" ]
}

install_docker() {
  if command -v docker >/dev/null && docker compose version >/dev/null 2>&1; then
    log "Docker уже установлен"; return
  fi
  log "Установка Docker Engine из apt-репозитория Docker"
  local id codename conflicting
  id=$(. /etc/os-release && echo "$ID")
  codename=$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
  apt-get update
  apt-get install -y ca-certificates curl
  # Конфликтующие пакеты по официальной инструкции (удаляются только установленные)
  conflicting=$(dpkg --get-selections docker.io docker-compose docker-compose-v2 docker-doc podman-docker containerd runc 2>/dev/null | cut -f1 || true)
  # shellcheck disable=SC2086
  [ -z "$conflicting" ] || apt-get remove -y $conflicting
  install -m 0755 -d /etc/apt/keyrings
  retry curl -fsSL "https://download.docker.com/linux/$id/gpg" -o /etc/apt/keyrings/docker.asc || die "не удалось скачать ключ репозитория Docker с download.docker.com. Проверьте доступ и повторите установщик: повтор безопасен"
  chmod a+r /etc/apt/keyrings/docker.asc
  cat > /etc/apt/sources.list.d/docker.sources <<DOCKER
Types: deb
URIs: https://download.docker.com/linux/$id
Suites: $codename
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
DOCKER
  # update вместе с install: при сбое сети apt-get update завершается успешно, и повтор одной установки не помог бы
  retry apt_docker || die "не удалось установить Docker из download.docker.com. Проверьте доступ и повторите установщик: повтор безопасен"
}

apt_docker() {
  apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

ensure_openssl() {
  command -v openssl >/dev/null && return
  apt-get update
  apt-get install -y openssl
}

# Секрет из файла; если файла нет, создаётся случайный (права 600), существующий не перегенерируется.
secret() {
  local file=$1
  if [ ! -s "$file" ]; then
    (umask 077; openssl rand -hex 24 > "$file")
    [ -s "$file" ] || die "не удалось создать секрет $file"
  fi
  chmod 600 "$file"
  cat "$file"
}

declare -A VARS
render() { # render шаблон -> stdout; все @@KEY@@ должны быть заменены
  local out k
  out=$(<"$1")
  for k in "${!VARS[@]}"; do out=${out//"@@$k@@"/${VARS[$k]}}; done
  if grep -qE '@@[A-Z0-9_]+@@' <<<"$out"; then die "в шаблоне $1 остались незаполненные поля"; fi
  printf '%s\n' "$out"
}

dc() { docker compose -p orbit -f "$ROOT/orbit/compose.yaml" "$@"; }

# Свой сертификат: покрывает домен Orbit и отдельный домен Komodo, если он задан, ключ от него. Код выхода -checkhost зависит от версии openssl, поэтому разбирается текст
check_cert() {
  local d pub
  pub=$(openssl x509 -noout -pubkey -in "$TLS_CERT" 2>/dev/null) || die "--tls-cert: не сертификат PEM: $TLS_CERT"
  for d in "$ORBIT_DOMAIN" "$KOMODO_DOMAIN"; do
    [[ "$(openssl x509 -noout -checkhost "$d" -in "$TLS_CERT" 2>/dev/null || true)" == *"does match"* ]] || die "сертификат $TLS_CERT не подходит домену $d"
  done
  [ "$pub" = "$(openssl pkey -pubout -passin pass: -in "$TLS_KEY" 2>/dev/null || true)" ] || die "ключ не подходит к сертификату или защищён паролем: $TLS_KEY"
}

print_snippet() {
  VARS[SSL_CERT]=/path/to/fullchain.pem
  VARS[SSL_KEY]=/path/to/privkey.pem
  cat <<'TXT'

--------------------------------------------------------------------
Порты 80/443 заняты, свой nginx не ставлю. Добавьте в http-контекст вашего nginx
(пути к сертификату, покрывающему домены ниже, укажите свои), затем nginx -t и reload.
Чтобы вместо этого поставить nginx Orbit: освободите порты, удалите /opt/orbit/.orbit-installed и
/opt/orbit/gatus/.orbit-installed и повторите установщик. Только сразу после первой установки,
пока Orbit не настроен: установщик заново создаст файлы контроллера и вернёт версии своего релиза.
--------------------------------------------------------------------
TXT
  render "$TPL/nginx-sites.conf"
  [ "$ORBIT_DOMAIN" = "$KOMODO_DOMAIN" ] || render "$TPL/nginx-komodo.conf"
}

# Имя сервера контроллера в Komodo и id в топологии Orbit: по hostname, приведённому к виду id (строчные, цифры, дефис)
server_name() {
  local n
  n=$(hostname | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9-]/-/g; s/^-*//' | cut -c1-63)
  printf '%s' "${n:-orbit-ctl}"
}

# ---------------------------------------------------------------- проверки и параметры
check_os
# Установка уже завершалась: compose, образы и ingress с тех пор меняет Orbit (обновления Komodo и Orbit, смена ingress). Перерендер откатил бы
# Core на уже обновлённой базе и потерял образ Orbit, поэтому повтор только запускает то, что установлено. Метка Gatus ставилась последней и раньше.
INSTALLED=""
if [ -e "$ROOT/.orbit-installed" ] || [ -e "$ROOT/gatus/.orbit-installed" ]; then INSTALLED=1; fi
if [ -z "$INSTALLED" ] && [ -z "$ORBIT_IMAGE" ] && [ -z "$ORBIT_IMAGE_FILE" ]; then
  [ -r "$IMAGE_REF" ] || die "образ Orbit не задан: install.sh запущен не из архива релиза (нет orbit-image.ref), задайте --orbit-image или --orbit-image-file"
  ORBIT_IMAGE=$(<"$IMAGE_REF")
fi
ask ORBIT_DOMAIN "Домен Orbit"
# агенты серверов подключаются через домен Orbit; отдельный домен задаётся только параметром
KOMODO_DOMAIN=${KOMODO_DOMAIN:-$ORBIT_DOMAIN}
# браузер и nginx работают со строчными: с заглавными не совпали бы Origin и каталог сертификата
ORBIT_DOMAIN=${ORBIT_DOMAIN,,}; KOMODO_DOMAIN=${KOMODO_DOMAIN,,}
valid_domain "$ORBIT_DOMAIN" || die "некорректный домен Orbit: $ORBIT_DOMAIN"
valid_domain "$KOMODO_DOMAIN" || die "некорректный домен Komodo: $KOMODO_DOMAIN"
KOMODO_ARGS=()
[ "$ORBIT_DOMAIN" = "$KOMODO_DOMAIN" ] || KOMODO_ARGS=(--komodo-domain "$KOMODO_DOMAIN")
[ -z "$ORBIT_IMAGE" ] || [[ $ORBIT_IMAGE =~ ^[A-Za-z0-9./:_@-]+$ ]] || die "некорректный образ: $ORBIT_IMAGE"
[ -z "$ACME_EMAIL" ] || [[ $ACME_EMAIL =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || die "некорректный --acme-email: $ACME_EMAIL"

[ -z "$ORBIT_IMAGE_FILE" ] || [ -r "$ORBIT_IMAGE_FILE" ] || die "не читается --orbit-image-file: $ORBIT_IMAGE_FILE"

# С бэкендом nftables и UFW контейнеры теряют выход в сеть. Поля нет в старом Docker или демон не отвечает: не отказ
# значение бывает с суффиксом (nftables+firewalld)
if command -v docker >/dev/null && [[ "$(docker info -f '{{.FirewallBackend.Driver}}' 2>/dev/null || true)" == nftables* ]]; then
  die 'Docker работает с бэкендом nftables, он не поддерживается: уберите "firewall-backend": "nftables" из /etc/docker/daemon.json и перезагрузите сервер'
fi

install_docker
if [ -n "$ORBIT_IMAGE_FILE" ]; then
  log "Загрузка образа Orbit из $ORBIT_IMAGE_FILE"
  loaded=$(docker load -i "$ORBIT_IMAGE_FILE") || die "docker load не удался"
  printf '%s\n' "$loaded"
  if [ -z "$ORBIT_IMAGE" ]; then
    # --orbit-image не задан: берём тег из вывода docker load
    ORBIT_IMAGE=$(printf '%s\n' "$loaded" | sed -n 's/^Loaded image: //p' | tail -n1)
    [ -n "$ORBIT_IMAGE" ] || die "в образе нет тега: задайте --orbit-image"
    [[ $ORBIT_IMAGE =~ ^[A-Za-z0-9./:_@-]+$ ]] || die "некорректный тег образа: $ORBIT_IMAGE"
  fi
  docker image inspect "$ORBIT_IMAGE" >/dev/null 2>&1 || die "после docker load нет образа $ORBIT_IMAGE: проверьте --orbit-image"
elif [ -z "$INSTALLED" ] && ! docker image inspect "$ORBIT_IMAGE" >/dev/null 2>&1; then
  log "Скачивание образа Orbit"
  retry docker pull "$ORBIT_IMAGE" || die "не удалось скачать образ Orbit $ORBIT_IMAGE. Проверьте доступ к реестру и повторите установщик: повтор безопасен"
fi
ensure_openssl
command -v ss >/dev/null || die "нет команды ss (пакет iproute2)"

OWN_INGRESS=1
if [ -n "$INSTALLED" ]; then
  log "Контроллер уже установлен: файлы не перерендериваются, параметры и --orbit-image не применяются (обновления и настройки в интерфейсе Orbit), только запуск"
  # ingress сменили на Caddy или его не ставили (порты 80/443 были заняты): nginx установщика не трогаем
  if [ ! -e "$ROOT/ingress/.orbit-installed" ] || { caddy=$(docker ps -a --filter name='^orbit-caddy$' -q) && [ -n "$caddy" ]; }; then OWN_INGRESS=0; fi
elif port_busy_by_other; then
  OWN_INGRESS=0
  log "Порты 80/443 заняты:"
  ss -ltnp "( sport = :80 or sport = :443 )"
fi

CERT_MODE=""
if [ "$OWN_INGRESS" = 1 ] && [ -z "$INSTALLED" ]; then
  if [ -n "$ACME_EMAIL" ]; then
    CERT_MODE=acme_http01
  elif [ -n "$TLS_CERT" ] || [ -n "$TLS_KEY" ]; then
    CERT_MODE=custom
  elif [ -t 0 ]; then
    read -r -p "Сертификат: 1) Let's Encrypt (HTTP-01), 2) свой PEM [1]: " choice
    case ${choice:-1} in
      1) ask ACME_EMAIL "Email для Let's Encrypt"; CERT_MODE=acme_http01 ;;
      2) ask TLS_CERT "Путь к сертификату (fullchain PEM)"; ask TLS_KEY "Путь к ключу (PEM)"; CERT_MODE=custom ;;
      *) die "неверный выбор" ;;
    esac
  else
    die "задайте --acme-email или --tls-cert и --tls-key"
  fi
  if [ "$CERT_MODE" = custom ]; then
    [ -r "$TLS_CERT" ] && [ -r "$TLS_KEY" ] || die "не читаются файлы сертификата или ключа"
    check_cert
  fi
fi
if [ -n "$TLS_CA" ]; then
  [ -r "$TLS_CA" ] || die "не читается --tls-ca: $TLS_CA"
  openssl x509 -noout -in "$TLS_CA" 2>/dev/null || die "--tls-ca: не сертификат PEM"
fi

# ---------------------------------------------------------------- каталоги и секреты
log "Подготовка каталогов и секретов в $ROOT"
mkdir -p "$ROOT/komodo/secrets" "$ROOT/orbit/secrets" "$ROOT/orbit/data" /etc/komodo/backups
chmod 700 "$ROOT/komodo/secrets" "$ROOT/orbit/secrets" "$ROOT/orbit/data"

DB_PASSWORD=$(secret "$ROOT/komodo/secrets/db-password")
WEBHOOK_SECRET=$(secret "$ROOT/komodo/secrets/webhook-secret")
JWT_SECRET=$(secret "$ROOT/komodo/secrets/jwt-secret")
BOOTSTRAP_PASSWORD=$(secret "$ROOT/orbit/secrets/bootstrap-admin")
WIZARD_CODE=$(secret "$ROOT/orbit/secrets/wizard-code")
# Секрет приёмника событий Gatus (/hooks/gatus/<точка>/<секрет>): в .env стека Gatus; Orbit читает его из каталога секретов
HOOK_GATUS=$(secret "$ROOT/orbit/secrets/hook-gatus")
# Orbit в контейнере работает от выделенного uid 10001: читает секреты, пишет данные
chown -R 10001:10001 "$ROOT/orbit/secrets" "$ROOT/orbit/data"

V6=""; [ -e /proc/net/if_inet6 ] && V6=1
IPV6=0; [ -z "$V6" ] || IPV6=1
SERVER_NAME=$(server_name)
ACME_SERVER=""
[ "$CERT_MODE" != acme_http01 ] || { ACME_SERVER=letsencrypt; [ -z "$ACME_STAGING" ] || ACME_SERVER=letsencrypt_test; }
VARS=(
  [ORBIT_DOMAIN]=$ORBIT_DOMAIN [KOMODO_DOMAIN]=$KOMODO_DOMAIN
  [DB_PASSWORD]=$DB_PASSWORD [WEBHOOK_SECRET]=$WEBHOOK_SECRET [JWT_SECRET]=$JWT_SECRET
  [BOOTSTRAP_PASSWORD]=$BOOTSTRAP_PASSWORD [HOSTNAME]=$SERVER_NAME
  [LISTEN6_443]=${V6:+"listen [::]:443 ssl;"}
  [SSL_CERT]=/etc/nginx/certs/fullchain.pem [SSL_KEY]=/etc/nginx/certs/privkey.pem
)

# Свой корень УЦ: Orbit (Node) доверяет ему при запросах к Komodo через NODE_EXTRA_CA_CERTS
if [ -n "$TLS_CA" ]; then
  install -D -m 644 "$TLS_CA" "$ROOT/orbit/ca/ca.pem"
fi

if [ -z "$INSTALLED" ]; then
  (umask 077; render "$TPL/komodo.compose.env" > "$ROOT/komodo/compose.env")
  render "$TPL/komodo.compose.yaml" > "$ROOT/komodo/ferretdb.compose.yaml"
  # compose Orbit рендерит сам образ Orbit: тот же рендер использует обновление контроллера
  ORBIT_ARGS=(--image "$ORBIT_IMAGE" --orbit-domain "$ORBIT_DOMAIN" "${KOMODO_ARGS[@]}" --server-name "$SERVER_NAME"
    --cert-mode "$CERT_MODE" --acme-email "$ACME_EMAIL" --acme-server "$ACME_SERVER")
  [ -z "$TLS_CA" ] || ORBIT_ARGS+=(--ca)
  [ "$IPV6" = 1 ] || ORBIT_ARGS+=(--no-ipv6)
  docker run --rm "$ORBIT_IMAGE" node server/src/cli/render-controller-orbit.ts "${ORBIT_ARGS[@]}" > "$ROOT/orbit/compose.yaml" || die "не удалось отрендерить compose Orbit"
fi
# ---------------------------------------------------------------- Komodo
dck() { docker compose -p komodo -f "$ROOT/komodo/ferretdb.compose.yaml" --env-file "$ROOT/komodo/compose.env" "$@"; }
if [ -z "$INSTALLED" ]; then
  log "Скачивание образов Komodo"
  retry dck pull --policy missing || die "Komodo: не удалось скачать образы Komodo, FerretDB и PostgreSQL. Проверьте доступ к реестрам и повторите установщик: повтор безопасен"
fi
log "Запуск Komodo"
dck up -d
if [ -z "$INSTALLED" ]; then
  # Core при первом старте создаёт запись этого сервера с ключом агента, а агент мог ещё не создать ключ: тогда Core его отклоняет.
  # При перезапуске Core читает ключ заново
  for _ in $(seq 60); do dck exec -T periphery test -s /config/keys/periphery.pub && break; sleep 1; done
  dck restart core
fi

# ---------------------------------------------------------------- ingress и сертификат
# nginx и acme.sh контроллера: экземпляр модуля ingress-nginx в /opt/orbit/ingress (проект orbit-ingress).
# Файлы рендерит образ Orbit по шаблонам модуля (тот же рендер, что у Orbit), после запуска Orbit берёт стек под управление.
if [ "$OWN_INGRESS" = 1 ]; then
  INGRESS="$ROOT/ingress"
  # Метка .orbit-installed: после успешной установки ingress принадлежит Orbit (он берёт стек под управление и добавляет
  # сайты панели и др.). Повторный запуск установщика не рендерит файлы заново, иначе сайты пропали бы.
  if [ -e "$INGRESS/.orbit-installed" ]; then
    log "ingress контроллера уже установлен ($INGRESS/.orbit-installed): файлы не перерендериваются, только запуск"
    (cd "$INGRESS" && docker compose -p orbit-ingress up -d) || die "ingress: не удалось запустить nginx"
  else
    log "Рендер ingress контроллера (модуль ingress-nginx) в $INGRESS"
    mkdir -p "$INGRESS"
    RENDER_ARGS=(--out /out --server-name "$SERVER_NAME" --orbit-domain "$ORBIT_DOMAIN" "${KOMODO_ARGS[@]}" --cert-mode "$CERT_MODE")
    [ "$IPV6" = 1 ] || RENDER_ARGS+=(--no-ipv6)
    if [ "$CERT_MODE" = acme_http01 ]; then RENDER_ARGS+=(--acme-email "$ACME_EMAIL" --acme-server "$ACME_SERVER"); fi
    # от root: каталог принадлежит root, файлы стека пишет и Komodo (root)
    docker run --rm --user 0:0 -v "$INGRESS:/out" "$ORBIT_IMAGE" node server/src/cli/render-controller-ingress.ts "${RENDER_ARGS[@]}" || die "не удалось отрендерить ingress контроллера"

    if [ "$CERT_MODE" = custom ]; then
      log "Копирование своего сертификата в каталог каждого домена"
      for d in "$ORBIT_DOMAIN" "$KOMODO_DOMAIN"; do
        install -d -m 755 "$INGRESS/certs/$d"
        install -m 644 "$TLS_CERT" "$INGRESS/certs/$d/fullchain.pem"
        install -m 600 "$TLS_KEY" "$INGRESS/certs/$d/privkey.pem"
      done
    fi

    # prepare: самоподписанная пара на 1 день для доменов без сертификата (nginx без неё не стартует);
    # reload: nginx -t и перезагрузка, затем при ACME выпуск настоящего сертификата тем же скриптом (путь один, что и у Orbit)
    log "Скачивание образов nginx и acme.sh"
    (cd "$INGRESS" && retry docker compose -p orbit-ingress pull --policy missing) || die "ingress: не удалось скачать образы nginx и acme.sh. Проверьте доступ к реестру и повторите установщик: повтор безопасен"
    log "Запуск nginx${ACME_SERVER:+ и выпуск сертификата ($ACME_SERVER)}"
    (
      cd "$INGRESS"
      sh ./certs.sh prepare
      docker compose -p orbit-ingress up -d
      sh ./certs.sh reload
      # reload: выпуск при сбое только предупреждает; установщик требует результата (повтор безопасен)
      sh ./certs.sh issue
    ) || die "ingress: запуск или выпуск сертификата не удался (certs.sh); проверьте DNS и порт 80, затем повторите установщик"
    touch "$INGRESS/.orbit-installed"
  fi
fi

# ---------------------------------------------------------------- Orbit
log "Запуск Orbit"
dc up -d orbit

# ---------------------------------------------------------------- Gatus и проба каскада
# Gatus контроллера: экземпляр модуля monitoring-gatus в /opt/orbit/gatus (проект orbit-gatus), роль monitoring.
# Файлы рендерит образ Orbit по шаблонам модуля; Orbit берёт стек под управление так же, как ingress. Метка .orbit-installed: после
# успешной установки стек принадлежит Orbit, повторный запуск файлы не перерендеривает (иначе пропали бы файлы, которые пишет Orbit).
GATUS="$ROOT/gatus"
if [ -e "$GATUS/.orbit-installed" ]; then
  log "Gatus контроллера уже установлен ($GATUS/.orbit-installed): файлы не перерендериваются, только запуск"
  (cd "$GATUS" && docker compose -p orbit-gatus up -d) || die "gatus: не удалось запустить стек"
else
  log "Рендер Gatus контроллера (модуль monitoring-gatus) в $GATUS"
  mkdir -p "$GATUS"
  # секрет передаётся окружением (-e без значения), а не аргументом: аргументы видны в списке процессов
  ORBIT_HOOK_GATUS="$HOOK_GATUS" docker run --rm --user 0:0 -e ORBIT_HOOK_GATUS -v "$GATUS:/out" "$ORBIT_IMAGE" node server/src/cli/render-controller-gatus.ts \
    --out /out --server-name "$SERVER_NAME" --orbit-domain "$ORBIT_DOMAIN" "${KOMODO_ARGS[@]}" || die "не удалось отрендерить Gatus контроллера"
  # скачивание отдельно от запуска: при сбое ни один контейнер стека не создаётся
  log "Скачивание образов Gatus и пробы"
  # --policy missing: образы, уже лежащие локально, не запрашиваются, и сбой реестра им не мешает
  (cd "$GATUS" && retry docker compose -p orbit-gatus pull --policy missing) || die "gatus: не удалось скачать образы Gatus и пробы; стек Gatus не запускался, Orbit уже запущен. Проверьте доступ к ghcr.io и повторите установщик: повтор безопасен, он продолжит установку"
  log "Запуск Gatus и пробы"
  (cd "$GATUS" && docker compose -p orbit-gatus up -d) || die "gatus: не удалось запустить стек"
  touch "$GATUS/.orbit-installed"
fi

touch "$ROOT/.orbit-installed"

if [ "$OWN_INGRESS" = 0 ] && [ -z "$INSTALLED" ]; then print_snippet; fi

# правила UFW здесь не меняются: ими управляет администратор, позже план Orbit
UFW_STATUS=$(LC_ALL=C LANGUAGE=C ufw status 2>/dev/null || true)
if grep -q '^Status: active' <<<"$UFW_STATUS" && ! grep -qE '^([0-9:]+,)*443(,[0-9:]+)*(/tcp)? +ALLOW( IN)? +Anywhere' <<<"$UFW_STATUS"; then
  printf '\nВнимание: UFW включён, а разрешения для порта 443 в нём не видно. Если мастер не открывается, выполните:\n  ufw allow 443/tcp\nПорт нужен всем: через него открываются Orbit (вход по паролю и коду 2FA) и подключаются агенты серверов.\n'
fi

# в конце установки: на свежем сервере служба времени успевает синхронизироваться; без timedatectl проверить нечем
check_clock() {
  [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null || true)" = no ] || return 0
  printf '\nВнимание: часы сервера не синхронизированы (сейчас %s). Если они спешат или отстают, коды 2FA не подойдут. Проверьте время и включите синхронизацию:\n  timedatectl\n  timedatectl set-ntp true\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')"
}
check_clock

cat <<TXT

Готово. Мастер Orbit (код во фрагменте URL, в access.log не попадает):
  https://$ORBIT_DOMAIN/setup#code=$WIZARD_CODE
Секреты: $ROOT/orbit/secrets (600), $ROOT/komodo/secrets (600).
TXT
