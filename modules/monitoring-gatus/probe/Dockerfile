# Проба каскада Orbit (ADR 0006). Базовые образы закреплены по digest.
# Node тот же, что в Dockerfile Orbit; бинарь Xray берётся из официального образа (distroless, shell в нём нет).
# Отдельный этап, чтобы dependabot видел версию Xray
FROM ghcr.io/xtls/xray-core:26.12.22@sha256:79bff179bca033e4ffd65b44ff194561330e1514ebf55a9da44aadd6a195afb7 AS xray

FROM node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818
COPY --from=xray /usr/local/bin/xray /usr/local/bin/xray
WORKDIR /app
# Komodo пишет файлы стека с правами 600 от root: без --chmod пользователь node их не прочитает
COPY --chmod=0444 lib.ts probe.ts ./
# Метка orbit.probe.sha256 ставится из compose (build.labels): хеш этих файлов нельзя положить в сам Dockerfile
USER node
CMD ["node", "probe.ts"]
