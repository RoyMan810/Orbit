# Проба каскада Orbit (ADR 0006). Базовые образы закреплены по digest.
# Node тот же, что в Dockerfile Orbit; бинарь Xray берётся из официального образа (distroless, shell в нём нет).
# Версия Xray как в ноде Remnawave. 26.12.22 не принимает settings.vnext, а панель 3.4.11 отдаёт VLESS именно так
FROM ghcr.io/xtls/xray-core:26.11.9@sha256:9812e382e229e9ed63fd179bf1a4e3fe244c12ff3ae4fd8128745d79c87575ab AS xray

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
COPY --from=xray /usr/local/bin/xray /usr/local/bin/xray
# npm пробе не нужен: меньше уязвимостей в образе
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
# Komodo пишет файлы стека с правами 600 от root: без --chmod пользователь node их не прочитает
COPY --chmod=0444 lib.ts probe.ts ./
# Метка orbit.probe.sha256 ставится из compose (build.labels): хеш этих файлов нельзя положить в сам Dockerfile
USER node
CMD ["node", "probe.ts"]
