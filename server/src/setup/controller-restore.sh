#!/usr/bin/env bash
# Восстановление контроллера из бэкапа.
# Работает на хосте контроллера отдельным юнитом orbit-restore.service: юнит переживает остановку Core, periphery и Orbit, а после
# kill или перезагрузки systemd запускает скрипт снова. Обрыв на шагах 1-6: они повторяются с начала (все данные берутся из архива),
# позже: готовые шаги пропускаются. Запускает Orbit: server/src/setup/controller-restore.ts кладёт скрипт и данные в <каталог>.
# Использование: controller-restore.sh <каталог>. В каталоге: backup/ (распакованный архив), restore.env (KM_IMAGE),
# km-expect.txt (счётчики km из manifest.json: имя<TAB>число), entries.tsv (роль<TAB>каталог на хосте<TAB>имя в архиве).
# Итог по шагам пишется в <каталог>/result.json.
# Сбой на шагах 1-6 (Orbit не тронут): скрипт возвращает состояние установщика (down -v, прежние compose.env и secrets, up -d):
# Komodo заново создаёт стартового администратора из KOMODO_INIT_ADMIN_*, как при установке. Итог failed, recovery=installer_restored:
# восстановление можно повторить из мастера. Вернуть не удалось: recovery=installer_broken, нужен повторный install.sh
# (installer/README.md). Сбой на шагах 7-9: данные уже заменены, recovery пуст.
set -uo pipefail

DIR=${1:?каталог восстановления}
ROOT=${ORBIT_RESTORE_ROOT:-/opt/orbit}
SHM=${ORBIT_RESTORE_SHM:-/dev/shm}
SRC=$DIR/backup
RESULT=$DIR/result.json
# shellcheck disable=SC1091
. "$DIR/restore.env"
: "${KM_IMAGE:?}"
WAIT=${WAIT_SECS:-180}
STABLE=${STABLE_SECS:-15}

umask 077
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# state running в result.json пишет Orbit перед запуском; итог ok или failed значит, что продолжать нечего
if grep -qE '^\{"state":"(ok|failed)"' "$RESULT" 2>/dev/null; then exit 0; fi
STEPS=$(sed -n 's/.*"steps":\[\(.*\)\],"error":.*/\1/p' "$RESULT" 2>/dev/null)
WARNS=$(sed -n 's/.*"warnings":\[\(.*\)\],"recovery":.*/\1/p' "$RESULT" 2>/dev/null)
has_step() { case "$STEPS" in *"\"step\":\"$1\",\"ok\":true"*) return 0 ;; esac; return 1; }
has_step up || { STEPS=""; WARNS=""; }
RECOVERY=""
ROLLBACK=0
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
# ненулевой код: иначе systemd счёл бы SIGTERM чистым завершением и не запустил скрипт снова
trap 'exit 143' TERM

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
clean() { printf %s "$1" | tr -d '"\\\000-\037' | cut -c1-500; }
# state: running | ok | failed; error: текст или пусто
write_result() {
  local err=null rec=null
  [ -z "${2:-}" ] || err="\"$(clean "$2")\""
  [ -z "$RECOVERY" ] || rec="\"$RECOVERY\""
  printf '{"state":"%s","started":"%s","updated":"%s","steps":[%s],"error":%s,"warnings":[%s],"recovery":%s}\n' "$1" "$STARTED" "$(now)" "$STEPS" "$err" "$WARNS" "$rec" >"$RESULT.tmp"
  chmod 644 "$RESULT.tmp"
  mv -f "$RESULT.tmp" "$RESULT"
}
ok_step() { STEPS="${STEPS:+$STEPS,}{\"step\":\"$1\",\"ok\":true,\"at\":\"$(now)\"}"; write_result running; }
warn() { WARNS="${WARNS:+$WARNS,}\"$(clean "$1")\""; }
fail() { # fail шаг сообщение: итог failed, Orbit поднимается обратно, чтобы мастер показал сбой
  STEPS="${STEPS:+$STEPS,}{\"step\":\"$1\",\"ok\":false,\"at\":\"$(now)\",\"error\":\"$(clean "$2")\"}"
  local tail=""
  if [ "$ROLLBACK" = 1 ]; then
    ROLLBACK=0
    if rollback_installer; then
      RECOVERY=installer_restored; tail=" Восстановление не выполнено, контроллер в состоянии после установки: можно повторить."
    else
      RECOVERY=installer_broken; tail=" Состояние установщика вернуть не удалось: повторите install.sh (installer/README.md)."
    fi
  fi
  docker compose -p orbit -f "$ROOT/orbit/compose.yaml" up -d orbit >/dev/null 2>&1 || true
  write_result failed "$1: $(clean "$2" | cut -c1-200).$tail"
  exit 1
}
own() { [ "$(id -u)" -ne 0 ] || chown -R 10001:10001 "$@"; }

KOMODO=$ROOT/komodo
dc() { docker compose -p komodo -f "$KOMODO/ferretdb.compose.yaml" --env-file "$KOMODO/compose.env" "$@"; }
oc() { docker compose -p orbit -f "$ROOT/orbit/compose.yaml" "$@"; }
# up -d возвращает 0 и тогда, когда Core тут же падает: шаг засчитывается по ответу службы (как в updates/controller-upgrade.sh)
containers_state() { docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}} {{.RestartCount}}' "$@" 2>/dev/null; }
wait_komodo() {
  local i=0 ids a b
  while [ "$i" -lt "$WAIT" ]; do
    if curl -fsS -m 5 -o /dev/null http://127.0.0.1:9120/version 2>/dev/null; then
      ids=$(dc ps -q core periphery 2>/dev/null | tr '\n' ' ')
      if [ -n "$ids" ]; then
        # shellcheck disable=SC2086
        a=$(containers_state $ids); sleep "$STABLE"; i=$((i + STABLE))
        # shellcheck disable=SC2086
        b=$(containers_state $ids)
        if [ "$a" = "$b" ] && ! grep -qv '^running healthy ' <<<"$b"; then return 0; fi
      fi
    fi
    sleep 2; i=$((i + 2))
  done
  return 1
}
wait_orbit() {
  local i=0
  while [ "$i" -lt "$WAIT" ]; do
    curl -fsS -m 5 -o /dev/null http://127.0.0.1:8080/api/health 2>/dev/null && return 0
    sleep 2; i=$((i + 2))
  done
  return 1
}
# каталог стека из архива -> хост: пустой каталог, затем копия (права и время сохраняются)
replace_dir() { mkdir -p "$2" && find "$2" -mindepth 1 -delete && cp -a "$1/." "$2/"; }

write_result running

# Состояние установщика (compose.env и secrets Komodo) сохраняется один раз: при сбое шагов 1-6 оно возвращается.
SAVED=$DIR/installer-state
# own до метки: каталог восстановления убирает Orbit (uid 10001), а после метки прерванный chown не повторился бы
if [ ! -e "$SAVED/.saved" ]; then
  { mkdir -p "$SAVED/secrets" && cp -a "$KOMODO/compose.env" "$SAVED/compose.env" && cp -a "$KOMODO/secrets/." "$SAVED/secrets/" \
    && own "$SAVED" && : >"$SAVED/.saved"; } \
    || { write_result failed "не удалось сохранить состояние установщика: ничего не изменено"; exit 1; }
fi
rollback_installer() {
  mkdir -p "$KOMODO/secrets" && install -m 600 "$SAVED/compose.env" "$KOMODO/compose.env" \
    && find "$KOMODO/secrets" -mindepth 1 -delete && cp -a "$SAVED/secrets/." "$KOMODO/secrets/" || return 1
  dc down -v >/dev/null 2>&1 || return 1
  dc up -d >/dev/null 2>&1
}
if ! has_step up; then
  ROLLBACK=1
  sync # архив и состояние установщика на диске до удаления БД: с них начинает продолжение
  # от прерванного запуска могли остаться km (держит сеть komodo_default, и down не удался бы) и файл с паролем БД
  docker rm -f orbit-restore-km >/dev/null 2>&1
  rm -f "$SHM"/orbit-restore.*

  # 1. Тома БД установщика новые и пустые: убираем (восстановление только в пустую БД)
  dc down -v >/dev/null 2>&1 || fail down "docker compose down -v не удался"
  docker volume inspect komodo_postgres-data >/dev/null 2>&1 && fail down "том БД Komodo остался после down -v: восстановление только в пустую БД"
  ok_step down

  # 2. Прежние окружение и секреты Komodo (без них пароль БД и JWT не совпадут с дампом)
  install -d -m 700 "$KOMODO/secrets"
  install -m 600 "$SRC/files/komodo.config/compose.env" "$KOMODO/compose.env" || fail env "нет compose.env в архиве"
  cp -a "$SRC/files/komodo.config/secrets/." "$KOMODO/secrets/" || fail env "нет secrets Komodo в архиве"
  chmod 700 "$KOMODO/secrets"; chmod 600 "$KOMODO"/secrets/* 2>/dev/null || true
  ok_step env

  # 3. Только БД
  dc up -d --wait postgres ferretdb >/dev/null 2>&1 || fail db "БД Komodo не поднялась"
  ok_step db

  # 4. km database restore образом той же версии, что Core. Код выхода сбоя не отражает: разбираем вывод.
  envf=$(mktemp -p "$SHM" orbit-restore.XXXXXX) || fail km "нет tmpfs для пароля БД"
  trap 'rm -rf "$TMP"; rm -f "$envf"' EXIT
  # restore берёт цель из KOMODO_CLI_DATABASE_TARGET_* (komo.do/docs/setup/backup), KOMODO_DATABASE_* не видит
  sed -n 's/^KOMODO_DATABASE_\(USERNAME\|PASSWORD\)=/KOMODO_CLI_DATABASE_TARGET_\1=/p' "$KOMODO/compose.env" >"$envf"
  [ "$(grep -c . "$envf")" -eq 2 ] || fail km "в compose.env нет данных БД"
  log=$TMP/km-restore.log
  docker run --rm --name orbit-restore-km --network komodo_default --env-file "$envf" -e KOMODO_CLI_DATABASE_TARGET_ADDRESS=ferretdb:27017 -e KOMODO_CLI_DATABASE_TARGET_DB_NAME=komodo \
    -v "$SRC/km:/backups:ro" "$KM_IMAGE" km database restore -y >"$log" 2>&1
  rc=$?
  rm -f "$envf"
  esc=$(printf '\033')
  sed "s/$esc\[[0-9;]*m//g" "$log" >"$log.plain"
  [ "$rc" -eq 0 ] || fail km "km завершился с кодом $rc"
  if grep -q 'ERROR' "$log.plain"; then fail km "km сообщил об ошибке: $(grep -m1 'ERROR' "$log.plain")"; fi
  # Счётчики: «[Коллекция]: Restored N items» против km-expect.txt (имя<TAB>число из manifest.json; строка km: «INFO [Server]: Restored 6 items»).
  # Сопоставление по имени в скобках; коллекции с 0 может не быть в выводе; неразобранная строка даёт предупреждение; сбой только при
  # расхождении чисел. Разбор строки совпадает с parseKmCounts в controller-restore.ts (общая таблица вариантов в тестах).
  if [ -s "$DIR/km-expect.txt" ]; then
    awk -F'\t' '
      function lastname(t,   r, nm) { nm = ""; r = t; while (match(r, /\[[^]]+\]/)) { nm = substr(r, RSTART + 1, RLENGTH - 2); r = substr(r, RSTART + RLENGTH) } return nm }
      NR == FNR { want[$1] = $2 + 0; next }
      /Restored/ {
        line = $0
        if (!match(line, /Restored[ \t]+[0-9]+[ \t]+items?/)) { print "W\tне разобрана строка km: " substr(line, 1, 120); next }
        pre = substr(line, 1, RSTART - 1); post = substr(line, RSTART + RLENGTH)
        tok = substr(line, RSTART, RLENGTH); match(tok, /[0-9]+/); n = substr(tok, RSTART, RLENGTH) + 0
        name = lastname(pre); if (name == "") name = lastname(post)
        if (name == "") { print "W\tв строке km нет имени коллекции: " substr(line, 1, 120); next }
        got[name] = n
      }
      END {
        for (k in want) { if (k in got) { if (got[k] != want[k]) print "M\t" k ": восстановлено " got[k] ", в бэкапе " want[k] } else if (want[k] > 0) print "M\t" k ": нет в выводе km, в бэкапе " want[k] }
        for (k in got) if (!(k in want) && got[k] > 0) print "M\t" k ": восстановлено " got[k] ", в бэкапе нет"
      }' "$DIR/km-expect.txt" "$log.plain" | sort >"$TMP/cmp"
    while IFS=$'\t' read -r kind text; do [ "$kind" = W ] && warn "$text"; done <"$TMP/cmp"
    bad=$(awk -F'\t' '$1 == "M" { print $2 }' "$TMP/cmp" | head -n3 | paste -sd';')
    [ -z "$bad" ] || fail km "счётчики km не сошлись с бэкапом: $bad"
  fi
  ok_step km

  # 5. Контейнеры Core и periphery создаются без запуска, ключи кладутся в общий том keys
  dc create core periphery >/dev/null 2>&1 || fail keys "docker compose create не удался"
  cid=$(dc ps -aq core | head -n1)
  [ -n "$cid" ] || fail keys "не найден контейнер core"
  docker cp "$SRC/volumes/komodo.keys/." "$cid:/config/keys" >/dev/null 2>&1 || fail keys "не удалось записать ключи в том keys"
  ok_step keys

  # 6.
  dc up -d core periphery >/dev/null 2>&1 || fail up "core и periphery не запустились"
  wait_komodo || fail up "Core не отвечает на 127.0.0.1:9120 или контейнеры core и periphery перезапускаются"
  ok_step up
  sync
  ROLLBACK=0 # данные Komodo приняты в работу: возврат к состоянию установщика невозможен
fi

# 7. Orbit: остановка, база и секреты из архива, запуск
if ! has_step orbit; then
  oc stop orbit >/dev/null 2>&1 || fail orbit "не удалось остановить Orbit"
  O=$ROOT/orbit
  rm -f "$O/data/orbit.db" "$O/data/orbit.db-wal" "$O/data/orbit.db-shm"
  install -m 600 "$SRC/files/orbit.data/orbit.db" "$O/data/orbit.db" || fail orbit "нет orbit.db в архиве"
  mkdir -p "$O/secrets" && find "$O/secrets" -mindepth 1 -delete && cp -a "$SRC/files/orbit.secrets/." "$O/secrets/" || fail orbit "нет secrets Orbit в архиве"
  chmod 700 "$O/secrets"
  # одноразовые секреты мастера: в восстановленной установке мастер завершён, они не нужны
  rm -f "$O/secrets/wizard-code" "$O/secrets/bootstrap-admin"
  if [ -d "$SRC/files/orbit.ca" ]; then replace_dir "$SRC/files/orbit.ca" "$O/ca" || fail orbit "не удалось вернуть ca"; fi
  own "$O/data/orbit.db" "$O/secrets" "$O/ca" 2>/dev/null
  oc up -d orbit >/dev/null 2>&1 || fail orbit "Orbit не запустился"
  wait_orbit || fail orbit "Orbit не отвечает на 127.0.0.1:8080/api/health"
  ok_step orbit
fi

restore_role() { # restore_role роль шаг
  local r path name
  while IFS=$'\t' read -r r path name; do
    [ "$r" = "$1" ] || continue
    replace_dir "$SRC/files/$name" "$path" || fail "$2" "не удалось вернуть $path"
    (cd "$path" && docker compose -p "orbit-$(basename "$path")" up -d </dev/null >/dev/null 2>&1) || fail "$2" "не удалось запустить стек $path"
  done <"$DIR/entries.tsv"
}
# 8. ingress. Проект compose: orbit-<имя каталога> (orbit-ingress, orbit-ingress-caddy, orbit-gatus по манифестам модулей).
# Ingress установщика (nginx) снимается до запуска восстановленного (порты 80/443) и только если в архиве есть свой ingress.
if ! has_step ingress; then
  if [ -d "$ROOT/ingress" ] && grep -q "^ingress$(printf '\t')" "$DIR/entries.tsv"; then (cd "$ROOT/ingress" && docker compose -p orbit-ingress down >/dev/null 2>&1) || fail ingress "не удалось остановить ingress установщика"; fi
  restore_role ingress ingress
  ok_step ingress
fi

# 9. Gatus
restore_role monitoring gatus
ok_step gatus

write_result ok
