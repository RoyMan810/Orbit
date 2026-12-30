#!/bin/sh
# Обёртка бэкапа Orbit: orbit-backup <run|verify|restore|put|get> <задание base64 JSON>.
# Контракт задания и итога: job.schema.json. Последняя непустая строка stdout: JSON итога (выше бывают пустые строки, см. heartbeat). Код выхода 0, если ok.
# Приватный ключ age (verify, restore) забирается curl по одноразовой ссылке key_url сразу в /dev/shm: терминал Komodo это TTY, ключ в stdin и в команду не кладётся.
set -u
umask 077

mode=${1:-}
job=$(printf %s "${2:-}" | base64 -d 2>/dev/null) || job=
[ -n "$job" ] && printf %s "$job" | jq -e . >/dev/null 2>&1 || { printf '{"ok":false,"mode":"%s","error":"задание не разобрано"}\n' "$mode"; exit 1; }

jget() { printf %s "$job" | jq -r "$1"; }
# каталоги переопределяются только в тестах
ARCHIVE=${ORBIT_ARCHIVE_DIR:-/archive}
BDIR=${ORBIT_BACKUP_DIR:-/backup}
start=$(date +%s)
tmp=$(mktemp -d)
verify_ct=
stopped=
key_dir=$tmp
partial= # недописанная копия

cleaned=
# пустая строка раз в минуту: fetch Orbit (undici) рвёт ответ терминала после 300 с без данных (bodyTimeout), а отправка в Telegram и pg_restore молчат дольше
# command -p: системный sleep, а не заглушка тестов; его вывод отвязан, чтобы после kill он не держал stdout открытым
( while command -p sleep 60 </dev/null >/dev/null 2>&1; do echo; done ) &
heartbeat=$!
# restore: снова запускает остановленные контейнеры приложения; verify: удаляет временный postgres; ключ и tmp удаляются всегда
cleanup() {
  [ -n "$cleaned" ] && return
  cleaned=1
  kill "$heartbeat" 2>/dev/null
  [ -n "$verify_ct" ] && docker rm -fv "$verify_ct" >/dev/null 2>&1
  for c in $stopped; do docker start "$c" >/dev/null 2>&1; done
  rm -rf "$tmp" "$key_dir"
  [ -n "$partial" ] && rm -f "$partial"
}
# в ash обработчик EXIT при сигналах не срабатывает: сигналы ловятся отдельно и завершают скрипт
trap cleanup EXIT
trap 'cleanup; exit 1' HUP INT TERM

# итог: $1 ok, $2 JSON-объект с остальными полями; к ним добавляются ok, mode, seconds
emit() { # $1 ok(true|false) $2 JSON-объект с остальными полями
  kill "$heartbeat" 2>/dev/null # пустая строка не должна попасть внутрь итога, если jq пишет его в несколько приёмов
  printf %s "$2" | jq -c --argjson ok "$1" --arg mode "$mode" --argjson s "$(( $(date +%s) - start ))" '{ok:$ok,mode:$mode,seconds:$s} + .'
  [ "$1" = true ]
}
die() { emit false "$(jq -nc --arg e "$1" '{error:$e}')"; exit 1; }

# Ключ age по одноразовой ссылке контроллера (key_url) во временный файл (600) только в tmpfs: на диск сервера ключ не пишется; удаляется в trap.
# Ссылку и ключ в сообщения не выводим: stderr curl отброшен.
read_key() {
  url=$(jget '.key_url // empty')
  [ -n "$url" ] || die "не задан key_url"
  key_dir=$(mktemp -d -p /dev/shm 2>/dev/null) || { key_dir=; die "нет tmpfs /dev/shm: ключ не пишется на диск"; }
  key=$key_dir/key.txt
  curl -fsS -m 30 -o "$key" "$url" 2>/dev/null || die "не удалось получить ключ у контроллера (ссылка просрочена, использована или контроллер недоступен)"
  grep -q '^AGE-SECRET-KEY-1' "$key" 2>/dev/null || die "контроллер вернул не приватный ключ age"
}

# Расшифровать и распаковать копию в $tmp/x; $root = каталог с manifest.json
unpack() {
  file=$(jget '.file // empty')
  [ -n "$file" ] && [ -f "$ARCHIVE/$file" ] || die "копия не найдена в /archive"
  mkdir -p "$tmp/x"
  age -d -i "$key" "$ARCHIVE/$file" 2>/dev/null | tar -xz -C "$tmp/x" 2>/dev/null || die "не удалось расшифровать или распаковать копию"
  # offen кладёт содержимое /backup в каталог backup/ архива: путь фиксированный
  root=$tmp/x/backup
  [ -f "$root/manifest.json" ] || die "в копии нет backup/manifest.json"
}

# --- Telegram ---------------------------------------------------------------
# Общий бюджет отправки (секунды) заметно меньше таймаута терминала Orbit (30 мин): по исчерпании telegram=failed, копия остаётся
TG_BUDGET=${ORBIT_TG_BUDGET:-1200}
left() { echo $((tg_deadline - $(date +%s))); }
# sendDocument одной части; токен только через конфиг curl со stdin (не в argv и не в сообщениях об ошибках)
tg_part() { # $1 файл части $2 подпись (HTML); возврат 0 ok, 1 сбой (текст в tg_err)
  attempts=$(jget '.telegram.attempts // 5'); chat=$(jget '.telegram.chat_id // empty')
  k=0; code=000
  while [ "$k" -lt "$attempts" ]; do
    rem=$(left)
    [ "$rem" -gt 0 ] || { tg_err="бюджет времени отправки исчерпан (чат $chat)"; return 1; }
    [ "$rem" -lt 600 ] && mt=$rem || mt=600
    code=$(printf 'url = "https://api.telegram.org/bot%s/sendDocument"\n' "$TELEGRAM_BOT_TOKEN" |
      curl -sS -m "$mt" -K - -o "$tmp/tg.json" -w '%{http_code}' --form-string "chat_id=$chat" --form-string parse_mode=HTML --form-string "caption=$2" \
        ${tg_thread:+--form-string "message_thread_id=$tg_thread"} -F "document=@$1" 2>/dev/null) || code=000
    # тема удалена или закрыта: эта и следующие части идут в чат без темы (тексты ошибок: server/src/notifier/topics.ts)
    if [ -n "$tg_thread" ] && [ "$code" != 200 ] && jq -e '.description // "" | test("message thread not found|TOPIC_(CLOSED|DELETED)"; "i")' "$tmp/tg.json" >/dev/null 2>&1; then
      tg_thread=; tg_topic_failed=true
      continue
    fi
    k=$((k + 1))
    case $code in
      200) return 0 ;;
      4??) [ "$code" = 429 ] || { tg_err="HTTP $code (чат $chat)"; return 1; } ;;
      5??|000) ;;
      *) tg_err="HTTP $code (чат $chat)"; return 1 ;;
    esac
    # после последней попытки паузы нет; пауза не длиннее остатка бюджета
    [ "$k" -lt "$attempts" ] || break
    if [ "$code" = 429 ]; then pause=$(jq -r '.parameters.retry_after // 5' "$tmp/tg.json" 2>/dev/null || echo 5); else pause=$((5 * (1 << (k - 1)))); fi
    [ "$pause" -lt "$(left)" ] || { tg_err="бюджет времени отправки исчерпан (чат $chat)"; return 1; }
    sleep "$pause"
  done
  tg_err="HTTP ${code} после $attempts попыток (чат $chat)"; return 1
}

tg_send() { # $1 файл копии; печатает JSON telegram
  if [ "$(jget '.telegram.enabled // false')" != true ]; then echo '{"status":"disabled"}'; return; fi
  [ -n "${TELEGRAM_BOT_TOKEN:-}" ] || { echo '{"status":"failed","error":"токен бота не задан"}'; return; }
  mib=$(jget '.telegram.part_mib // 45'); base=$(basename "$1")
  tg_deadline=$((start + TG_BUDGET)) # от старта скрипта: весь запуск укладывается в таймаут терминала Orbit (30 мин)
  mkdir -p "$tmp/parts"
  split -b "${mib}M" -d -a 3 "$1" "$tmp/parts/$base.part." 2>/dev/null || { echo '{"status":"failed","error":"не удалось разрезать копию на части (возможно, кончилось место в /tmp)"}'; return; }
  n=$(ls "$tmp/parts" | wc -l); i=0; tg_err=; tg_thread=$(jget '.telegram.thread_id // empty'); tg_topic_failed=false
  whole=$(sha256sum "$1" | cut -d' ' -f1) # весь архив целиком: сверка после ручной сборки частей
  case $level in
    daily) type=ежедневный ;; weekly) type=еженедельный ;; monthly) type=ежемесячный ;; manual) type=ручной ;;
    pre_update) type="перед обновлением" ;; pre_restore) type="перед восстановлением" ;; *) type=$level ;;
  esac
  [ "$scope" = ctl ] && what=контроллер || what=сервисы
  for p in "$tmp/parts"/*; do
    i=$((i + 1))
    sum=$(sha256sum "$p" | cut -c1-16)
    # server, level и scope проверены схемой задания (латиница, цифры, дефис): экранировать нечего
    # вид как у сообщений Orbit (server/src/notifier/texts.ts); подписи выровнены пробелами вручную: printf считает байты, а не буквы
    cap="<b>[КОПИЯ] 📦 Бэкап сервера $server</b>

<code>Сервер:</code> <b>$server</b>
<code>Данные:</code> $what
<code>Тип:   </code> $type
<code>Часть: </code> $i из $n

<b>Контрольные суммы SHA-256</b>
<blockquote expandable>часть: <code>$sum</code>
архив: <code>$whole</code></blockquote>
#бэкап #$(printf %s "$server" | tr -c 'A-Za-z0-9' _)"
    tg_part "$p" "$cap" || { jq -nc --arg e "$tg_err" --argjson n "$n" --argjson t "$tg_topic_failed" '{status:"failed",parts:$n,error:$e} + (if $t then {topic_failed:true} else {} end)'; return; }
  done
  jq -nc --argjson n "$n" --argjson t "$tg_topic_failed" '{status:"sent",parts:$n} + (if $t then {topic_failed:true} else {} end)'
}

# Маскировка значений в тексте лога (хвост pre.log попадает в итог): ключи password/pass/pwd/token/secret/key в любом регистре
# (KEY=v, "key": "v", key = v), userinfo в URL (scheme://user:pw@host), Authorization и Bearer. Классы вместо флага I: sed образа busybox.
mask_secrets() {
  sed -E \
    -e 's#(://[^/@ :"'"'"']*):[^@/ "'"'"']*@#\1:***@#g' \
    -e 's/([Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]["'"'"']?[=:] *)[^"'"'"',]+/\1***/g' \
    -e 's/([Bb][Ee][Aa][Rr][Ee][Rr]) +[^ "'"'"',]+/\1 ***/g' \
    -e 's/(([Pp][Aa][Ss][Ss]|[Pp][Ww][Dd]|[Tt][Oo][Kk][Ee][Nn]|[Ss][Ee][Cc][Rr][Ee][Tt]|[Kk][Ee][Yy])[A-Za-z0-9_.-]*["'"'"']? *[=:] *["'"'"']?)[^ "'"'"',&;}]+/\1***/g'
}

# --- run ----------------------------------------------------------------------
do_run() {
  server=$(jget .server); level=$(jget .level); scope=$(jget '.scope // "svc"'); keep=$(jget '.keep // 7')
  # каждый ключ проверяется до склейки: запятая внутри значения добавила бы чужого получателя
  nkeys=2; [ "$scope" = ctl ] && nkeys=1 # копия контроллера только под главный ключ
  printf %s "$job" | jq -e --argjson n "$nkeys" '.age_recipients | type == "array" and length == $n and all(.[]; type == "string" and test("^age1[0-9a-z]{58}$"))' >/dev/null 2>&1 || die "не заданы или неверны age_recipients"
  rcp=$(jget '.age_recipients | join(",")')
  rm -rf $BDIR/dumps $BDIR/km $BDIR/pre.log $BDIR/manifest.json; mkdir -p $BDIR/dumps
  : >$BDIR/pre.log
  # команда pre многострочная: каждая целиком в одном sh -c (построчный read разрывал её)
  npre=$(jget '.pre // [] | length'); i=0
  while [ "$i" -lt "$npre" ]; do
    sh -c "$(printf %s "$job" | jq -r ".pre[$i]")" >>$BDIR/pre.log 2>&1 </dev/null || {
      # хвост лога без значений вида password=…, token: … (в логе km и docker бывают секреты)
      tailtxt=$(tail -n 3 $BDIR/pre.log | mask_secrets | tr '\n' ' ' | cut -c1-300)
      die "команда pre завершилась с ошибкой${tailtxt:+: $tailtxt}"
    }
    i=$((i + 1))
  done
  printf %s "$job" | jq -r '.postgres[] | [.name,.container,.user,.database] | @tsv' | {
    while IFS="$(printf '\t')" read -r name ct user db; do
      docker exec "$ct" pg_dump -U "$user" -d "$db" -Fc >"$BDIR/dumps/$name.dump" || exit 1
    done
  } || die "pg_dump завершился с ошибкой"
  # число строк проверяемых таблиц на момент копии: пустая тогда таблица не считается сбоем проверки
  rowsat='{}'
  printf %s "$job" | jq -c '.postgres[] | select((.verify_tables // []) | length > 0)' >"$tmp/vt.list"
  while IFS= read -r pg; do
    ct=$(printf %s "$pg" | jq -r .container); user=$(printf %s "$pg" | jq -r .user); db=$(printf %s "$pg" | jq -r .database); name=$(printf %s "$pg" | jq -r .name)
    for t in $(printf %s "$pg" | jq -r '.verify_tables[]'); do
      ex=$(docker exec "$ct" psql -U "$user" -d "$db" -Atc "select to_regclass('$t') is not null" </dev/null 2>/dev/null) || die "не удалось проверить наличие таблицы $name.$t"
      case $ex in
        t)
          c=$(docker exec "$ct" psql -U "$user" -d "$db" -Atc "select count(*) from $t" </dev/null 2>/dev/null) || die "не удалось посчитать строки $name.$t"
          case $c in ''|*[!0-9]*) die "счётчик строк $name.$t не число" ;; esac ;;
        f) c=null ;; # таблицы нет (например, бот ещё не мигрировал): копия делается, verify сообщит «таблицы нет»
        *) die "psql ответил на наличие таблицы $name.$t не t и не f (пусто или ошибка)" ;;
      esac
      rowsat=$(printf %s "$rowsat" | jq -c --arg n "$name" --arg t "$t" --argjson c "$c" '.[$n][$t] = $c') || die "не удалось записать число строк $name.$t"
    done
  done <"$tmp/vt.list"
  # счётчики km («Backed up N items» по коллекциям): km restore возвращает 0 и при испорченной коллекции, сверка по ним (T8)
  esc=$(printf '\033')
  counts=$(sed "s/$esc\[[0-9;]*m//g" $BDIR/pre.log | jq -Rn '[inputs | select(test("Backed up [0-9]+"))]') || die "не разобран лог pre"
  printf %s "$job" | jq --argjson c "${counts:-[]}" --argjson r "$rowsat" 'del(.pre, .telegram) + {pg_rows: $r} + (if ($c | length) > 0 then {km_backed_up: $c} else {} end)' >$BDIR/manifest.json || die "не записан manifest.json"
  fn="$server-$scope-$level-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  # имя с .part не подпадает под шаблон копий: обрывок (кончилось место, SIGKILL) ротация и сверка за копию не примут
  rm -f "$ARCHIVE/$server-$scope-"*.tar.gz.part.age
  partial=$ARCHIVE/$fn.part.age
  BACKUP_FILENAME=$fn.part AGE_PUBLIC_KEYS=$rcp BACKUP_RETENTION_DAYS=-1 backup >"$tmp/offen.log" 2>&1 || { tail -n 5 "$tmp/offen.log" >&2; die "backup (offen) завершился с ошибкой"; }
  out=$ARCHIVE/$fn.age
  [ -s "$partial" ] || die "файл копии не появился в /archive"
  chmod 600 "$partial"
  mv "$partial" "$out" || die "копия не переименована в /archive"
  partial=
  bytes=$(wc -c <"$out" | tr -d ' '); sum=$(sha256sum "$out" | cut -d' ' -f1)
  # ротация по числу копий уровня в своём scope (svc/ctl не мешают друг другу); только что созданная не удаляется
  # file (перед восстановлением): копия, из которой сейчас восстановят; ротация её не считает и не удаляет
  protect=$(jget '.file // empty')
  pruned='[]'; n=0
  for f in $(ls -1 "$ARCHIVE" | grep -F "$server-$scope-$level-" | grep -E "^$server-$scope-$level-[0-9]{8}T[0-9]{6}Z\.tar\.gz\.age$" | sort -r); do
    [ "$f" = "$protect" ] && continue
    n=$((n + 1))
    [ "$n" -gt "$keep" ] && [ "$f" != "$fn.age" ] && rm -f "$ARCHIVE/$f" && pruned=$(printf %s "$pruned" | jq -c --arg f "$f" '. + [$f]')
  done
  tg=$(tg_send "$out")
  emit true "$(jq -nc --arg f "$fn.age" --argjson b "$bytes" --arg s "$sum" --argjson p "$pruned" --argjson t "$tg" '{file:$f,bytes:$b,sha256:$s,pruned:$p,telegram:$t}')"
}

# --- verify ---------------------------------------------------------------------
pg_query() { docker exec "$verify_ct" psql -U postgres -d postgres -Atc "$1"; }

verify_one() { # $1 JSON одного postgres; печатает JSON проверки
  name=$(printf %s "$1" | jq -r .name); img=$(printf %s "$1" | jq -r '.verify_image // empty')
  verify_ct=orbit-verify-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')
  pw=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
  err=
  docker run -d --rm --network none --name "$verify_ct" -e "POSTGRES_PASSWORD=$pw" "$img" >/dev/null 2>&1 || err="не удалось запустить временный postgres"
  if [ -z "$err" ]; then
    i=0; until docker exec "$verify_ct" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; do # TCP: сокет отвечает уже у временного сервера инициализации
      i=$((i + 1)); [ "$i" -gt 60 ] && { err="postgres не запустился"; break; }; sleep 2
    done
  fi
  [ -z "$err" ] && { docker cp "$root/dumps/$name.dump" "$verify_ct:/tmp/d.dump" >/dev/null 2>&1 &&
    docker exec "$verify_ct" pg_restore -U postgres -d postgres --no-owner --no-acl /tmp/d.dump >/dev/null 2>&1 || err="pg_restore завершился с ошибкой"; }
  rows='{}'; mig=; miss='[]'
  if [ -z "$err" ]; then
    for t in $(printf %s "$1" | jq -r '.verify_tables[]?'); do
      ex=$(pg_query "select to_regclass('$t') is not null" 2>/dev/null) || { err=${err:-"не удалось проверить таблицу $t"}; continue; }
      # "" = в manifest нет записи (старая копия), none = таблицы не было на момент копии, иначе число строк
      want=$(jq -r --arg n "$name" --arg t "$t" '(.pg_rows[$n] // {}) as $p | if $p | has($t) then ($p[$t] // "none" | tostring) else "" end' "$root/manifest.json" 2>/dev/null) || want=
      if [ "$ex" != t ]; then
        if [ "$want" = none ]; then miss=$(printf %s "$miss" | jq -c --arg t "$t" '. + [$t]'); else err=${err:-"таблицы $t нет"}; fi
        continue
      fi
      c=$(pg_query "select count(*) from $t" 2>/dev/null) || c=
      case $c in ''|*[!0-9]*) err=${err:-"не удалось посчитать строки $t"}; continue ;; esac
      rows=$(printf %s "$rows" | jq -c --arg t "$t" --argjson c "$c" '. + {($t):$c}')
      # пустая на момент копии таблица допустима; равенство не требуется: строки меняются между pg_dump и подсчётом
      [ "$c" -gt 0 ] || [ "$want" = 0 ] || err=${err:-"таблица $t пуста"}
    done
    mt=$(printf %s "$1" | jq -r '.migrations_table // empty')
    case $mt in
      '') ;;
      alembic_version) mig=$(pg_query "select version_num from alembic_version" 2>/dev/null | head -n 1) ;;
      *) mig=$(pg_query "select max(migration_name) from $mt" 2>/dev/null) ;;
    esac
    [ -z "$mt" ] || [ -n "$mig" ] || err=${err:-"таблица миграций пуста"}
  fi
  docker rm -fv "$verify_ct" >/dev/null 2>&1; verify_ct= # -v: иначе на диске остаётся том с расшифрованной базой
  jq -nc --arg n "$name" --arg e "$err" --argjson r "$rows" --arg m "$mig" --argjson ms "$miss" \
    '{name:$n,ok:($e==""),rows:$r} + (if ($ms | length) > 0 then {missing_tables:$ms} else {} end) + (if $m!="" then {migration:$m} else {} end) + (if $e!="" then {error:$e} else {} end)'
}

do_verify() {
  read_key; unpack
  checks='[]'
  printf %s "$job" | jq -c '.postgres[] | select(.verify_image)' >"$tmp/pg.list"
  while IFS= read -r pg; do
    verify_one "$pg" >"$tmp/c.json"; c=$(cat "$tmp/c.json")
    checks=$(printf %s "$checks" | jq -c --argjson c "$c" '. + [$c]')
  done <"$tmp/pg.list"
  # без проверок (нет postgres с verify_image) успеха нет: нечего проверять
  ok=$(printf %s "$checks" | jq 'length > 0 and all(.[]; .ok)')
  emit "$ok" "$(jq -nc --argjson c "$checks" '{checks:$c} + (if ($c | length) == 0 then {error:"нечего проверять"} else {} end)')"
}

# --- restore --------------------------------------------------------------------
# каталог заменяется целиком (содержимое приёмника удаляется, копируется с правами и владельцами), файл копируется поверх
restore_dir() { # $1 источник (каталог или файл в копии) $2 приёмник (смонтированный каталог или файл)
  if [ -d "$1" ]; then
    find "$2" -mindepth 1 -maxdepth 1 -exec rm -rf {} + && cp -a "$1/." "$2/"
  else
    cp -p "$1" "$2"
  fi
}

# До остановки контейнеров: всё, что задание восстанавливает, есть в архиве, а у ролей задания в архиве нет данных сверх задания
# (роли берутся из manifest.json архива, а не из текущей цели). Неполная копия = отказ до каких-либо изменений.
names='[(.postgres[]?.name), (.volumes[]?), (.files[]?), (.compare_files[]?)] | .[]'
check_archive() {
  for n in $(printf %s "$job" | jq -r '.postgres[]?.name'); do [ -s "$root/dumps/$n.dump" ] || die "в копии нет дампа $n: восстановление не начато"; done
  for n in $(jget '.volumes[]?'); do [ -e "$root/volumes/$n" ] || die "в копии нет тома $n: восстановление не начато"; done
  for n in $(jget '.files[]?'); do [ -e "$root/files/$n" ] || die "в копии нет данных $n: восстановление не начато"; done
  jq -r "$names" "$root/manifest.json" 2>/dev/null | sort -u >"$tmp/m.names" || die "manifest.json копии не разобран"
  printf %s "$job" | jq -r "$names" | sort -u >"$tmp/j.names"
  awk -F. '{print $1 "." $2}' "$tmp/j.names" | sort -u >"$tmp/j.roles"
  # элементы архива ролей задания, которых нет в задании: значит, копия шире, чем восстанавливается
  extra=$(awk -F. 'NR==FNR { r[$0]=1; next } (($1 "." $2) in r) { print }' "$tmp/j.roles" "$tmp/m.names" | sort -u | comm -23 - "$tmp/j.names" | tr '\n' ' ')
  [ -z "$extra" ] || die "задание не покрывает данные из копии: $extra"
  # задание не должно требовать ролей, которых в копии нет вовсе
  missing=$(comm -23 "$tmp/j.names" "$tmp/m.names" | tr '\n' ' ')
  [ -z "$missing" ] || die "в manifest копии нет: $missing"
}

# «сеть адрес контейнер» по возрастанию адреса; контейнеры в сети хоста пропускаются
addrs() {
  # jq, а не -f: двойные фигурные скобки разобрал бы шаблонизатор Orbit
  docker inspect "$@" 2>/dev/null | jq -r '.[] | .Name as $n | .NetworkSettings.Networks | to_entries[] | "\(.key) \(.value.IPAddress) \($n)"' 2>/dev/null |
    awk 'NF == 3 { split($2, a, "."); sub(/^\//, "", $3); printf "%s %03d%03d%03d%03d %s\n", $1, a[1], a[2], a[3], a[4], $3 }' | sort
}

# База заменяется целиком: --clean убирает только то, что есть в дампе, и таблицы новой версии мешали бы повторной миграции.
# Всё в одной транзакции: при любом сбое commit не доходит до psql, и база остаётся прежней.
restore_db() { # $1 контейнер $2 пользователь $3 БД $4 дамп
  [ "$({
    cat <<'SQL'
begin;
do $$ declare s name; begin
  for s in select nspname from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema' loop
    execute format('drop schema %I cascade', s);
  end loop;
end $$;
create schema public;
grant usage on schema public to public;
SQL
    docker exec -i "$1" pg_restore --clean --if-exists --no-owner --no-acl -f - <"$4" && printf 'commit;\n\\echo restored\n'
  } 2>/dev/null | docker exec -i "$1" psql -X -qAt -v ON_ERROR_STOP=1 -U "$2" -d "$3" 2>/dev/null | tail -n 1)" = restored ]
}

do_restore() {
  read_key; unpack; check_archive
  stopped=$(jget '.stop[]?' | tr '\n' ' ')
  stop_list=$stopped
  # no_start: приложение остаётся остановленным и при сбое, и при успехе; его поднимет выкатка стека с нужным образом (откат обновления)
  no_start=$(jget '.no_start // false'); [ "$no_start" = true ] && stopped=
  # Docker выдаёт при запуске наименьший свободный адрес сети: контейнеры с общей сетью запускаются по возрастанию прежних адресов,
  # иначе они меняются адресами, а чужой nginx в контейнере помнит старый и отвечает 502
  : >"$tmp/ip.before"
  # shellcheck disable=SC2086
  if [ -n "$stopped" ]; then
    addrs $stopped >"$tmp/ip.before"
    order=$(awk 'NR == FNR { n[$1]++; next } n[$1] > 1 && !s[$3]++ { print $3 }' "$tmp/ip.before" "$tmp/ip.before" | tr '\n' ' ')
    for c in $stopped; do case " $order " in *" $c "*) ;; *) order="$order$c " ;; esac; done
    stopped=$order
  fi
  # работающее приложение писало бы в БД во время pg_restore; при откате обновления контейнера может уже не быть
  for c in $stop_list; do
    docker stop "$c" >/dev/null 2>&1 || { [ "$no_start" = true ] && ! docker inspect "$c" >/dev/null 2>&1; } || die "не удалось остановить контейнер $c: восстановление не начато"
  done
  printf %s "$job" | jq -r '.postgres[] | [.name,.container,.user,.database] | @tsv' >"$tmp/pg.tsv"
  while IFS="$(printf '\t')" read -r name ct user db; do
    restore_db "$ct" "$user" "$db" "$root/dumps/$name.dump" || die "восстановление БД $name завершилось с ошибкой, прежние данные этой БД сохранены"
  done <"$tmp/pg.tsv"
  for v in $(jget '.volumes[]?'); do restore_dir "$root/volumes/$v" "$BDIR/volumes/$v" || die "не удалось восстановить том $v"; done
  for f in $(jget '.files[]?'); do restore_dir "$root/files/$f" "$BDIR/files/$f" || die "не удалось восстановить $f"; done
  # .env и прочие compare_files не перезаписываются (секреты живут в Komodo): сравнение по хешу, значения не выводятся
  diff='[]'
  for f in $(jget '.compare_files[]?'); do
    a=$(sha256sum <"$root/files/$f" 2>/dev/null | cut -d' ' -f1); b=$(sha256sum <"$BDIR/files/$f" 2>/dev/null | cut -d' ' -f1)
    if [ -n "$a" ] && [ "$a" = "$b" ]; then same=true; else same=false; fi
    diff=$(printf %s "$diff" | jq -c --arg f "$f" --argjson s "$same" '. + [{name:$f,same:$s}]')
  done
  for c in $stopped; do docker start "$c" >/dev/null 2>&1 || die "не удалось запустить $c"; done
  # shellcheck disable=SC2086
  moved=$([ -z "$stopped" ] || addrs $stopped | comm -23 "$tmp/ip.before" - | cut -d' ' -f3 | sort -u | jq -R . | jq -sc .)
  stopped=
  emit true "$(jq -nc --argjson d "$diff" --argjson m "${moved:-[]}" '{files:$d} + (if ($m | length) > 0 then {moved:$m} else {} end)')"
}

# --- put / get: перенос копии через контроллер (одноразовая ссылка transfer_url) -------------
do_transfer() {
  file=$(jget '.file // empty'); url=$(jget '.transfer_url // empty')
  [ -n "$file" ] && [ -n "$url" ] || die "не заданы file и transfer_url"
  if [ "$mode" = put ]; then
    [ -f "$ARCHIVE/$file" ] || die "копия не найдена в /archive"
    curl -fsS -m 1500 -T "$ARCHIVE/$file" "$url" >/dev/null 2>&1 || die "загрузка копии на контроллер не удалась (ссылка просрочена, использована или контроллер недоступен)"
  else
    # чужую копию с таким именем не перезаписываем (на цели она может быть собственной): оркестратор восстанавливает из неё и не удаляет
    if [ -e "$ARCHIVE/$file" ]; then
      emit false "$(jq -nc --arg f "$file" --arg s "$(sha256sum "$ARCHIVE/$file" | cut -d' ' -f1)" '{error:"файл уже есть в /archive: не перезаписывается",exists:true,file:$f,sha256:$s}')"
      exit 1
    fi
    # .part не подпадает под шаблон копий: недокачанный файл ротация и сверка не видят
    curl -fsS -m 1500 -o "$ARCHIVE/$file.part" "$url" 2>/dev/null || { rm -f "$ARCHIVE/$file.part"; die "скачивание копии с контроллера не удалось (ссылка просрочена, использована или контроллер недоступен)"; }
    mv "$ARCHIVE/$file.part" "$ARCHIVE/$file"
  fi
  emit true "$(jq -nc --arg f "$file" --argjson b "$(wc -c <"$ARCHIVE/$file" | tr -d ' ')" --arg s "$(sha256sum "$ARCHIVE/$file" | cut -d' ' -f1)" '{file:$f,bytes:$b,sha256:$s}')"
}

case $mode in
  run) do_run ;;
  put|get) do_transfer ;;
  verify) do_verify ;;
  restore) do_restore ;;
  *) die "неизвестный режим" ;;
esac
