#!/bin/sh
# Сертификаты ingress-nginx на main. Создаётся Orbit, правки вручную будут перезаписаны.
# Режимы: prepare | issue | issue-missing | reload | reload-if-renewed (modules/ingress-nginx/README.md).
# Список доменов и cert_mode лежат здесь, а не в команде стека: смена доменов не даёт stack.update и перезапуска ingress.
set -eu
cd "$(dirname "$0")"

MODE='acme_http01'
ACME_SERVER='letsencrypt'
ACME_EMAIL=''
# Orbit: тот же образ и digest, что у сервиса acme в compose.yaml
ACME_IMAGE='ghcr.io/acmesh-official/acme.sh:3.1.8@sha256:dfe04d8b59da9d3cfaaf3fc9339ad06492a6c85fc4cce0c0ba94ed9966a9f22f'
PROJECT=orbit-ingress

ngx() { docker compose -p "$PROJECT" exec -T nginx nginx -c /etc/nginx/orbit/nginx.conf "$@"; }
acme() { docker compose -p "$PROJECT" exec -T acme acme.sh "$@"; }

# Проверка конфигурации и перезагрузка без перезапуска контейнера; метка нужна суточной проверке
# цепочка через &&: при вызове слева от || set -e внутри функции не действует, отказ nginx -t потерялся бы
nginx_reload() {
  ngx -t &&
  ngx -s reload &&
  touch .orbit-reloaded &&
  echo reloaded
}

# Курица и яйцо ACME: блоки 443 ссылаются на сертификаты, которых ещё нет. Домену без сертификата
# подкладывается самоподписанная пара на 1 день; настоящий сертификат заменит её после выпуска.
# При custom заглушка не создаётся: отсутствие своего сертификата не маскируется.
prepare() {
  [ "$MODE" != custom ] || return 0
  for d in 'komodo.example.com' 'orbit.example.com' 'panel.example.com' 'sub.example.com' ; do
    if [ -s "certs/$d/fullchain.pem" ] && [ -s "certs/$d/privkey.pem" ]; then continue; fi
    mkdir -p "certs/$d"
    docker run --rm --entrypoint openssl -v "$PWD/certs:/certs" "$ACME_IMAGE" req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj "/CN=$d" -keyout "/certs/$d/privkey.pem" -out "/certs/$d/fullchain.pem"
  done
}

# Учётная запись ACME регистрируется один раз на пару сервер+email: отметка в томе acme.sh (./acme), без флагов сверх README acme.sh
register() {
  if [ "$(cat acme/.orbit-account 2>/dev/null)" = "$ACME_SERVER $ACME_EMAIL" ]; then return 0; fi
  acme --register-account -m "$ACME_EMAIL" --server "$ACME_SERVER" || return 1
  mkdir -p acme
  echo "$ACME_SERVER $ACME_EMAIL" > acme/.orbit-account
}

# Только acme_http01. $1: all | missing.
# missing: только домены, у которых нет отметки certs/<домен>/.acme-server с текущим ACME_SERVER (заглушка вместо сертификата).
# Отметка нужна, потому что acme.sh хранит CA домена: после смены acme_server обычный --issue отвечает «Skipping» (код 2)
# и остаётся сертификат прежнего CA; при отсутствии или отличии отметки выпуск идёт с --force.
# Код 2 у --issue без --force значит «ещё действителен». Функция вызывается и как «мягкая» (через ||): ошибки обрабатываются явно.
issue() {
  [ "$MODE" = acme_http01 ] || return 0
  if [ -z "$ACME_EMAIL" ]; then echo "не задан acme_email" >&2; return 1; fi
  # второй проход (повтор деплоя) ждёт первый: иначе домен выпускался бы дважды одновременно
  exec 9> .certs.lock
  if command -v flock >/dev/null; then flock 9 || return 1; fi
  failed=0
  installed=0
  registered=0
  for d in 'komodo.example.com' 'orbit.example.com' 'panel.example.com' 'sub.example.com' ; do
    marked=0
    [ "$(cat "certs/$d/.acme-server" 2>/dev/null)" != "$ACME_SERVER" ] || marked=1
    if [ "${1:-all}" = missing ] && [ "$marked" -eq 1 ]; then continue; fi
    if [ "$registered" -eq 0 ]; then
      register || { echo "acme.sh --register-account: отказ" >&2; return 1; }
      registered=1
    fi
    # .acme-issued: выпуск у этого CA уже прошёл (сбой был в --install-cert), повтор без --force и без лишнего дубля у Let's Encrypt
    force=''
    [ "$marked" -eq 1 ] || [ "$(cat "certs/$d/.acme-issued" 2>/dev/null)" = "$ACME_SERVER" ] || force=--force
    rc=0
    # shellcheck disable=SC2086
    acme --issue $force --server "$ACME_SERVER" -d "$d" -w /webroot || rc=$?
    if [ "$rc" -ne 0 ] && [ "$rc" -ne 2 ]; then
      echo "acme.sh --issue $d: код $rc" >&2
      failed=1
      continue
    fi
    mkdir -p "certs/$d"
    echo "$ACME_SERVER" > "certs/$d/.acme-issued"
    # --ecc обязателен: ключ по умолчанию на эллиптической кривой
    if acme --install-cert --ecc -d "$d" --key-file "/certs/$d/privkey.pem" --fullchain-file "/certs/$d/fullchain.pem"; then
      mkdir -p "certs/$d"
      echo "$ACME_SERVER" > "certs/$d/.acme-server"
      installed=1
    else
      echo "acme.sh --install-cert $d: отказ" >&2
      failed=1
    fi
  done
  if [ "$installed" -eq 1 ]; then nginx_reload || failed=1; fi
  [ "$failed" -eq 0 ]
}

# Сбой выпуска не должен ронять шаг reload: nginx уже перезагружен, ядро не должно откатывать файлы
issue_soft() {
  issue "$1" || echo "предупреждение: выпуск сертификатов не удался, повтор при следующем проходе" >&2
}

# Суточная проверка планировщика Orbit: продление acme.sh меняет fullchain.pem, nginx о нём не знает
reload_if_renewed() {
  if [ -e .orbit-reloaded ] && [ -z "$(find certs -name fullchain.pem -newer .orbit-reloaded 2>/dev/null | head -n 1)" ]; then
    echo unchanged
    return 0
  fi
  nginx_reload
}

case "${1:-}" in
  prepare) prepare ;;
  issue) issue all ;;
  issue-missing) issue missing ;;
  reload) prepare; nginx_reload; issue_soft missing ;;
  reload-if-renewed) reload_if_renewed ;;
  *) echo "usage: certs.sh prepare|issue|issue-missing|reload|reload-if-renewed" >&2; exit 2 ;;
esac
