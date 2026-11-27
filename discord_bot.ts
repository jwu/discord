import { setTimeout as sleep } from "node:timers/promises";
import { Client, Events, GatewayIntentBits, type SendableChannels } from "discord.js";
import { configureBotModels } from "./bot_models.ts";
import { readBotSettings } from "./bot_settings.ts";
import { listenForQuestions, removeLegacyAskCommand } from "./discord_mention.ts";
import { fetchProjectActivity, openProjectAgent } from "./project_agent.ts";
import { projectChannels, type ProjectChannel } from "./project_channels.ts";
import { openProjectFeed } from "./project_feed.ts";

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "Unknown error";
}

function discordText(content: string) {
  return content.length > 1900 ? `${content.slice(0, 1899).toWellFormed()}…` : content;
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`请设置 ${name}`);
  return value;
}

async function main() {
  const { env, channelRepos } = readBotSettings(process.argv[2]);
  const token = required(env, "DISCORD_BOT_TOKEN");
  const guildId = required(env, "DISCORD_GUILD_ID");
  if (!/^\d{17,20}$/.test(guildId)) throw new Error("DISCORD_GUILD_ID 必须是 Discord ID");
  const subscriptions = projectChannels(env, channelRepos);
  const pollRepos = [...new Set([...subscriptions.values()].flatMap(({ repos }) => repos))];
  const interval = Number(env.POLL_INTERVAL_SECONDS || "300");
  if (!Number.isInteger(interval) || interval < 60 || interval > 2_147_483) {
    throw new Error("POLL_INTERVAL_SECONDS 必须是 60 到 2147483 之间的整数");
  }
  const announcementMaxAgeMinutes = env.ANNOUNCEMENT_MAX_AGE_MINUTES ? Number(env.ANNOUNCEMENT_MAX_AGE_MINUTES) : undefined;
  if (announcementMaxAgeMinutes !== undefined && (!Number.isSafeInteger(announcementMaxAgeMinutes) || announcementMaxAgeMinutes < 1)) {
    throw new Error("ANNOUNCEMENT_MAX_AGE_MINUTES 必须是正整数");
  }
  const githubToken = env.GITHUB_TOKEN?.trim();
  const { models, model } = await configureBotModels(env);
  const statePath = env.DISCORD_ASK_STATE_PATH || "discord-ask.sqlite3";
  const agent = await openProjectAgent({
    models,
    model,
    statePath: statePath === ":memory:" ? statePath : statePath.replace(/(?:\.sqlite3)?$/, ".messages.sqlite3"),
  });
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });
  const shutdown = new AbortController();
  let pollTask: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  function fetchActivity(repos: readonly string[], signal: AbortSignal, limit: number) {
    return fetchProjectActivity(repos, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      token: githubToken,
      limit,
    });
  }

  client.on(Events.Error, (error) => console.error(`Discord 客户端错误 (${error.name})`));
  const finishQuestions = listenForQuestions(client, {
    guildId,
    subscriptions,
    shutdown: shutdown.signal,
    fetchActivity,
    ask: agent.ask,
    onError: (error) => console.error(`项目问答失败 (${errorName(error)})`),
  });

  client.once(Events.ClientReady, async (ready) => {
    try {
      const channels = await Promise.all([...subscriptions].map(async ([channelId, subscription]) => {
        const channel = await ready.channels.fetch(channelId);
        if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== guildId) {
          throw new Error(`频道 ${channelId} 无法发送消息，或不属于指定服务器`);
        }
        return { channel, subscription };
      }));
      if (shutdown.signal.aborted) return;
      void ready.guilds.fetch(guildId).then(({ commands }) => removeLegacyAskCommand(commands)).catch((error: unknown) => {
        console.error(`清理旧 /ask 命令失败 (${errorName(error)})`);
      });
      pollTask = pollActivity(channels).catch((error: unknown) => {
        console.error(`播报循环退出 (${errorName(error)})`);
        process.exitCode = 1;
        stop();
      });
      console.log(`已在服务器 ${guildId} 启动，播报及问答频道为 ${[...subscriptions.keys()].join(", ")}`);
    } catch (error) {
      console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord 初始化失败 (${errorName(error)})`);
      process.exitCode = 1;
      await close();
    }
  });

  async function pollActivity(channels: readonly { channel: SendableChannels; subscription: ProjectChannel }[]) {
    const signal = shutdown.signal;
    const feeds: ReturnType<typeof openProjectFeed>[] = [];
    try {
      for (const { channel, subscription } of channels) {
        feeds.push(openProjectFeed({
          statePath: subscription.feedStatePath,
          channelId: channel.id,
          repos: subscription.repos,
          announcementTypes: subscription.announcementTypes,
          maxEventAgeMinutes: announcementMaxAgeMinutes,
          summarize: agent.summarize,
          publish: ({ content, nonce }) => channel.send({ content: discordText(content), nonce, enforceNonce: true }),
          onError: (repo, reason) => console.error(`频道 ${channel.id} 的 ${repo} 播报暂未完成 (${reason})`),
        }));
      }
      while (!signal.aborted) {
        try {
          const snapshot = await fetchActivity(pollRepos, signal, 100);
          for (const feed of feeds) {
            await feed.tick(snapshot, signal).catch((error: unknown) => {
              signal.throwIfAborted();
              console.error(`GitHub 播报处理失败 (${errorName(error)})`);
            });
          }
        } catch (error) {
          if (!signal.aborted) console.error(`GitHub 轮询失败 (${errorName(error)})`);
        }
        await sleep(interval * 1000, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      for (const feed of feeds) feed.close();
    }
  }

  function close() {
    closing ??= (async () => {
      shutdown.abort();
      try {
        await Promise.all([pollTask, Promise.race([finishQuestions(), sleep(5_000, undefined, { ref: false })])]);
      } finally {
        try {
          await client.destroy();
        } finally {
          await agent.close();
        }
      }
    })();
    return closing;
  }

  function stop() {
    void close().catch(() => { process.exitCode = 1; });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await client.login(token);
  } catch (error) {
    await close();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord Bot 启动失败 (${errorName(error)})`);
  process.exitCode = 1;
});
