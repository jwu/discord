import { addAbortListener } from "node:events";
import { ConversationBusy } from "@earendil-works/pi-durable";
import { ApplicationCommandType, Constants, Events, Routes, type Client, type RESTGetAPIChannelMessageResult } from "discord.js";
import { fetchReply, isBotReplyTarget, readReplyHistory, replyTargetId, sendDiscordReply, stripBotMention, untilAborted, type FetchMessage, type ReplyMessage, type SendReplyPart } from "./discord_reply.ts";
import type { openProjectAgent, ProjectSnapshot } from "./project_agent.ts";
import type { ProjectChannel } from "./project_channels.ts";

type QuestionMessage = ReplyMessage & { guildId: string | null };
type QuestionChannel = { threadParentId?: string | null; sendTyping(): Promise<unknown>; sendPart: SendReplyPart };
type MentionOptions = {
  guildId: string;
  subscriptions: ReadonlyMap<string, Pick<ProjectChannel, "repos" | "askScope">>;
  shutdown: AbortSignal;
  fetchActivity(repos: readonly string[], signal: AbortSignal, limit: number): Promise<ProjectSnapshot>;
  ask: Awaited<ReturnType<typeof openProjectAgent>>["ask"];
  onError(error: unknown): void;
};

export function createMentionHandler(
  { guildId, subscriptions, shutdown, fetchActivity, fetchMessage, ask, onError }: MentionOptions & { fetchMessage: FetchMessage },
) {
  const pending = new Set<string>();
  return async (message: QuestionMessage, botId: string, channel: QuestionChannel) => {
    if (shutdown.aborted || message.guildId !== guildId || message.system || message.webhookId || message.author.bot || message.author.id === botId) return;
    const subscriptionId = channel.threadParentId === undefined ? message.channelId : channel.threadParentId;
    const subscription = subscriptionId && subscriptions.get(subscriptionId);
    if (!subscription) return;

    const text = stripBotMention(message.content, botId);
    const mentioned = text !== message.content;
    if (!mentioned && !replyTargetId(message)) return;

    const pendingKey = `${message.channelId}:${message.author.id}`;
    const ownsPending = !pending.has(pendingKey);
    if (ownsPending) pending.add(pendingKey);
    let cancellation: Promise<void> | undefined;
    try {
      const deadline = AbortSignal.any([shutdown, AbortSignal.timeout(90_000)]);
      const historyDeadline = AbortSignal.any([deadline, AbortSignal.timeout(5_000)]);
      let firstReply: ReplyMessage | undefined;
      if (!mentioned) {
        firstReply = await fetchReply(message, fetchMessage, historyDeadline, new Set([message.id]));
        if (!firstReply || !isBotReplyTarget(firstReply, botId) || shutdown.aborted) return;
      }

      const question = text.trim();
      if (!question) {
        await sendDiscordReply(channel.sendPart, "请 @ Bot 或回复 Bot 的消息，并写上你的问题。", shutdown);
        return;
      }
      if (!ownsPending) {
        await sendDiscordReply(channel.sendPart, "上一条问题还在处理中，请稍后再问。", shutdown);
        return;
      }

      const sendTyping = async () => {
        try {
          await channel.sendTyping();
        } catch {
          // Typing is optional and can fail independently of the answer.
        }
      };
      const typing = setInterval(() => void sendTyping(), 8_000);
      typing.unref();
      const stopTyping = addAbortListener(deadline, () => clearInterval(typing));
      void sendTyping();
      try {
        let answer: string;
        try {
          const [snapshot, replyHistory] = await Promise.all([
            fetchActivity(subscription.repos, deadline, 30),
            readReplyHistory(message, botId, fetchMessage, historyDeadline, firstReply),
          ]);
          deadline.throwIfAborted();
          if (snapshot.repositories.every((repo) => "unavailable" in repo)) {
            answer = "暂时无法获取 GitHub 项目动态，请稍后再试。";
          } else {
            const sessionKey = `${guildId}:${pendingKey}:${subscription.askScope}:${message.id}`;
            answer = await ask({
              sessionKey, requestId: message.id, question, snapshot, replyHistory, signal: deadline,
              onCancellation: (stopped) => {
                // Keep the key occupied until Durable confirms the conversation is idle.
                const confirmed = stopped.then(() => { pending.delete(pendingKey); }, onError);
                const waitDeadline = AbortSignal.any([shutdown, AbortSignal.timeout(10_000)]);
                cancellation = untilAborted(waitDeadline, () => confirmed);
              },
            }) || "暂时无法生成回答，请稍后再试。";
          }
        } catch (error) {
          if (deadline.aborted || error instanceof ConversationBusy) {
            answer = "这次未能及时取得回答。如果 Agent 仍在处理，请稍后再试。";
          } else {
            onError(error);
            answer = "暂时无法生成回答，请稍后再试。";
          }
        }
        await sendDiscordReply(channel.sendPart, answer, shutdown);
      } finally {
        stopTyping[Symbol.dispose]();
        clearInterval(typing);
      }
    } finally {
      if (ownsPending) {
        const stopped = cancellation;
        if (stopped) await stopped;
        else pending.delete(pendingKey);
      }
    }
  };
}

export function listenForQuestions(client: Client, options: MentionOptions) {
  const handle = createMentionHandler({
    ...options,
    fetchMessage: async (channelId, messageId, signal) => {
      const channel = client.channels.cache.get(channelId);
      const cached = channel?.isTextBased() ? channel.messages.cache.get(messageId) : undefined;
      if (cached && !cached.partial) return cached;
      const message = await client.rest.get(Routes.channelMessage(channelId, messageId), { signal }) as RESTGetAPIChannelMessageResult;
      const reference = message.message_reference;
      return {
        id: message.id,
        channelId: message.channel_id,
        author: message.author,
        content: message.content,
        system: !Constants.NonSystemMessageTypes.some((type) => type === message.type),
        webhookId: message.webhook_id ?? null,
        type: message.type,
        reference: reference ? {
          channelId: reference.channel_id,
          guildId: reference.guild_id,
          messageId: reference.message_id,
          type: reference.type,
        } : null,
      };
    },
  });
  const running = new Set<Promise<void>>();
  client.on(Events.MessageCreate, (message) => {
    const botId = client.user?.id;
    const channel = message.channel;
    if (!botId || options.shutdown.aborted || !message.inGuild() || !channel.isSendable()) return;
    const task = handle(message, botId, {
      threadParentId: channel.isThread() ? channel.parentId : undefined,
      sendTyping: () => channel.sendTyping(),
      sendPart: ({ failIfNotExists, ...part }, previousId) => previousId
        ? channel.send({ ...part, reply: { messageReference: previousId, failIfNotExists } })
        : message.reply({ ...part, failIfNotExists }),
    }).catch(options.onError);
    running.add(task);
    void task.then(() => running.delete(task));
  });
  return () => Promise.allSettled(running);
}

type LegacyCommand = { name: string; type: ApplicationCommandType; delete(): Promise<unknown> };

export async function removeLegacyAskCommand(
  fetchCommands: () => Promise<ReadonlyMap<string, LegacyCommand>>,
  onError: (error: unknown) => void,
) {
  try {
    const existing = await fetchCommands();
    for (const command of existing.values()) {
      if (command.name === "ask" && command.type === ApplicationCommandType.ChatInput) await command.delete();
    }
  } catch (error) {
    onError(error);
  }
}

export function messageStatePath(path: string) {
  const sqliteSuffix = ".sqlite3";
  const messagesSuffix = `.messages${sqliteSuffix}`;
  if (path.endsWith(messagesSuffix)) return path;
  const base = path.endsWith(sqliteSuffix) ? path.slice(0, -sqliteSuffix.length) : path;
  return `${base}${messagesSuffix}`;
}
