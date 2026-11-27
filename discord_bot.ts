import { setTimeout as sleep } from "node:timers/promises";
import { ConversationBusy } from "@earendil-works/pi-durable";
import { Client, Events, GatewayIntentBits, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type SendableChannels } from "discord.js";
import { configureBotModels } from "./bot_models.ts";
import { readBotSettings } from "./bot_settings.ts";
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
  const agent = await openProjectAgent({
    models,
    model,
    statePath: env.DISCORD_ASK_STATE_PATH || "discord-ask.sqlite3",
  });
  const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });
  const pending = new Set<string>();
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
  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== "ask" || interaction.guildId !== guildId) return;
    void replyToQuestion(interaction).catch((error: unknown) => console.error(`Discord 回复失败 (${errorName(error)})`));
  });

  async function replyToQuestion(interaction: ChatInputCommandInteraction) {
    const subscription = subscriptions.get(interaction.channelId);
    if (!subscription) {
      await interaction.reply({ content: "请在配置的项目频道使用 /ask。", flags: MessageFlags.Ephemeral });
      return;
    }
    const question = interaction.options.getString("question", true).trim();
    if (!question) {
      await interaction.reply({ content: "请输入你想问的项目动态。", flags: MessageFlags.Ephemeral });
      return;
    }
    const sessionKey = `${guildId}:${interaction.channelId}:${interaction.user.id}:${subscription.askScope}`;
    if (pending.has(sessionKey)) {
      await interaction.reply({ content: "上一条问题还在处理中，请稍后再问。", flags: MessageFlags.Ephemeral });
      return;
    }
    pending.add(sessionKey);
    try {
      await interaction.deferReply();
      const deadline = AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)]);
      const snapshot = await fetchActivity(subscription.repos, deadline, 30);
      let content: string;
      if (snapshot.repositories.every((repo) => "unavailable" in repo)) {
        content = "暂时无法获取 GitHub 项目动态，请稍后再试。";
      } else {
        try {
          const answer = await agent.ask({ sessionKey, requestId: interaction.id, question, snapshot, signal: deadline });
          content = discordText(answer || "暂时无法生成回答，请稍后再试。");
        } catch (error) {
          if (deadline.aborted || error instanceof ConversationBusy) {
            content = "这次未能及时取得回答。如果 Agent 仍在处理，请稍后再试。";
          } else {
            console.error(`项目问答失败 (${errorName(error)})`);
            content = "暂时无法生成回答，请稍后再试。";
          }
        }
      }
      await interaction.editReply(content);
    } finally {
      pending.delete(sessionKey);
    }
  }

  client.once(Events.ClientReady, async (ready) => {
    try {
      const command = new SlashCommandBuilder()
        .setName("ask")
        .setDescription("询问配置的 GitHub 仓库近期动态")
        .addStringOption((option) => option.setName("question").setDescription("你的问题").setRequired(true).setMaxLength(500));
      const channels = await Promise.all([...subscriptions].map(async ([channelId, subscription]) => {
        const channel = await ready.channels.fetch(channelId);
        if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== guildId) {
          throw new Error(`频道 ${channelId} 无法发送消息，或不属于指定服务器`);
        }
        return { channel, subscription };
      }));
      await ready.application.commands.create(command.toJSON(), guildId);
      if (shutdown.signal.aborted) return;
      pollTask = pollActivity(channels).catch((error: unknown) => {
        console.error(`播报循环退出 (${errorName(error)})`);
        process.exitCode = 1;
        stop();
      });
      console.log(`已在服务器 ${guildId} 注册 /ask，播报及问答频道为 ${[...subscriptions.keys()].join(", ")}`);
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
      client.destroy();
      try {
        await pollTask;
      } finally {
        await agent.close();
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
