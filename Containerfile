FROM docker.io/library/node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends proxychains4 socat \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bot_feedback.ts bot_models.ts bot_ready.ts bot_settings.ts bot_shutdown.ts check_settings.ts discord_bot.ts discord_mention.ts discord_publish.ts discord_reply.ts feedback_context.ts github_ask_tools.ts github_rest.ts migrate_feed.ts project_agent.ts project_channels.ts project_feed.ts project_poll.ts project_prompts.ts ./
COPY prompts/ ./prompts/
COPY deploy/container-entrypoint.sh deploy/container-proxy.conf ./

USER node
ENTRYPOINT ["/bin/sh", "/app/container-entrypoint.sh"]
CMD ["node", "discord_bot.ts", "/run/discord-bot/settings.json"]
