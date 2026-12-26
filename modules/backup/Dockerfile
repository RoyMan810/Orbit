# Образ бэкапа Orbit. База закреплена по digest: offen/docker-volume-backup v2.52.0 (alpine 3.25.1).
FROM offen/docker-volume-backup:v2.52.0@sha256:6ac397bdaaa6f4344fade24f1a34650f8e332802d4ef0bd86cbac4035883e18e
# Версии ограничены по мажору и минору (pkg~X.Y, поддерживается apk): точные -rN пропадают из репозитория Alpine после обновления пакета.
# Проверено (alpine 3.25): docker-cli 29.10.2-r0, curl 8.24.0-r0, age 1.4.0-r0, coreutils 9.11-r3, jq 1.8.2-r0
# apk upgrade: в базовом образе пакеты Alpine (openssl, busybox, zlib) отстают от исправлений безопасности
RUN apk upgrade --no-cache && apk add --no-cache docker-cli~29.10 curl~8.24 age~1.4 coreutils~9.11 jq~1.8
# Komodo пишет файлы стека с правами 600 от root: без --chmod скрипт не выполнить
COPY --chmod=0555 orbit-backup.sh /usr/local/bin/orbit-backup
# Метка orbit.backup.sha256 ставится из compose (build.labels). ENTRYPOINT задаёт compose
