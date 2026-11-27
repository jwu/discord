import { ConversationBusy } from "@earendil-works/pi-durable";
import { Client, Events, GatewayIntentBits, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type SendableChannels } from "discord.js";
import { configureBotModels } from "./bot_models.ts";
import { readBotSettings } from "./bot_settings.ts";
import { exitAfterCleanup } from "./bot_shutdown.ts";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import { discordText, fetchProjectActivity, openProjectAgent } from "./project_agent.ts";
import { projectChannels, type ProjectChannel } from "./project_channels.ts";
import { openProjectFeed } from "./project_feed.ts";
import { runProjectPoll } from "./project_poll.ts";

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "Unknown error";
}

function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`请设置 ${name}`);
  return value;
}

function reportStartupError(error: unknown) {
  console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord Bot 启动失败 (${errorName(error)})`);
  process.exitCode = 1;
}

async function main() {
  const { env, channelRepos } = readBotSettings(process.argv[2]);
  const token = required(env, "DISCORD_BOT_TOKEN");
  const guildId = required(env, "DISCORD_GUILD_ID");
  if (!/^\d{17,20}$/.test(guildId)) throw new Error("DISCORD_GUILD_ID 必须是 Discord ID");
  const subscriptions = projectChannels(env, channelRepos);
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
  const publishAnnouncement = createAnnouncementPublisher(client.rest);
  const pending = new Set<string>();
  const activeAsks = new Set<ReturnType<typeof agent.ask>>();
  const shutdown = new AbortController();
  let pollTask: Promise<void> | undefined;

  function fetchActivity(repos: readonly string[], signal: AbortSignal, limit: number) {
    return fetchProjectActivity(repos, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      token: githubToken,
      limit,
    });
  }

  client.on(Events.Error, (error) => console.error(`Discord 客户端错误 (${error.name})`));
  client.on(Events.InteractionCreate, (interaction) => {
    if (shutdown.signal.aborted || !interaction.isChatInputCommand() || interaction.commandName !== "ask" || interaction.guildId !== guildId) return;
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
      if (shutdown.signal.aborted) return;
      const deadline = AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)]);
      const snapshot = await fetchActivity(subscription.repos, deadline, 30);
      if (shutdown.signal.aborted) return;
      let content: string;
      if (snapshot.repositories.every((repo) => "unavailable" in repo)) {
        content = "暂时无法获取 GitHub 项目动态，请稍后再试。";
      } else {
        try {
          const task = agent.ask({ sessionKey, requestId: interaction.id, question, snapshot, signal: deadline });
          activeAsks.add(task);
          const answer = await task.finally(() => activeAsks.delete(task));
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
      if (!shutdown.signal.aborted) await interaction.editReply(content);
    } finally {
      pending.delete(sessionKey);
    }
  }

  client.once(Events.ClientReady, async (ready) => {
    if (shutdown.signal.aborted) return;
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
      if (shutdown.signal.aborted) return;
      await ready.application.commands.create(command.toJSON(), guildId);
      if (shutdown.signal.aborted) return;
      pollTask = pollActivity(channels).catch((error: unknown) => {
        console.error(`播报循环退出 (${errorName(error)})`);
        process.exitCode = 1;
        stop();
      });
      console.log(`已在服务器 ${guildId} 注册 /ask，播报及问答频道为 ${[...subscriptions.keys()].join(", ")}`);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord 初始化失败 (${errorName(error)})`);
      process.exitCode = 1;
      stop();
    }
  });

  function pollActivity(channels: readonly { channel: SendableChannels; subscription: ProjectChannel }[]) {
    return runProjectPoll(channels.map(({ channel, subscription }) => ({
      channelId: channel.id,
      repos: subscription.repos,
      pollIntervalSeconds: subscription.pollIntervalSeconds,
      openFeed: () => openProjectFeed({
        statePath: subscription.feedStatePath,
        channelId: channel.id,
        repos: subscription.repos,
        announcementTypes: subscription.announcementTypes,
        announcementIntervals: subscription.announcementIntervals,
        maxEventAgeMinutes: announcementMaxAgeMinutes,
        summarize: agent.summarize,
        summarizeDigest: agent.summarizeDigest,
        publish: ({ content, nonce }, signal) => publishAnnouncement(channel.id, { content: discordText(content), nonce }, signal),
        onError: (source, reason) => console.error(`频道 ${channel.id} 的 ${source} 播报暂未完成 (${reason})`),
      }),
    })), {
      signal: shutdown.signal,
      fetchActivity: (repos, signal) => fetchActivity(repos, signal, 100),
      onOpenError: (channelId, error) => console.error(`频道 ${channelId} 无法打开播报状态 (${String(error)})`),
      onFetchError: (error) => console.error(`GitHub 轮询失败 (${errorName(error)})`),
      onTickError: (error) => console.error(`GitHub 播报处理失败 (${errorName(error)})`),
    });
  }

  function stop() {
    if (shutdown.signal.aborted) return;
    void exitAfterCleanup(async () => {
      shutdown.abort();
      const results = await Promise.allSettled([
        client.destroy(),
        (async () => {
          await Promise.allSettled([pollTask, ...activeAsks]);
          await agent.close();
        })(),
      ]);
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    });
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await client.login(token);
  } catch (error) {
    if (shutdown.signal.aborted) return;
    reportStartupError(error);
    stop();
  }
}

main().catch(reportStartupError);
