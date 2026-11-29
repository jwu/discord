import { setTimeout as sleep } from "node:timers/promises";
import { Client, Events, GatewayIntentBits, type SendableChannels } from "discord.js";
import { createFeedbackReporter } from "./bot_feedback.ts";
import { configureBotModels } from "./bot_models.ts";
import { logReady } from "./bot_ready.ts";
import { readBotSettings, readFeedbackSettings } from "./bot_settings.ts";
import { exitAfterCleanup } from "./bot_shutdown.ts";
import { listenForQuestions, messageStatePath, removeLegacyAskCommand } from "./discord_mention.ts";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import { discordText, fetchProjectActivity, openProjectAgent } from "./project_agent.ts";
import { projectChannels, type ProjectChannel } from "./project_channels.ts";
import { openProjectFeed } from "./project_feed.ts";
import { runProjectPoll } from "./project_poll.ts";
import { loadFeedbackInstructions, loadProjectPrompts } from "./project_prompts.ts";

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
  const settings = readBotSettings(process.argv[2]);
  const { env } = settings;
  const token = required(env, "DISCORD_BOT_TOKEN");
  const guildId = required(env, "DISCORD_GUILD_ID");
  if (!/^\d{17,20}$/.test(guildId)) throw new Error("DISCORD_GUILD_ID 必须是 Discord ID");
  const { subscriptions, askChannels } = projectChannels(env, settings.channelRepos, settings.askChannels);
  const announcementMaxAgeMinutes = env.ANNOUNCEMENT_MAX_AGE_MINUTES ? Number(env.ANNOUNCEMENT_MAX_AGE_MINUTES) : undefined;
  if (announcementMaxAgeMinutes !== undefined && (!Number.isSafeInteger(announcementMaxAgeMinutes) || announcementMaxAgeMinutes < 1)) {
    throw new Error("ANNOUNCEMENT_MAX_AGE_MINUTES 必须是正整数");
  }
  const githubToken = env.GITHUB_TOKEN?.trim();
  const feedbackSettings = readFeedbackSettings(env);
  const prompts = loadProjectPrompts(console.log);
  const feedbackInstructions = feedbackSettings && loadFeedbackInstructions(console.log);
  const { models, modelRefs } = await configureBotModels(env, fetch, subscriptions.size > 0);
  const statePath = messageStatePath(env.DISCORD_ASK_STATE_PATH || "discord-ask.sqlite3");
  const agent = await openProjectAgent({ models, modelRefs, prompts, statePath, github: { token: githubToken } });
  let feedback: ReturnType<typeof createFeedbackReporter> | undefined;
  if (feedbackSettings && feedbackInstructions) {
    try {
      feedback = createFeedbackReporter(feedbackSettings, models, modelRefs.ask, feedbackInstructions, {
        knownCredentials: [token, env.OPENAI_API_KEY, env.MAGPIE_API_KEY],
        releaseGitHub: { token: githubToken },
        statePath,
      });
    } catch (error) {
      await agent.close();
      throw error;
    }
  }
  const askModel = `模型 ${modelRefs.ask.provider} 问答=${modelRefs.ask.modelId}`;
  console.log(subscriptions.size ? `${askModel} 即时播报=${modelRefs.announce.modelId} 定时汇总=${modelRefs.digest.modelId}` : askModel);
  console.log(`Pi Durable SQLite 路径为 ${statePath}`);
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },
  });
  const shutdown = new AbortController();
  let pollTask: Promise<void> | undefined;

  function fetchActivity(repos: readonly string[], signal: AbortSignal, limit: number, includeAnnouncementDetails = false) {
    return fetchProjectActivity(repos, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      token: githubToken,
      limit,
      includeAnnouncementDetails,
    });
  }

  client.on(Events.Error, (error) => console.error(`Discord 客户端错误 (${error.name})`));
  const finishQuestions = listenForQuestions(client, {
    guildId,
    subscriptions,
    askChannels,
    shutdown: shutdown.signal,
    fetchActivity,
    ask: agent.ask,
    feedback,
    onFeedbackDiagnostic: (requestId, code, elapsedMs) => {
      const duration = elapsedMs === undefined ? "" : ` elapsed_ms=${elapsedMs}`;
      console.log(`feedback request_id=${requestId} code=${code}${duration}`);
    },
    onError: (error) => console.error(`项目问答失败 (${errorName(error)})`),
  });
  let questionsDone: Promise<unknown> | undefined;

  client.once(Events.ClientReady, async (ready) => {
    if (shutdown.signal.aborted) return;
    try {
      const channelIds = [...subscriptions.keys(), ...askChannels];
      const channels = await Promise.all(channelIds.map(async (channelId) => {
        const channel = await ready.channels.fetch(channelId);
        if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== guildId) {
          throw new Error(`频道 ${channelId} 无法发送消息，或不属于指定服务器`);
        }
        if (askChannels.has(channelId) && channel.isThread()) {
          throw new Error(`DISCORD_ASK_CHANNELS 中的频道 ${channelId} 是线程，请配置其父频道`);
        }
        const subscription = subscriptions.get(channelId);
        return subscription ? { channel, subscription } : undefined;
      }));
      if (shutdown.signal.aborted) return;
      void removeLegacyAskCommand(
        async () => (await ready.guilds.fetch(guildId)).commands.fetch(),
        (error) => console.error(`清理旧 /ask 命令失败 (${errorName(error)})`),
      );
      if (subscriptions.size) {
        pollTask = pollActivity(channels.filter((channel) => channel !== undefined)).catch((error: unknown) => {
          console.error(`播报循环退出 (${errorName(error)})`);
          process.exitCode = 1;
          stop();
        });
      } else {
        logReady();
      }
      console.log(`已连接服务器 ${guildId}，配置的频道为 ${channelIds.join(", ")}`);
    } catch (error) {
      if (shutdown.signal.aborted) return;
      console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord 初始化失败 (${errorName(error)})`);
      process.exitCode = 1;
      stop();
    }
  });

  function pollActivity(channels: readonly { channel: SendableChannels; subscription: ProjectChannel }[]) {
    const publishAnnouncement = createAnnouncementPublisher(client.rest);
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
        inspectGeneration: agent.inspectGeneration,
        abortGeneration: agent.abortGeneration,
        publish: ({ content, nonce }, signal) => publishAnnouncement(channel.id, { content: discordText(content), nonce }, signal),
        onError: (source, reason) => console.error(`频道 ${channel.id} 的 ${source} 播报暂未完成 (${reason})`),
      }),
    })), {
      signal: shutdown.signal,
      fetchActivity: (repos, signal) => fetchActivity(repos, signal, 100, true),
      onOpenError: (channelId, error) => console.error(`频道 ${channelId} 无法打开播报状态 (${String(error)})`),
      onFetchError: (error) => console.error(`GitHub 轮询失败 (${errorName(error)})`),
      onTickError: (error) => console.error(`GitHub 播报处理失败 (${errorName(error)})`),
      beforeClose: () => questionsDone,
      onReady: logReady,
    });
  }

  function stop() {
    if (shutdown.signal.aborted) return;
    void exitAfterCleanup(async () => {
      shutdown.abort();
      questionsDone = Promise.race([finishQuestions(), sleep(5_000, undefined, { ref: false })]);
      try {
        await questionsDone;
        await pollTask;
        await agent.close();
      } finally {
        try {
          feedback?.close();
        } finally {
          await client.destroy();
        }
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
