#!/usr/bin/env bash
# Установщик контроллера Orbit: Docker, Komodo 2.3.4 (FerretDB), Orbit, Gatus, nginx, сертификат.
# Повторный запуск безопасен: секреты и выпущенный сертификат сохраняются. Описание: installer/README.md.
set -euo pipefail
shopt -u patsub_replacement 2>/dev/null || true
shopt -s inherit_errexit

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TPL="$SCRIPT_DIR/templates"
ROOT=${ORBIT_INSTALL_ROOT:-/opt/orbit}
# TODO(M8): опубликовать образ Orbit в реестре и подставить настоящий адрес
DEFAULT_ORBIT_IMAGE="registry.example.invalid/orbit/orbit:latest"

ORBIT_DOMAIN="" KOMODO_DOMAIN="" ADMIN_ALLOW="" ACME_EMAIL="" TLS_CERT="" TLS_KEY="" TLS_CA="" ORBIT_IMAGE_FILE="" ORBIT_IMAGE="$DEFAULT_ORBIT_IMAGE"

log() { printf '==> %s\n' "$*"; }
die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<USAGE
Использование: install.sh [параметры]
  --orbit-domain <домен>    домен Orbit
  --komodo-domain <домен>   домен Komodo
  --admin-allow <список>    адреса администратора (IP/CIDR через запятую)
  --acme-email <email>      выпуск сертификата Let's Encrypt (HTTP-01)
  --tls-cert <файл> --tls-key <файл>   свой сертификат и ключ (PEM) вместо ACME
  --tls-ca <файл>           корневой сертификат УЦ (PEM), если свой сертификат выдан непубличным УЦ
  --orbit-image <образ>     образ Orbit (по умолчанию $DEFAULT_ORBIT_IMAGE)
  --orbit-image-file <tar>  загрузить образ из файла (docker save) после установки Docker; тег из --orbit-image или из вывода docker load
Недостающие параметры спрашиваются в терминале. DNS-01 появится позже.
USAGE
}

while [ $# -gt 0 ]; do
  case $1 in
    --orbit-domain) ORBIT_DOMAIN=${2:?}; shift 2 ;;
    --komodo-domain) KOMODO_DOMAIN=${2:?}; shift 2 ;;
    --admin-allow) ADMIN_ALLOW=${2:?}; shift 2 ;;
    --acme-email) ACME_EMAIL=${2:?}; shift 2 ;;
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

valid_domain() { [[ $1 =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$ ]]; }

# Порты 80/443 заняты не нашим nginx? (0 = заняты чужим)
port_busy_by_other() {
  if docker ps --filter name='^orbit-nginx$' --filter status=running -q | grep -q .; then return 1; fi
  ss -ltnpH "( sport = :80 or sport = :443 )" | grep -q .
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
  curl -fsSL "https://download.docker.com/linux/$id/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  cat > /etc/apt/sources.list.d/docker.sources <<DOCKER
Types: deb
URIs: https://download.docker.com/linux/$id
Suites: $codename
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
DOCKER
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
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

allow_lines() {
  local item items
  IFS=',' read -ra items <<<"$ADMIN_ALLOW"
  for item in "${items[@]}"; do printf '    allow %s;\n' "$item"; done
}

dc() { docker compose -p orbit -f "$ROOT/orbit/compose.yaml" "$@"; }

# Сертификат есть и его SAN (DNS) в точности домены Orbit и Komodo
cert_matches() {
  [ -s "$1" ] && [ -s "$CERTS/privkey.pem" ] || return 1
  local got want
  got=$(openssl x509 -noout -ext subjectAltName -in "$1" 2>/dev/null | grep -oE 'DNS:[^, ]+' | sort | tr '\n' ' ') || return 1
  want=$(printf 'DNS:%s\nDNS:%s\n' "$ORBIT_DOMAIN" "$KOMODO_DOMAIN" | sort | tr '\n' ' ')
  [ "$got" = "$want" ]
}

nginx_test() { # nginx -t: в запущенном контейнере или одноразово до первого старта
  if docker ps --filter name='^orbit-nginx$' --filter status=running -q | grep -q .; then
    docker exec orbit-nginx nginx -t -c /etc/nginx/orbit/nginx.conf
  else
    dc --profile ingress run --rm --no-deps nginx nginx -t -c /etc/nginx/orbit/nginx.conf
  fi
}

print_snippet() {
  VARS[SSL_CERT]=/path/to/fullchain.pem
  VARS[SSL_KEY]=/path/to/privkey.pem
  cat <<'TXT'

--------------------------------------------------------------------
Порты 80/443 заняты, свой nginx не ставлю. Добавьте в http-контекст вашего nginx
(пути к сертификату, покрывающему оба домена, укажите свои), затем nginx -t и reload:
--------------------------------------------------------------------
TXT
  render "$TPL/nginx-sites.conf"
}

# ---------------------------------------------------------------- проверки и параметры
check_os
ask ORBIT_DOMAIN "Домен Orbit"
ask KOMODO_DOMAIN "Домен Komodo"
ask ADMIN_ALLOW "Адреса администратора (IP/CIDR через запятую)"
valid_domain "$ORBIT_DOMAIN" || die "некорректный домен Orbit: $ORBIT_DOMAIN"
valid_domain "$KOMODO_DOMAIN" || die "некорректный домен Komodo: $KOMODO_DOMAIN"
[ "$ORBIT_DOMAIN" != "$KOMODO_DOMAIN" ] || die "домены Orbit и Komodo должны различаться"
[[ $ADMIN_ALLOW =~ ^[0-9a-fA-F:./,]+$ ]] || die "некорректный список --admin-allow: $ADMIN_ALLOW"
[[ $ORBIT_IMAGE =~ ^[A-Za-z0-9./:_@-]+$ ]] || die "некорректный образ: $ORBIT_IMAGE"

[ -z "$ORBIT_IMAGE_FILE" ] || [ -r "$ORBIT_IMAGE_FILE" ] || die "не читается --orbit-image-file: $ORBIT_IMAGE_FILE"

install_docker
if [ -n "$ORBIT_IMAGE_FILE" ]; then
  log "Загрузка образа Orbit из $ORBIT_IMAGE_FILE"
  loaded=$(docker load -i "$ORBIT_IMAGE_FILE") || die "docker load не удался"
  printf '%s\n' "$loaded"
  if [ "$ORBIT_IMAGE" = "$DEFAULT_ORBIT_IMAGE" ]; then
    # --orbit-image не задан: берём тег из вывода docker load
    ORBIT_IMAGE=$(printf '%s\n' "$loaded" | sed -n 's/^Loaded image: //p' | tail -n1)
    [ -n "$ORBIT_IMAGE" ] || die "в образе нет тега: задайте --orbit-image"
    [[ $ORBIT_IMAGE =~ ^[A-Za-z0-9./:_@-]+$ ]] || die "некорректный тег образа: $ORBIT_IMAGE"
  fi
  docker image inspect "$ORBIT_IMAGE" >/dev/null 2>&1 || die "после docker load нет образа $ORBIT_IMAGE: проверьте --orbit-image"
fi
ensure_openssl
command -v ss >/dev/null || die "нет команды ss (пакет iproute2)"

OWN_INGRESS=1
if port_busy_by_other; then
  OWN_INGRESS=0
  log "Порты 80/443 заняты:"
  ss -ltnp "( sport = :80 or sport = :443 )"
fi

CERT_MODE=""
if [ "$OWN_INGRESS" = 1 ]; then
  if [ -n "$ACME_EMAIL" ]; then
    CERT_MODE=acme
  elif [ -n "$TLS_CERT" ] || [ -n "$TLS_KEY" ]; then
    CERT_MODE=own
  elif [ -t 0 ]; then
    read -r -p "Сертификат: 1) Let's Encrypt (HTTP-01), 2) свой PEM, 3) DNS-01 [1]: " choice
    case ${choice:-1} in
      1) ask ACME_EMAIL "Email для Let's Encrypt"; CERT_MODE=acme ;;
      2) ask TLS_CERT "Путь к сертификату (fullchain PEM)"; ask TLS_KEY "Путь к ключу (PEM)"; CERT_MODE=own ;;
      3) die "DNS-01 будет позже (не входит в M1)" ;;
      *) die "неверный выбор" ;;
    esac
  else
    die "задайте --acme-email или --tls-cert и --tls-key"
  fi
  if [ "$CERT_MODE" = own ]; then
    [ -r "$TLS_CERT" ] && [ -r "$TLS_KEY" ] || die "не читаются файлы сертификата или ключа"
  fi
fi
if [ -n "$TLS_CA" ]; then
  [ -r "$TLS_CA" ] || die "не читается --tls-ca: $TLS_CA"
  openssl x509 -noout -in "$TLS_CA" 2>/dev/null || die "--tls-ca: не сертификат PEM"
fi

# ---------------------------------------------------------------- каталоги и секреты
log "Подготовка каталогов и секретов в $ROOT"
mkdir -p "$ROOT/komodo/secrets" "$ROOT/orbit/secrets" "$ROOT/orbit/data" "$ROOT/orbit/gatus" \
  "$ROOT/orbit/nginx/conf/sites" "$ROOT/orbit/nginx/certs" "$ROOT/orbit/nginx/webroot" "$ROOT/orbit/acme" \
  /etc/komodo/backups
chmod 700 "$ROOT/komodo/secrets" "$ROOT/orbit/secrets"

DB_PASSWORD=$(secret "$ROOT/komodo/secrets/db-password")
WEBHOOK_SECRET=$(secret "$ROOT/komodo/secrets/webhook-secret")
JWT_SECRET=$(secret "$ROOT/komodo/secrets/jwt-secret")
BOOTSTRAP_PASSWORD=$(secret "$ROOT/orbit/secrets/bootstrap-admin")
WIZARD_CODE=$(secret "$ROOT/orbit/secrets/wizard-code")
# Orbit в контейнере работает от выделенного uid 10001: читает секреты, пишет данные
chown -R 10001:10001 "$ROOT/orbit/secrets" "$ROOT/orbit/data"

V6=""; [ -e /proc/net/if_inet6 ] && V6=1
VARS=(
  [ORBIT_DOMAIN]=$ORBIT_DOMAIN [ADMIN_ALLOW]=$ADMIN_ALLOW [KOMODO_DOMAIN]=$KOMODO_DOMAIN [ORBIT_IMAGE]=$ORBIT_IMAGE
  [DB_PASSWORD]=$DB_PASSWORD [WEBHOOK_SECRET]=$WEBHOOK_SECRET [JWT_SECRET]=$JWT_SECRET
  [BOOTSTRAP_PASSWORD]=$BOOTSTRAP_PASSWORD [HOSTNAME]=$(hostname)
  [LISTEN6_80]=${V6:+"listen [::]:80 default_server;"}
  [LISTEN6_443]=${V6:+"listen [::]:443 ssl;"}
  [LISTEN6_443_DEFAULT]=${V6:+"listen [::]:443 ssl default_server;"}
  [ALLOW]=$(allow_lines) [ORBIT_CA_ENV]="" [ORBIT_CA_VOLUME]=""
  [SSL_CERT]=/etc/nginx/certs/fullchain.pem [SSL_KEY]=/etc/nginx/certs/privkey.pem
)

# Свой корень УЦ: Orbit (Node) доверяет ему при запросах к Komodo через NODE_EXTRA_CA_CERTS
if [ -n "$TLS_CA" ]; then
  install -D -m 644 "$TLS_CA" "$ROOT/orbit/ca/ca.pem"
  VARS[ORBIT_CA_ENV]="      NODE_EXTRA_CA_CERTS: /ca/ca.pem"
  VARS[ORBIT_CA_VOLUME]="      - ./ca/ca.pem:/ca/ca.pem:ro"
fi

(umask 077; render "$TPL/komodo.compose.env" > "$ROOT/komodo/compose.env")
render "$TPL/komodo.compose.yaml" > "$ROOT/komodo/ferretdb.compose.yaml"
render "$TPL/orbit.compose.yaml" > "$ROOT/orbit/compose.yaml"
render "$TPL/gatus.config.yaml" > "$ROOT/orbit/gatus/config.yaml"
render "$TPL/nginx.conf" > "$ROOT/orbit/nginx/conf/nginx.conf"
# Порт 80 нужен только для ACME HTTP-01; со своим сертификатом не слушаем (ТЗ 11)
if [ "$CERT_MODE" = acme ]; then
  render "$TPL/nginx-http.conf" > "$ROOT/orbit/nginx/conf/sites/00-http.conf"
else
  rm -f "$ROOT/orbit/nginx/conf/sites/00-http.conf"
fi

# ---------------------------------------------------------------- Komodo
log "Запуск Komodo 2.3.4"
docker compose -p komodo -f "$ROOT/komodo/ferretdb.compose.yaml" --env-file "$ROOT/komodo/compose.env" up -d

# ---------------------------------------------------------------- ingress и сертификат
CERTS="$ROOT/orbit/nginx/certs"
if [ "$OWN_INGRESS" = 1 ]; then
  PROFILES=(--profile ingress)
  SERVICES=(nginx)
  if [ "$CERT_MODE" = acme ]; then PROFILES+=(--profile acme); SERVICES+=(acme); fi
  log "Проверка и запуск nginx"
  nginx_test
  dc "${PROFILES[@]}" up -d "${SERVICES[@]}"

  if [ "$CERT_MODE" = own ]; then
    log "Копирование своего сертификата"
    install -m 644 "$TLS_CERT" "$CERTS/fullchain.pem"
    install -m 600 "$TLS_KEY" "$CERTS/privkey.pem"
  elif cert_matches "$CERTS/fullchain.pem"; then
    log "Сертификат уже выпущен для этих доменов, пропускаю"
  else
    log "Выпуск сертификата Let's Encrypt (HTTP-01)"
    FORCE=(); [ -s "$CERTS/fullchain.pem" ] && FORCE=(--force) # домены изменились: перевыпуск
    # TODO: форма docker exec для acme.sh не проверена на стенде (docs/m1/installer-research.md, п. 7)
    docker exec orbit-acme acme.sh --register-account -m "$ACME_EMAIL" --server letsencrypt
    rc=0
    docker exec orbit-acme acme.sh --issue --server letsencrypt "${FORCE[@]}" -d "$ORBIT_DOMAIN" -d "$KOMODO_DOMAIN" -w /webroot || rc=$?
    # код 2 у acme.sh: выпуск пропущен (сертификат ещё действителен), не ошибка
    [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ] || die "acme.sh --issue завершился с кодом $rc"
    # --ecc обязателен: ключ по умолчанию ec-256 (README acme.sh, «Valid values for keylength»)
    # TODO(M2): перезагрузка nginx после продления (ADR 0002, «Не решено»)
    docker exec orbit-acme acme.sh --install-cert --ecc -d "$ORBIT_DOMAIN" \
      --key-file /certs/privkey.pem --fullchain-file /certs/fullchain.pem
    chmod 600 "$CERTS/privkey.pem"
  fi

  render "$TPL/nginx-default.conf" > "$ROOT/orbit/nginx/conf/sites/05-default.conf"
  render "$TPL/nginx-sites.conf" > "$ROOT/orbit/nginx/conf/sites/10-https.conf"
  nginx_test
  docker exec orbit-nginx nginx -c /etc/nginx/orbit/nginx.conf -s reload
fi

# ---------------------------------------------------------------- Orbit и Gatus
log "Запуск Orbit и Gatus"
dc up -d orbit gatus

if [ "$OWN_INGRESS" = 0 ]; then print_snippet; fi

cat <<TXT

Готово. Мастер Orbit (код во фрагменте URL, в access.log не попадает):
  https://$ORBIT_DOMAIN/setup#code=$WIZARD_CODE
Секреты: $ROOT/orbit/secrets (600), $ROOT/komodo/secrets (600).
TXT
