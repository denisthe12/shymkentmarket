# Shymkent monitor and daily report image (Node 24). Build from the repository root:
#   docker build -f ops/monitor/shymkent/Dockerfile -t <tag> .
# Built on the workstation and transferred; nothing is built on the VPS. No secrets are baked in:
# the bot token and admin id reach the container only through an env_file at run time.
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ENV HOME=/tmp \
    NO_UPDATE_NOTIFIER=1
# Same UID as the sync project: the report reads sync/Arbuz data whose permissions are set for it.
RUN groupadd --gid 10002 shymmon && useradd --uid 10002 --gid 10002 --no-create-home --shell /usr/sbin/nologin shymmon
WORKDIR /app
COPY scripts/ops/verify-go-production.mjs scripts/ops/monitor-go-production.mjs scripts/ops/monitor-state.mjs \
     scripts/ops/telegram-notifier.mjs scripts/ops/sync-report.mjs /app/scripts/ops/
USER 10002:10002
ENTRYPOINT ["node", "--network-family-autoselection-attempt-timeout=2000"]
