#!/usr/bin/env bash
# Восстановление контроллера из бэкапа (ТЗ 14.2, A12; порядок проверен на стенде M6, docs/m6/stand-results.md S4).
# Работает на хосте контроллера отдельным юнитом systemd (`systemd-run --unit orbit-restore --collect`, стенд S7): юнит переживает
# остановку Core, periphery и Orbit. Запускает Orbit: server/src/setup/controller-restore.ts кладёт скрипт и данные в <каталог>.
# Использование: controller-restore.sh <каталог>. В каталоге: backup/ (распакованный архив), restore.env (KM_IMAGE, HAS_KEYS),
# km-expect.txt (счётчики km из manifest.json), entries.tsv (роль<TAB>каталог на хосте<TAB>имя в архиве).
# Итог по шагам пишется в <каталог>/result.json. Повторный запуск безопасен: каждый шаг идемпотентен, выполнение идёт с шага 1.
set -uo pipefail

DIR=${1:?каталог восстановления}
ROOT=${ORBIT_RESTORE_ROOT:-/opt/orbit}
SHM=${ORBIT_RESTORE_SHM:-/dev/shm}
SRC=$DIR/backup
RESULT=$DIR/result.json
# shellcheck disable=SC1091
. "$DIR/restore.env"
: "${KM_IMAGE:?}" "${HAS_KEYS:?}"

umask 077
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
STEPS=""
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
clean() { printf %s "$1" | tr -d '"\\\000-\037' | cut -c1-300; }
# state: running | ok | failed; error: текст или пусто
write_result() {
  local err=null
  [ -z "${2:-}" ] || err="\"$(clean "$2")\""
  printf '{"state":"%s","started":"%s","updated":"%s","steps":[%s],"error":%s}\n' "$1" "$STARTED" "$(now)" "$STEPS" "$err" >"$RESULT.tmp"
  chmod 644 "$RESULT.tmp"
  mv -f "$RESULT.tmp" "$RESULT"
}
ok_step() { STEPS="${STEPS:+$STEPS,}{\"step\":\"$1\",\"ok\":true,\"at\":\"$(now)\"}"; write_result running; }
fail() { # fail шаг сообщение: итог failed, Orbit поднимается обратно, чтобы мастер показал сбой
  STEPS="${STEPS:+$STEPS,}{\"step\":\"$1\",\"ok\":false,\"at\":\"$(now)\",\"error\":\"$(clean "$2")\"}"
  docker compose -p orbit -f "$ROOT/orbit/compose.yaml" up -d orbit >/dev/null 2>&1 || true
  write_result failed "$1: $2"
  exit 1
}
own() { [ "$(id -u)" -ne 0 ] || chown -R 10001:10001 "$@"; }

KOMODO=$ROOT/komodo
dc() { docker compose -p komodo -f "$KOMODO/ferretdb.compose.yaml" --env-file "$KOMODO/compose.env" "$@"; }
oc() { docker compose -p orbit -f "$ROOT/orbit/compose.yaml" "$@"; }
# каталог стека из архива -> хост: пустой каталог, затем копия (права и время сохраняются)
replace_dir() { mkdir -p "$2" && find "$2" -mindepth 1 -delete && cp -a "$1/." "$2/"; }

write_result running

# 1. Тома БД установщика новые и пустые: убираем (ТЗ 14.2: восстановление только в пустую БД)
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

# 4. km database restore образом той же версии, что Core. Код выхода сбоя не отражает (стенд S3): разбираем вывод.
envf=$(mktemp -p "$SHM") || fail km "нет tmpfs для пароля БД"
trap 'rm -rf "$TMP"; rm -f "$envf"' EXIT
grep -E '^KOMODO_DATABASE_(USERNAME|PASSWORD)=' "$KOMODO/compose.env" >"$envf" || fail km "в compose.env нет данных БД"
log=$TMP/km-restore.log
docker run --rm --network komodo_default --env-file "$envf" -e KOMODO_DATABASE_ADDRESS=ferretdb:27017 \
  -v "$SRC/km:/backups:ro" "$KM_IMAGE" km database restore -y >"$log" 2>&1
rc=$?
rm -f "$envf"
esc=$(printf '\033')
sed "s/$esc\[[0-9;]*m//g" "$log" >"$log.plain"
[ "$rc" -eq 0 ] || fail km "km завершился с кодом $rc"
if grep -q 'ERROR' "$log.plain"; then fail km "km сообщил об ошибке: $(grep -m1 'ERROR' "$log.plain")"; fi
# счётчики: «Restored N items [Коллекция]» против «Backed up N items [Коллекция]» из manifest.json (Orbit кладёт их в km-expect.txt в том же виде «N хвост»)
if [ -s "$DIR/km-expect.txt" ]; then
  norm() { sed -n 's/.*\(Restored\|Backed up\) \([0-9][0-9]*\) items\{0,1\}\(.*\)$/\2 \3/p' | sed 's/[[:space:]][[:space:]]*/ /g; s/ $//' | sort; }
  norm <"$log.plain" >"$TMP/got"
  sort "$DIR/km-expect.txt" >"$TMP/want"
  cmp -s "$TMP/got" "$TMP/want" || fail km "счётчики km не сошлись с бэкапом: восстановлено $(wc -l <"$TMP/got") коллекций, в бэкапе $(wc -l <"$TMP/want")"
fi
ok_step km

# 5. Контейнеры Core и periphery создаются без запуска, ключи кладутся в общий том keys
dc create core periphery >/dev/null 2>&1 || fail keys "docker compose create не удался"
if [ "$HAS_KEYS" = 1 ]; then
  cid=$(dc ps -aq core | head -n1)
  [ -n "$cid" ] || fail keys "не найден контейнер core"
  docker cp "$SRC/volumes/komodo.keys/." "$cid:/config/keys" >/dev/null 2>&1 || fail keys "не удалось записать ключи в том keys"
fi
ok_step keys

# 6.
dc up -d core periphery >/dev/null 2>&1 || fail up "core и periphery не запустились"
ok_step up

# 7. Orbit: остановка, база и секреты из архива, запуск
oc stop orbit >/dev/null 2>&1 || fail orbit "не удалось остановить Orbit"
O=$ROOT/orbit
rm -f "$O/data/orbit.db" "$O/data/orbit.db-wal" "$O/data/orbit.db-shm"
install -m 600 "$SRC/files/orbit.data/orbit.db" "$O/data/orbit.db" || fail orbit "нет orbit.db в архиве"
mkdir -p "$O/secrets" && find "$O/secrets" -mindepth 1 -delete && cp -a "$SRC/files/orbit.secrets/." "$O/secrets/" || fail orbit "нет secrets Orbit в архиве"
chmod 700 "$O/secrets"
if [ -d "$SRC/files/orbit.ca" ]; then replace_dir "$SRC/files/orbit.ca" "$O/ca" || fail orbit "не удалось вернуть ca"; fi
own "$O/data/orbit.db" "$O/secrets" "$O/ca" 2>/dev/null
oc up -d orbit >/dev/null 2>&1 || fail orbit "Orbit не запустился"
ok_step orbit

# 8. ingress. Проект compose: orbit-<имя каталога> (orbit-ingress, orbit-ingress-caddy, orbit-gatus по манифестам модулей).
# Ingress установщика (nginx) снимается до запуска восстановленного: освобождаются порты 80/443.
if [ -d "$ROOT/ingress" ]; then (cd "$ROOT/ingress" && docker compose -p orbit-ingress down >/dev/null 2>&1) || fail ingress "не удалось остановить ingress установщика"; fi
restore_role() { # restore_role роль шаг
  local r path name
  while IFS=$'\t' read -r r path name; do
    [ "$r" = "$1" ] || continue
    replace_dir "$SRC/files/$name" "$path" || fail "$2" "не удалось вернуть $path"
    (cd "$path" && docker compose -p "orbit-$(basename "$path")" up -d >/dev/null 2>&1) || fail "$2" "не удалось запустить стек $path"
  done <"$DIR/entries.tsv"
}
restore_role ingress ingress
ok_step ingress

# 9. Gatus
restore_role monitoring gatus
ok_step gatus

write_result ok
