# Образ Orbit с примером модуля (A17). Ядро не пересобирается: добавляется только каталог.
# Сборка: docker build -f examples/Dockerfile --build-arg BASE_IMAGE=<образ Orbit> -t orbit-demo examples
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
COPY modules/demo-page /app/modules/demo-page
