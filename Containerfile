FROM docker.io/library/node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends proxychains4 socat \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bot_models.ts bot_ready.ts bot_settings.ts check_settings.ts discord_bot.ts migrate_feed.ts project_agent.ts project_channels.ts project_feed.ts ./
COPY deploy/container-entrypoint.sh deploy/container-proxy.conf ./

USER node
ENTRYPOINT ["/bin/sh", "/app/container-entrypoint.sh"]
CMD ["node", "discord_bot.ts", "/run/discord-bot/settings.json"]
