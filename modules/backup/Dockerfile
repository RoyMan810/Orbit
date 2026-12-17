# Образ бэкапа Orbit (ADR 0007). База закреплена по digest: offen/docker-volume-backup v2.51.0 (alpine 3.24.4).
FROM offen/docker-volume-backup@sha256:9b611d0a0f87add85a05ad7e13110f6d64363da8515da7103fc564a77d079c3f
# Версии пакетов alpine 3.24 (проверены на стенде M6, суффиксы -rN из APKINDEX v3.24 на 17.12.2026)
RUN apk add --no-cache docker-cli=29.9.3-r1 curl=8.23.0-r0 age=1.3.2-r1 coreutils=9.11-r0 jq=1.8.2-r0
# Komodo пишет файлы стека с правами 600 от root: без --chmod скрипт не выполнить
COPY --chmod=0555 orbit-backup.sh /usr/local/bin/orbit-backup
# Метка orbit.backup.sha256 ставится из compose (build.labels). ENTRYPOINT задаёт compose
