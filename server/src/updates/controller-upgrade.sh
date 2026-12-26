#!/usr/bin/env bash
# Обновление контроллера: Komodo Core и periphery контроллера, затем Orbit.
# Работает на хосте контроллера отдельным юнитом orbit-upgrade.service: юнит переживает перезапуск Core, periphery и Orbit, а после kill или
# перезагрузки systemd запускает скрипт снова, и он продолжает с места обрыва (метка <каталог>/started, снимки в upgrade-tmp). Запускает Orbit: server/src/updates/controller.ts кладёт скрипт и upgrade.env в <каталог>.
# Использование: controller-upgrade.sh <каталог>.
#
# upgrade.env это контракт между версиями: пишет работающий (старый) Orbit, а при обновлении Orbit читает скрипт из НОВОГО образа.
# Поэтому поля не переименовываются и не меняют смысл; новое поле необязательно и имеет значение по умолчанию.
#   DO_KOMODO, DO_ORBIT        1 или 0, обязательны
#   CORE_VERSION, FROM_VERSION, CORE_IMAGE, PERIPHERY_IMAGE, KM_IMAGE (cli версии FROM_VERSION): при DO_KOMODO=1
#   ORBIT_IMAGE (образ:тег или образ:тег@digest), ORBIT_IMAGE_ID (.Id на этом контроллере): при DO_ORBIT=1
#   ORBIT_COMPOSE_FILE         имя файла в <каталоге> с новым compose.yaml Orbit, отрендеренным новым образом;
#                              по умолчанию пусто: в прежнем compose меняются только строки образа (так делали версии до 1.0)
# Итог по шагам: <каталог>/result.json (тот же формат, что у controller-restore.sh). Шаги: dump, komodo, orbit.
# Сбой шага возвращает прежний compose ТОЛЬКО этого шага; прежние успешные шаги остаются. Повтор безопасен: уже обновлённый шаг только проверяется.
# Обновление Komodo = смена image в compose, pull и up -d. Возврат на прежнюю minor (2.4 -> 2.3) по заметкам к выпуску 2.4:
# дамп до обновления в пустую БД и прежние ключи Core и periphery.
set -uo pipefail

DIR=${1:?каталог обновления}
ROOT=${ORBIT_UPGRADE_ROOT:-/opt/orbit}
SHM=${ORBIT_UPGRADE_SHM:-/dev/shm}
PERIPHERY=${ORBIT_UPGRADE_PERIPHERY:-/etc/komodo} # PERIPHERY_ROOT_DIRECTORY
RESULT=$DIR/result.json
# shellcheck disable=SC1091
. "$DIR/upgrade.env"
: "${DO_KOMODO:?}" "${DO_ORBIT:?}"
WAIT=${WAIT_SECS:-180}
STABLE=${STABLE_SECS:-15}

umask 077
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
STEPS=""
# дамп БД Komodo (открытым текстом) и снимок базы Orbit удаляются вместе с записью итога (write_result), а при обрыве остаются:
# по ним продолжение делает откат. Снимки лежат вне каталога Orbit: он (uid 10001) не смог бы удалить каталог root
SNAP=$ROOT/upgrade-tmp
# метка keep: тома БД уже удалены, а откат не удался. Дамп и ключи остались единственной копией и переезжают в каталог из метки
drop_snap() { if [ -s "$SNAP/keep" ]; then mv "$SNAP" "$(cat "$SNAP/keep")"; else rm -rf "$SNAP"; fi; }
RESUME=0
if [ -e "$DIR/started" ]; then
  # итог уже записан: продолжать нечего
  if grep -qE '^\{"state":"(ok|failed)"' "$RESULT" 2>/dev/null; then drop_snap; exit 0; fi
  RESUME=1
  STEPS=$(sed -n 's/.*"steps":\[\(.*\)\],"error":.*/\1/p' "$RESULT" 2>/dev/null)
else
  drop_snap
fi
install -d -m 700 "$SNAP"
touch "$DIR/started"
# ненулевой код: иначе systemd счёл бы SIGTERM чистым завершением и не запустил скрипт снова
trap 'exit 143' TERM

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
clean() { printf %s "$1" | tr -d '"\\\000-\037' | cut -c1-900; }
write_result() { # write_result state [ошибка]
  local err=null
  [ -z "${2:-}" ] || err="\"$(clean "$2")\""
  # диск полон: прежний итог не затирается пустым; окончательный пишется ещё раз после удаления снимков
  if put_result "$1" "$err"; then [ "$1" = running ] || drop_snap; return; fi
  # единственная копия дампа места ради не удаляется: остаётся в $SNAP до продолжения или следующего обновления (drop_snap её сохранит)
  [ "$1" = running ] || [ -s "$SNAP/keep" ] || { rm -rf "$SNAP"; put_result "$1" "$err"; }
}
put_result() { # put_result state ошибка_json
  printf '{"state":"%s","started":"%s","updated":"%s","steps":[%s],"error":%s}\n' "$1" "$STARTED" "$(now)" "$STEPS" "$2" >"$RESULT.tmp" &&
    chmod 644 "$RESULT.tmp" && mv -f "$RESULT.tmp" "$RESULT" && return 0
  rm -f "$RESULT.tmp"; return 1
}
has_step() { case "$STEPS" in *"\"step\":\"$1\",\"ok\":true"*) return 0 ;; esac; return 1; }
ok_step() { has_step "$1" || STEPS="${STEPS:+$STEPS,}{\"step\":\"$1\",\"ok\":true,\"at\":\"$(now)\"${2:+,\"note\":\"$(clean "$2")\"}}"; write_result running; }
fail() { # fail шаг сообщение rolled_back(true|false)
  STEPS="${STEPS:+$STEPS,}{\"step\":\"$1\",\"ok\":false,\"at\":\"$(now)\",\"error\":\"$(clean "$2")\",\"rolled_back\":${3:-false}}"
  write_result failed "$1: $2"
  exit 1
}

KOMODO=$ROOT/komodo
KC=$KOMODO/ferretdb.compose.yaml
O=$ROOT/orbit
OC=$O/compose.yaml
dc() { docker compose -p komodo -f "$KC" --env-file "$KOMODO/compose.env" "$@"; }
oc() { docker compose -p orbit -f "$OC" "$@"; }
# образ сравнивается целиком: orbit:1.0.0 это подстрока orbit:1.0.0-rc1
has_image() { awk -v img="$1" '$1 == "image:" && $2 == img { f = 1 } END { exit !f }' "$2"; } # has_image образ файл

# Core: неавторизованный GET /version на 127.0.0.1:9120 (200, text/plain, тело ровно «2.4.0» без v) отдаёт версию,
# равную ожидаемой (без v), контейнеры core и periphery running, healthy (проверка есть в образах с 2.4: periphery здоров, только когда Core его принял)
# и не перезапускаются STABLE секунд. GetVersion проверяет Orbit после старта.
containers_state() { docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}} {{.RestartCount}}' "$@" 2>/dev/null; }
wait_komodo() { # wait_komodo ожидаемая_версия
  local i=0 code ids a b want=$1
  while [ "$i" -lt "$WAIT" ]; do
    code=$(curl -fsS -m 5 http://127.0.0.1:9120/version 2>/dev/null | tr -d '[:space:]' || true)
    if [ -n "$code" ] && [ "$code" = "$want" ]; then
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
    curl -fsS -o /dev/null http://127.0.0.1:8080/api/health 2>/dev/null && return 0
    sleep 2; i=$((i + 2))
  done
  return 1
}
# km с образом той же версии, что Core (код выхода сбоя не отражает, разбираем вывод)
km() { # km backup|restore
  local envf log rc
  envf=$(mktemp -p "$SHM") || return 1
  grep -E '^KOMODO_DATABASE_(USERNAME|PASSWORD)=' "$KOMODO/compose.env" >"$envf" || { rm -f "$envf"; return 1; }
  log=$SNAP/km-$1.log
  if [ "$1" = backup ]; then
    docker run --rm --network komodo_default --env-file "$envf" -e KOMODO_DATABASE_ADDRESS=ferretdb:27017 -v "$SNAP/km-dump:/backups" "$KM_IMAGE" km database backup -y >"$log" 2>&1
  else
    # restore берёт цель из KOMODO_CLI_DATABASE_TARGET_*, KOMODO_DATABASE_* не видит (как в controller-restore.sh)
    sed -i 's/^KOMODO_DATABASE_/KOMODO_CLI_DATABASE_TARGET_/' "$envf"
    docker run --rm --network komodo_default --env-file "$envf" -e KOMODO_CLI_DATABASE_TARGET_ADDRESS=ferretdb:27017 -e KOMODO_CLI_DATABASE_TARGET_DB_NAME=komodo -v "$SNAP/km-dump:/backups:ro" "$KM_IMAGE" km database restore -y >"$log" 2>&1
  fi
  rc=$?
  rm -f "$envf"
  # лог читается напрямую: в канале ранний выход grep убивал sed, и под pipefail ERROR в большом логе считался успехом
  [ "$rc" -eq 0 ] && ! grep -q 'ERROR' "$log" || return 1
  # restore возвращает rc 0 и при испорченной коллекции: успех только когда Restored N совпадает с Backed up N по каждой коллекции
  [ "$1" = backup ] || { local b; b=$(kmcounts "$SNAP/km-backup.log" 'Backed up'); [ -n "$b" ] && [ "$b" = "$(kmcounts "$log" Restored)" ]; }
}
# Счётчики km: «INFO [Коллекция]: Backed up N items» / «Restored N items» -> «Коллекция<TAB>N», только N > 0 (коллекции с 0 в выводе может не быть)
kmcounts() { # kmcounts файл "Backed up"|Restored
  sed 's/\x1b\[[0-9;]*m//g' "$1" 2>/dev/null | awk -v k="$2" '
    match($0, k "[ \t]+[0-9]+[ \t]+items?") {
      pre = substr($0, 1, RSTART - 1); tok = substr($0, RSTART, RLENGTH); match(tok, /[0-9]+/); n = substr(tok, RSTART, RLENGTH) + 0
      nm = ""; while (match(pre, /\[[^]]+\]/)) { nm = substr(pre, RSTART + 1, RLENGTH - 2); pre = substr(pre, RSTART + RLENGTH) }
      if (nm == "") nm = "?"
      if (n > 0) print nm "\t" n
    }' | sort
}
write_result running

# ---------------------------------------------------------------- Komodo Core и periphery
# Откат шага, всегда заканчивается fail. Метки в SNAP: после обрыва откат повторяется, а не принимает недовосстановленную БД за исправную
restore_keys() { # ключи кладутся в том через созданный, но не запущенный контейнер
  # отпечаток post-quantum ключа Core 2.4 агент хранит вне тома; Core с прежним ключом при новом обновлении создаст другой, и агент его отверг бы
  rm -f "$PERIPHERY/keys/core.pq"
  dc create core periphery >/dev/null 2>&1 && docker cp "$SNAP/km-keys/." "$(dc ps -aq core | head -n1):/config/keys" >/dev/null 2>&1
}
# новая minor меняет БД и ключи необратимо (2.4 шифрует секреты в БД): прежний Core на такой БД запустится, но секретов не прочтёт
same_minor() { [ "${CORE_VERSION%.*}" = "${FROM_VERSION%.*}" ]; }
rollback_komodo() {
  touch "$SNAP/komodo-rollback"
  [ ! -e "$KC.prev" ] || mv -f "$KC.prev" "$KC"
  # Если прежний Core здоров, БД не трогалась (или миграция обратима): тома не удаляются.
  if same_minor && [ ! -e "$SNAP/komodo-restore" ] && dc up -d core periphery >/dev/null 2>&1 && wait_komodo "$FROM_VERSION"; then fail komodo "новая версия не прошла проверку, возвращён прежний compose; БД Komodo не трогалась" true; fi
  # прежний Core нездоров (новый мог мигрировать БД): тома БД удаляются только при наличии дампа с прочитанными счётчиками Backed up
  if [ -z "$(kmcounts "$SNAP/km-backup.log" 'Backed up')" ] || [ -z "$(ls -A "$SNAP/km-dump" 2>/dev/null)" ] || [ ! -s "$SNAP/km-keys/core.key" ]; then
    fail komodo "нужно ручное восстановление: прежний Core не поднялся или его БД уже изменена, а дампа БД со счётчиками или ключей нет; ничего не удалялось, восстановите контроллер из копии pre_update" false
  fi
  [ -s "$SNAP/keep" ] || mv "$SNAP/kept" "$SNAP/keep" 2>/dev/null ||
    fail komodo "новая версия не прошла проверку, а сохранить дамп на случай сбоя не удалось: БД не тронута, восстановите контроллер из копии pre_update" false
  kept=$(cat "$SNAP/keep")
  touch "$SNAP/komodo-restore"; sync
  dc down >/dev/null 2>&1
  # km пишет поверх: в непустой БД остались бы записи новой версии, а счётчики сошлись бы
  docker volume rm -f komodo_postgres-data komodo_ferretdb-state >/dev/null 2>&1 ||
    fail komodo "новая версия не прошла проверку, откат не удался: тома БД не удаляются. Дамп БД и прежние ключи (открытым текстом) сохранены в $kept, порядок ручного отката в installer/README.md" false
  if dc up -d --wait postgres ferretdb >/dev/null 2>&1 && km restore && restore_keys && dc up -d core periphery >/dev/null 2>&1 && wait_komodo "$FROM_VERSION"; then
    rm -f "$SNAP/keep"
    fail komodo "новая версия не прошла проверку; прежний compose возвращён, БД Komodo восстановлена из дампа (счётчики сошлись), ключи прежние" true
  fi
  fail komodo "новая версия не прошла проверку, откат не удался (дамп не прошёл сверку счётчиков, ключи не записаны или Core не поднялся). Дамп БД и прежние ключи (открытым текстом) сохранены в $kept, порядок ручного отката в installer/README.md" false
}
komodo_done=0
# при продолжении завершённый шаг не повторяется: его сбой оставил бы остановленным Orbit
if [ "$DO_KOMODO" = 1 ] && ! has_step komodo; then
  : "${CORE_IMAGE:?}" "${PERIPHERY_IMAGE:?}" "${KM_IMAGE:?}" "${CORE_VERSION:?}" "${FROM_VERSION:?}"
  [ ! -e "$SNAP/komodo-rollback" ] || rollback_komodo
  grep -qF "image: $CORE_IMAGE" "$KC" && grep -qF "image: $PERIPHERY_IMAGE" "$KC" && komodo_done=1
  if [ "$komodo_done" = 0 ]; then
    # 1. Дамп БД и ключи Komodo для отката при миграции (открытым текстом, каталог 700, удаляются после шага)
    rm -rf "$SNAP/km-dump"; install -d -m 700 "$SNAP/km-dump"
    km backup && [ -n "$(ls -A "$SNAP/km-dump")" ] || fail dump "km database backup не удался: обновление не начиналось"
    same_minor || [ -n "$(kmcounts "$SNAP/km-backup.log" 'Backed up')" ] || fail dump "в выводе km нет счётчиков, откат был бы невозможен: обновление не начиналось"
    rm -rf "$SNAP/km-keys"; install -d -m 700 "$SNAP/km-keys"
    docker cp "$(dc ps -q core | head -n1):/config/keys/." "$SNAP/km-keys" >/dev/null 2>&1 && [ -s "$SNAP/km-keys/core.key" ] || fail dump "ключи Komodo не скопированы: обновление не начиналось"
    # каталог на случай неудачного отката записывается заранее: потом место на диске может кончиться
    { echo "$ROOT/komodo-dump-$(date -u +%Y%m%dT%H%M%SZ)" >"$SNAP/kept"; } 2>/dev/null && [ -s "$SNAP/kept" ] || fail dump "нет места на диске: обновление не начиналось"
    ok_step dump
    # 2. Новый compose; прежний лежит рядом как .prev
    cp -p "$KC" "$KC.prev"
    sed "s|^\( *image: \)ghcr.io/moghtech/komodo-core:.*|\1$CORE_IMAGE|; s|^\( *image: \)ghcr.io/moghtech/komodo-periphery:.*|\1$PERIPHERY_IMAGE|" "$KC.prev" >"$KC.next" || fail komodo "не удалось подготовить compose"
    grep -qF "image: $CORE_IMAGE" "$KC.next" && grep -qF "image: $PERIPHERY_IMAGE" "$KC.next" || { rm -f "$KC.next"; fail komodo "в compose нет строк image Core и periphery"; }
    # pull до замены compose: сбой скачивания или обрыв посреди него ничего не меняет
    docker compose -p komodo -f "$KC.next" --env-file "$KOMODO/compose.env" pull core periphery >/dev/null 2>&1 || { rm -f "$KC.next"; fail komodo "docker compose pull не удался, прежний compose на месте" true; }
    sync # дамп на диске до замены compose: по нему откатывает продолжение
    mv -f "$KC.next" "$KC"
    { dc up -d core periphery >/dev/null 2>&1 && wait_komodo "$CORE_VERSION"; } || rollback_komodo
  fi
  if [ "$komodo_done" = 1 ]; then
    # compose уже новый (повтор или обрыв после замены compose): up идемпотентен, затем проверка; откат только при дампе прерванного запуска
    dc up -d core periphery >/dev/null 2>&1
    wait_komodo "$CORE_VERSION" || { [ ! -s "$SNAP/km-backup.log" ] || rollback_komodo; false; } || fail komodo "compose уже содержит новые образы, но Core не прошёл проверку: откат не выполнялся" false
  fi
  ok_step komodo "$([ "$komodo_done" = 1 ] && echo 'уже обновлено')"
  rm -rf "$SNAP/km-dump" "$SNAP/km-keys" "$SNAP/kept"
fi

# ---------------------------------------------------------------- Orbit
rollback_orbit() { # всегда заканчивается fail; метка: после обрыва недокопированная база не запускается, откат повторяется
  touch "$SNAP/orbit-rollback"; sync
  oc stop orbit >/dev/null 2>&1
  [ ! -e "$OC.prev" ] || mv -f "$OC.prev" "$OC"
  # живая база удаляется, только когда снимок целиком скопирован рядом (на полном диске копия не удалась бы уже после удаления)
  db_back=0; back=$O/data/orbit-db-back
  rm -rf "$back"
  if [ -s "$SNAP/orbit-db-pre/orbit.db" ] && mkdir "$back" && cp -a "$SNAP"/orbit-db-pre/orbit.db* "$back/" 2>/dev/null; then
    rm -f "$O"/data/orbit.db "$O"/data/orbit.db-wal "$O"/data/orbit.db-shm
    mv -f "$back"/orbit.db* "$O/data/" && db_back=1
  fi
  rm -rf "$back"
  # тег прежнего образа (без digest) мог быть перевешен: возвращается на ID, с которым Orbit работал до обновления
  old=$(cat "$SNAP/orbit-old-id" 2>/dev/null)
  prev_ref=$(awk '$1 == "image:" { print $2; exit }' "$OC")
  case "$old:$prev_ref" in
    *@sha256:*) ;;
    sha256:*) [ "$(docker image inspect -f '{{.Id}}' "$prev_ref" 2>/dev/null)" = "$old" ] || docker tag "$old" "$prev_ref" >/dev/null 2>&1 ||
      fail orbit "новый Orbit не прошёл проверку, а вернуть тег $prev_ref прежнему образу не удалось: Orbit не запущен, чтобы не запустить другой образ. Восстановите контроллер из копии pre_update" false ;;
  esac
  if [ "$db_back" = 1 ] && oc up -d orbit >/dev/null 2>&1 && wait_orbit; then fail orbit "новый Orbit не прошёл проверку, возвращены прежний compose и база" true; fi
  fail orbit "новый Orbit не прошёл проверку, откат не удался (снимок базы $([ "$db_back" = 1 ] && echo 'возвращён' || echo 'не возвращён, живая база не тронута') или прежний Orbit не запустился): восстановите контроллер из копии pre_update" false
}
start_orbit() {
  { oc up -d orbit >/dev/null 2>&1 && wait_orbit; } || rollback_orbit
  ok_step orbit
  rm -rf "$SNAP/orbit-db-pre"
}
# тег мог перевесить другой docker load: запускается только образ с ID из плана
same_image() { [ "$(docker image inspect -f '{{.Id}}' "$ORBIT_IMAGE" 2>/dev/null)" = "$ORBIT_IMAGE_ID" ]; }
if [ "$DO_ORBIT" = 1 ]; then
  : "${ORBIT_IMAGE:?}" "${ORBIT_IMAGE_ID:?}"
  # старая установка без ORBIT_IMAGE в compose: тег работающего контейнера Orbit берётся из compose (docker inspect) при загрузке образа (controller.ts)
  [ ! -e "$SNAP/orbit-rollback" ] || rollback_orbit
  if has_image "$ORBIT_IMAGE" "$OC" && [ -s "$SNAP/orbit-db-pre/orbit.db" ]; then
    same_image || rollback_orbit
    start_orbit # обрыв после замены compose: снимок базы полный, новый он не снимается (база уже могла мигрировать)
  elif has_image "$ORBIT_IMAGE" "$OC" && same_image && wait_orbit; then
    ok_step orbit "уже обновлено"
  else
    # прерванный запуск мог остановить Orbit: отказ ниже не должен оставить его выключенным
    [ "$RESUME" = 0 ] || { has_image "$ORBIT_IMAGE" "$OC" && ! same_image; } || oc up -d orbit >/dev/null 2>&1
    same_image || fail orbit "образа $ORBIT_IMAGE с ожидаемым ID нет на хосте: ничего не менялось"
    has_image "$ORBIT_IMAGE" "$OC" || cp -p "$OC" "$OC.prev"
    base=$OC.prev; [ -e "$base" ] || base=$OC
    if [ -n "${ORBIT_COMPOSE_FILE:-}" ]; then
      cp "$DIR/$ORBIT_COMPOSE_FILE" "$OC.next" || fail orbit "не удалось подготовить compose"
    else
      sed "s|^\( *image: \).*|\1$ORBIT_IMAGE|" "$base" >"$OC.next" || fail orbit "не удалось подготовить compose"
    fi
    has_image "$ORBIT_IMAGE" "$OC.next" || { rm -f "$OC.next"; fail orbit "в compose нет строки image"; }
    # переменная ORBIT_IMAGE в окружении Orbit (образ знает сам Orbit); в compose старой установки её нет: добавляется
    if grep -q '^ *ORBIT_IMAGE:' "$OC.next"; then sed -i "s|^\( *ORBIT_IMAGE:\).*|\1 $ORBIT_IMAGE|" "$OC.next"
    else sed -i "/^ *environment:/a\\      ORBIT_IMAGE: $ORBIT_IMAGE" "$OC.next"; fi
    docker inspect -f '{{.Image}}' "$(oc ps -q orbit 2>/dev/null | head -n1)" >"$SNAP/orbit-old-id" 2>/dev/null
    # остановка до снимка: SQLite копируется без записи; новая версия может мигрировать схему
    oc stop orbit >/dev/null 2>&1 || fail orbit "не удалось остановить Orbit"
    rm -rf "$SNAP/orbit-db-pre"; install -d -m 700 "$SNAP/orbit-db-pre"
    # без снимка базы образ не меняется: после смены новая версия может мигрировать схему, а вернуть было бы нечего
    if ! { cp -a "$O"/data/orbit.db* "$SNAP/orbit-db-pre/" 2>/dev/null && [ -s "$SNAP/orbit-db-pre/orbit.db" ]; }; then
      rm -f "$OC.next" "$OC.prev"
      if oc up -d orbit >/dev/null 2>&1 && wait_orbit; then fail orbit "не удалось снять снимок базы Orbit: образ не менялся, прежний Orbit запущен" true; fi
      fail orbit "не удалось снять снимок базы Orbit, образ не менялся, но прежний Orbit не запустился: проверьте контейнер orbit" false
    fi
    sync # снимок на диске до замены compose: по нему откатывает продолжение
    mv -f "$OC.next" "$OC"
    start_orbit
  fi
fi

write_result ok
