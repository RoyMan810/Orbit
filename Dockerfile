# Образ Orbit. Сборка: docker build -t orbit .
# TODO(digest): закреплён digest тега node:26-slim на 25.12.2026; обновлять вместе с версией Node.
ARG NODE_IMAGE=node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY console/package.json console/
RUN npm ci
COPY console console
# vite build -> console/dist
RUN npm run build

FROM ${NODE_IMAGE}
WORKDIR /app
# git и ssh для экспорта конфигурации; без записи в /etc/passwd ssh не работает (стенд M8, E2)
RUN apt-get update && apt-get install -y --no-install-recommends git openssh-client && rm -rf /var/lib/apt/lists/* && useradd --uid 10001 --no-create-home orbit
ENV NODE_ENV=production \
    ORBIT_LISTEN_HOST=127.0.0.1 \
    ORBIT_PORT=8080 \
    ORBIT_DATA_DIR=/data \
    ORBIT_CONSOLE_DIR=/app/console/dist \
    ORBIT_MODULES_DIR=/app/modules
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY console/package.json console/
# Только зависимости сервера: интерфейс уже собран. npm при работе не нужен, а его уязвимости попадали бы в образ
RUN npm ci --omit=dev -w server && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
COPY server server
COPY modules modules
# проверенные версии контроллера (updates/controller.ts)
COPY installer/compat.yaml installer/compat.yaml
# compose Orbit рендерит сам образ (установщик и обновление контроллера)
COPY installer/templates/orbit.compose.yaml installer/templates/orbit.compose.yaml
# открытые ключи подписи релизов (updates/orbit-release.ts)
COPY installer/keys installer/keys
COPY --from=build /app/console/dist console/dist
RUN mkdir /data && chown 10001:10001 /data
USER 10001:10001
CMD ["node", "server/src/main.ts"]
