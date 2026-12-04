# Shymkent sync image: scrapers + `pnpm sync` + Go ingest/prune. Build from the repository root:
#   docker build -f ops/sync/shymkent/Dockerfile -t <tag> .
# Images are built on the workstation and transferred; nothing is built on the VPS. No secrets, no browsers.
FROM golang:1.27.4-alpine@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build
WORKDIR /src
COPY backend-go/go.mod backend-go/go.sum ./
RUN go mod download
COPY backend-go/cmd ./cmd
COPY backend-go/internal ./internal
RUN CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /out/ingest ./cmd/ingest \
 && CGO_ENABLED=0 GOTOOLCHAIN=local go build -trimpath -ldflags="-s -w" -o /out/prune ./cmd/prune

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    HOME=/tmp \
    npm_config_update_notifier=false \
    NO_UPDATE_NOTIFIER=1
# daily-sync.sh needs coreutils timeout and bash (both in the base image); ca-certificates for HTTPS scrapers
RUN npm install -g pnpm@10.32.1 \
 && groupadd --gid 10002 shymsync && useradd --uid 10002 --gid 10002 --no-create-home --shell /usr/sbin/nologin shymsync \
 && install -d -o 10002 -g 10002 -m 0755 /data
WORKDIR /app/pipeline
COPY pipeline/package.json pipeline/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY pipeline/ ./
COPY data/mapping /app/data/mapping
COPY --from=build /out/ingest /out/prune /usr/local/bin/
ENV INGEST_BIN=/usr/local/bin/ingest \
    PRUNE_BIN=/usr/local/bin/prune \
    SOURCES_DIR=/data/sources \
    SYNC_OUT_DIR=/data/sync \
    RUN_STATUS_DIR=/data/runs
USER 10002:10002
VOLUME ["/data"]
ENTRYPOINT ["bash", "/app/pipeline/scripts/daily-sync.sh"]
