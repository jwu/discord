import { setTimeout as sleep } from "node:timers/promises";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createModels } from "@earendil-works/pi-ai/models";
import { ConversationBusy } from "@earendil-works/pi-durable";
import { Client, Events, GatewayIntentBits, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from "discord.js";
import { fetchProjectActivity, openProjectAgent } from "./project_agent.ts";
import { openProjectFeed } from "./project_feed.ts";

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "Unknown error";
}

function discordText(content: string) {
  return content.length > 1900 ? `${content.slice(0, 1899).toWellFormed()}…` : content;
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`请设置 ${name}`);
  return value;
}

async function main() {
  const token = required("DISCORD_BOT_TOKEN");
  const guildId = required("DISCORD_GUILD_ID");
  const channelId = required("DISCORD_CHANNEL_ID");
  if (![guildId, channelId].every((id) => /^\d{17,20}$/.test(id))) {
    throw new Error("DISCORD_GUILD_ID 和 DISCORD_CHANNEL_ID 必须是 Discord ID");
  }
  const repos = [...new Set(required("GITHUB_REPOS").toLowerCase().split(",").map((repo) => repo.trim()))];
  if (!repos.every((repo) => /^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo))) {
    throw new Error("GITHUB_REPOS 必须是逗号分隔的 owner/repo 列表");
  }
  required("OPENAI_API_KEY");
  const interval = Number(process.env.POLL_INTERVAL_SECONDS || "300");
  if (!Number.isInteger(interval) || interval < 60 || interval > 2_147_483) {
    throw new Error("POLL_INTERVAL_SECONDS 必须是 60 到 2147483 之间的整数");
  }
  const githubToken = process.env.GITHUB_TOKEN?.trim();
  const provider = openaiProvider();
  const modelId = process.env.DISCORD_ASK_MODEL?.trim() || "gpt-5-mini";
  const availableModels = await provider.getAllModels?.();
  if (!availableModels?.some((model) => model.id === modelId)) {
    throw new Error(`此版本的 pi-ai 不识别 OpenAI 模型 ${modelId}`);
  }
  const models = createModels();
  models.setProvider(provider);
  const agent = await openProjectAgent({
    models,
    model: { provider: "openai", modelId },
    statePath: process.env.DISCORD_ASK_STATE_PATH || "discord-ask.sqlite3",
  });
  const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });
  const pending = new Set<string>();
  const shutdown = new AbortController();
  let pollTask: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  function fetchActivity(signal: AbortSignal, limit: number) {
    return fetchProjectActivity(repos, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      token: githubToken,
      limit,
    });
  }

  client.on(Events.Error, (error) => console.error(`Discord 客户端错误 (${error.name})`));
  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== "ask") return;
    void replyToQuestion(interaction).catch((error: unknown) => console.error(`Discord 回复失败 (${errorName(error)})`));
  });

  async function replyToQuestion(interaction: ChatInputCommandInteraction) {
    if (interaction.guildId !== guildId || interaction.channelId !== channelId) {
      await interaction.reply({ content: "请在配置的项目频道使用 /ask。", flags: MessageFlags.Ephemeral });
      return;
    }
    const question = interaction.options.getString("question", true).trim();
    if (!question) {
      await interaction.reply({ content: "请输入你想问的项目动态。", flags: MessageFlags.Ephemeral });
      return;
    }
    const sessionKey = `${guildId}:${channelId}:${interaction.user.id}`;
    if (pending.has(sessionKey)) {
      await interaction.reply({ content: "上一条问题还在处理中，请稍后再问。", flags: MessageFlags.Ephemeral });
      return;
    }
    pending.add(sessionKey);
    try {
      await interaction.deferReply();
      const deadline = AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)]);
      const snapshot = await fetchActivity(deadline, 30);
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
      const channel = await ready.channels.fetch(channelId);
      if (!channel?.isSendable() || channel.isDMBased() || channel.guildId !== guildId) {
        throw new Error("目标频道无法发送消息，或不属于指定服务器");
      }
      await ready.application.commands.create(command.toJSON(), guildId);
      if (shutdown.signal.aborted) return;
      const feed = openProjectFeed({
        statePath: process.env.STATE_PATH || "github-discord.sqlite3",
        channelId,
        repos,
        collect: (signal) => fetchActivity(signal, 100),
        summarize: agent.summarize,
        publish: ({ content, nonce }) => channel.send({ content: discordText(content), nonce, enforceNonce: true }),
        onError: (repo, reason) => console.error(`${repo} 播报暂未完成 (${reason})`),
      });
      pollTask = pollActivity(feed).catch((error: unknown) => {
        console.error(`播报循环退出 (${errorName(error)})`);
        process.exitCode = 1;
        stop();
      });
      console.log(`已在服务器 ${guildId} 注册 /ask，播报及问答频道为 ${channelId}`);
    } catch (error) {
      console.error(error instanceof Error && error.constructor === Error ? error.message : `Discord 初始化失败 (${errorName(error)})`);
      process.exitCode = 1;
      await close();
    }
  });

  async function pollActivity(feed: ReturnType<typeof openProjectFeed>) {
    const signal = shutdown.signal;
    try {
      while (!signal.aborted) {
        try {
          await feed.tick(signal);
        } catch (error) {
          if (!signal.aborted) console.error(`GitHub 轮询失败 (${errorName(error)})`);
        }
        await sleep(interval * 1000, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      feed.close();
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
