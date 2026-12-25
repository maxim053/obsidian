# Базовый образ уже проверен на сервере: Node 24.21.0, без загрузки из реестра.
ARG NODE_BASE=fbs-node-base:24.21.0-demo
FROM ${NODE_BASE}
ARG FBS_GIT_SHA
LABEL org.opencontainers.image.revision="${FBS_GIT_SHA}"
WORKDIR /app
COPY --chown=0:0 --chmod=0644 server.mjs admission.mjs new-order-runtime.mjs warehouse-runtime.mjs inventory.mjs receiving.mjs returns.mjs stats.mjs ozon-batches.mjs ozon-labels.mjs ozon-label-worker.mjs ms-request-queue.mjs paged-rows.mjs /app/
COPY --chown=0:0 static/ /app/static/
COPY --chown=0:0 --chmod=0644 deploy/runtime.mjs /closed/fbs-runtime.mjs
RUN chmod 0755 /closed && chmod -R a+rX /app/static
# Загрузчик проверяет root-секреты в /run/secrets и до импорта приложения сам сбрасывает uid/gid на 1000:1000.
USER 0:0
CMD ["node", "/closed/fbs-runtime.mjs"]
