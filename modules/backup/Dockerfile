# Образ бэкапа Orbit (ADR 0007). База закреплена по digest: offen/docker-volume-backup v2.51.0 (alpine 3.24.4).
FROM offen/docker-volume-backup:v2.51.0@sha256:9b611d0a0f87add85a05ad7e13110f6d64363da8515da7103fc564a77d079c3f
# Версии ограничены по мажору и минору (pkg~X.Y, поддерживается apk): точные -rN пропадают из репозитория Alpine после обновления пакета.
# Проверено на стенде M6 (alpine 3.24, 17.12.2026): docker-cli 29.9.3-r1, curl 8.23.0-r0, age 1.3.2-r1, coreutils 9.11-r0, jq 1.8.2-r0
# apk upgrade: в базовом образе пакеты Alpine (openssl, busybox, zlib) отстают от исправлений безопасности
RUN apk upgrade --no-cache && apk add --no-cache docker-cli~29.9 curl~8.23 age~1.3 coreutils~9.11 jq~1.8
# Komodo пишет файлы стека с правами 600 от root: без --chmod скрипт не выполнить
COPY --chmod=0555 orbit-backup.sh /usr/local/bin/orbit-backup
# Метка orbit.backup.sha256 ставится из compose (build.labels). ENTRYPOINT задаёт compose
