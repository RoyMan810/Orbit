#!/usr/bin/env bash
# Установка Orbit одной командой (ADR 0009): curl -fsSL <релиз>/get.sh | sudo bash. Это шаблон: версию и открытые ключи подставляет сборка релиза (.github/release.ts).
# Скачивает файлы СВОЕЙ версии, проверяет подпись SHA256SUMS и сумму архива, только потом распаковывает и запускает install.sh с теми же параметрами.
# Всё тело в функции: оборванное скачивание самого get.sh не выполнит половину команд.
[ -n "${BASH_VERSION:-}" ] || { echo "Ошибка: нужен bash: curl -fsSL <адрес>/get.sh | sudo bash" >&2; exit 1; }
set -euo pipefail

TMP=""
die() { printf 'Ошибка: %s\n' "$*" >&2; exit 1; }

fetch() { # fetch файл
  curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -o "$TMP/$1" "$BASE/$1"
}

main() {
  local version="@@VERSION@@" archive key verified=""
  BASE="https://github.com/RoyMan810/Orbit/releases/download/v$version"
  archive="orbit-installer-$version.tar.gz"
  [ "$(id -u)" -eq 0 ] || die "запускать от root: curl -fsSL <адрес>/get.sh | sudo bash"
  if ! command -v openssl >/dev/null; then
    apt-get update </dev/null && apt-get install -y openssl </dev/null || die "не удалось установить openssl"
  fi
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT

  echo "==> Orbit $version: скачивание и проверка релиза"
  fetch SHA256SUMS || die "не удалось скачать SHA256SUMS релиза $version. Повтор безопасен"
  fetch SHA256SUMS.sig || die "нет подписи SHA256SUMS.sig: релиз не подписан или сбой сети. Повтор безопасен"
  # рабочий и запасной ключи
  cat > "$TMP/release.pub.pem" <<'KEY'
@@RELEASE_KEY@@
KEY
  cat > "$TMP/backup.pub.pem" <<'KEY'
@@BACKUP_KEY@@
KEY
  for key in "$TMP/release.pub.pem" "$TMP/backup.pub.pem"; do
    if openssl pkeyutl -verify -pubin -inkey "$key" -rawin -in "$TMP/SHA256SUMS" -sigfile "$TMP/SHA256SUMS.sig" >/dev/null 2>&1; then verified=1; fi
  done
  [ -n "$verified" ] || die "подпись SHA256SUMS неверна: ничего не установлено"
  fetch "$archive" || die "не удалось скачать $archive. Повтор безопасен"
  # строка берётся по точному имени: подписанные суммы другой версии наш архив не называют
  (cd "$TMP" && grep -E "^[0-9a-f]{64}  ${archive//./\\.}\$" SHA256SUMS | sha256sum -c - >/dev/null) || die "сумма $archive не совпала с подписанной: ничего не установлено"
  mkdir "$TMP/installer"
  tar -xzf "$TMP/$archive" -C "$TMP/installer"

  # stdin занят самим скриптом: вопросы установщика читаются с терминала, без него нужны параметры
  if { : </dev/tty; } 2>/dev/null; then
    bash "$TMP/installer/install.sh" "$@" </dev/tty
  else
    bash "$TMP/installer/install.sh" "$@" </dev/null
  fi
}

# в фигурных скобках: обрыв скачивания посреди этой строки даёт синтаксическую ошибку, а не запуск без параметров
{ main "$@"; }
