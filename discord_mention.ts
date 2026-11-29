import { addAbortListener } from "node:events";
import { ConversationBusy } from "@earendil-works/pi-durable";
import { ApplicationCommandType, ChannelType, Constants, Events, MessageReferenceType, MessageType, PermissionFlagsBits, Routes, type Client, type RESTGetAPIChannelMessageResult } from "discord.js";
import { clarifyNewIssue, feedbackAmendmentIntent, feedbackNewIssueIntent, feedbackOmissionIntent, type createFeedbackReporter, type FeedbackDiagnostic } from "./bot_feedback.ts";
import { feedbackMessage, fetchReply, isBotReplyTarget, readReplyHistory, replyTargetId, sendDiscordReply, stripBotMention, untilAborted, type FeedbackMessage, type FetchMessage, type ReplyMessage, type SendReplyPart } from "./discord_reply.ts";
import { feedbackReceipt, isReleaseBroadcast } from "./feedback_context.ts";
import type { openProjectAgent, ProjectSnapshot } from "./project_agent.ts";
import type { ProjectChannel } from "./project_channels.ts";

type QuestionMessage = ReplyMessage & {
  author: { username?: string };
  guildId: string | null;
  mentions?: { users: { has(id: string): boolean } };
};
type QuestionChannel = {
  name?: string;
  threadParentId?: string | null;
  threadParentName?: string;
  privateSource?: boolean;
  sendTyping(): Promise<unknown>;
  sendPart: SendReplyPart;
};
type FeedbackReporter = ReturnType<typeof createFeedbackReporter>;
type FeedbackReply = Exclude<ReturnType<FeedbackReporter["replay"]>, false | undefined>;
type MentionOptions = {
  guildId: string;
  subscriptions: ReadonlyMap<string, Pick<ProjectChannel, "repos" | "askScope">>;
  askChannels: ReadonlySet<string>;
  shutdown: AbortSignal;
  fetchActivity(repos: readonly string[], signal: AbortSignal, limit: number): Promise<ProjectSnapshot>;
  ask: Awaited<ReturnType<typeof openProjectAgent>>["ask"];
  feedback?: ((...args: Parameters<FeedbackReporter>) => ReturnType<FeedbackReporter>) & Partial<Pick<FeedbackReporter, "replay">>;
  onFeedbackDiagnostic?(requestId: string, ...details: Parameters<FeedbackDiagnostic>): void;
  onError(error: unknown): void;
};

async function confirmCancellation(stop: () => Promise<void>, shutdown: AbortSignal, onError: MentionOptions["onError"]) {
  const deadline = AbortSignal.any([shutdown, AbortSignal.timeout(300_000)]);
  for (let backoff = 1_000; ; backoff = Math.min(backoff * 2, 30_000)) {
    // Request cancellation once even on shutdown, while the storage may still be open.
    const attempt = Promise.resolve().then(stop).then(() => true, () => false);
    if (await untilAborted(deadline, () => attempt)) return;
    if (deadline.aborted) break;
    const retry = AbortSignal.any([deadline, AbortSignal.timeout(backoff)]);
    await new Promise<void>((resolve) => { addAbortListener(retry, () => resolve()); });
    if (deadline.aborted) break;
  }
  if (!shutdown.aborted) {
    onError(new DOMException("Pi Durable 会话在 5 分钟内未确认空闲", "QuestionCancellationTimeout"));
  }
}

type PendingQuestion = { verification?: Promise<boolean> };
async function sendFeedbackReply(channel: QuestionChannel, result: FeedbackReply, signal: AbortSignal) {
  const receiptId = await sendDiscordReply(channel.sendPart, result.content, signal, result.nonce);
  if (receiptId) result.saveReceipt(receiptId);
}

export function createMentionHandler(
  { guildId, subscriptions, askChannels, shutdown, fetchActivity, fetchMessage, findCachedMessage, ask, feedback, onFeedbackDiagnostic, onError }:
    MentionOptions & { fetchMessage: FetchMessage; findCachedMessage?: (channelId: string, messageId: string) => ReplyMessage | undefined },
) {
  const pending = new Map<string, PendingQuestion>();
  const feedbackMessages = new Set<string>();
  return async (message: QuestionMessage, botId: string, channel: QuestionChannel) => {
    if (shutdown.aborted || message.guildId !== guildId || message.system || message.webhookId || message.author.bot || message.author.id === botId) return;
    const channelId = channel.threadParentId === undefined ? message.channelId : channel.threadParentId;
    if (!channelId) return;
    const subscription = subscriptions.get(channelId);
    if (!subscription && !askChannels.has(channelId)) return;
    if (feedbackMessages.has(message.id)) return;
    const replay = feedback?.replay?.(message);
    if (replay !== undefined) {
      if (!replay) return;
      feedbackMessages.add(message.id);
      try {
        await sendFeedbackReply(channel, replay, shutdown);
      } finally {
        feedbackMessages.delete(message.id);
      }
      return;
    }

    const text = stripBotMention(message.content, botId);
    const mentioned = text !== message.content;
    const referenceId = replyTargetId(message);
    if (!mentioned && (!referenceId || referenceId === message.id)) return;

    const question = text.trim();
    const reportFeedback: FeedbackDiagnostic | undefined = onFeedbackDiagnostic && ((...details) => onFeedbackDiagnostic(message.id, ...details));
    let feedbackInput: FeedbackMessage | undefined;
    const input = feedbackMessage(message.content, botId, !mentioned);
    const issueIntent = typeof input === "string" ? undefined : feedbackNewIssueIntent(input);
    const newIssue = issueIntent === "create";
    if (mentioned) {
      if (!feedback) reportFeedback?.("disabled");
      else if (!message.mentions?.users.has(botId)) reportFeedback?.("gateway_mention_missing");
      else if (message.reference?.type === MessageReferenceType.Forward) reportFeedback?.("forwarded");
      else if (typeof input === "string") reportFeedback?.(input);
      else if (issueIntent !== "question") feedbackInput = input;
    } else if (feedback && referenceId && typeof input !== "string" && issueIntent !== "question") {
      feedbackInput = input;
    }
    const amendment = Boolean(!newIssue && referenceId && feedbackInput && feedbackAmendmentIntent(feedbackInput));
    const announcementRepos = (channel.threadParentId === undefined && subscription?.repos) || [];
    const releaseReply = Boolean(announcementRepos.length && referenceId && feedbackInput && (mentioned || feedbackOmissionIntent(feedbackInput)));
    if (!subscription && !mentioned && !amendment && !newIssue) return;
    let firstReply = referenceId ? findCachedMessage?.(message.channelId, referenceId) : undefined;
    if (firstReply && (firstReply.id !== referenceId || firstReply.channelId !== message.channelId)) firstReply = undefined;
    if (!mentioned && firstReply && !isBotReplyTarget(firstReply, botId)) return;
    if (feedbackInput) feedbackMessages.add(message.id);
    const pendingKey = `${message.channelId}:${message.author.id}`;
    const previous = pending.get(pendingKey);
    const needsVerification = !mentioned && !firstReply;
    const checking = needsVerification && !previous && question ? Promise.withResolvers<boolean>() : undefined;
    const slot: PendingQuestion = { verification: checking?.promise };
    if (checking) pending.set(pendingKey, slot);
    const release = () => {
      if (pending.get(pendingKey) === slot) pending.delete(pendingKey);
    };
    let cancellation: Promise<void> | undefined;
    try {
      const admissionDeadline = AbortSignal.any([shutdown, AbortSignal.timeout(5_000)]);
      if (needsVerification) {
        firstReply = await fetchReply(message, fetchMessage, admissionDeadline, new Set([message.id]));
        if (!firstReply || !isBotReplyTarget(firstReply, botId) || admissionDeadline.aborted) return;
      }

      if (!subscription && !mentioned && !newIssue && (!firstReply || !feedbackReceipt(firstReply.content))) return;

      if (!question) {
        await sendDiscordReply(channel.sendPart, subscription
          ? "请 @ Bot 或回复 Bot 的消息，并写上你的问题。"
          : "请 @ Bot 并写上你的问题。", shutdown);
        return;
      }
      let blocker = previous ?? pending.get(pendingKey);
      while (blocker && blocker !== slot && blocker.verification) {
        const verification = blocker.verification;
        if (await untilAborted(admissionDeadline, () => verification)) break;
        blocker = pending.get(pendingKey);
        // A lookup still unverified at the waiter's deadline can no longer reserve the slot.
        if (admissionDeadline.aborted && blocker?.verification) blocker = undefined;
      }
      if (shutdown.aborted) return;
      if (blocker && blocker !== slot) {
        await sendDiscordReply(channel.sendPart, "上一条问题还在处理中，请稍后再问。", shutdown);
        return;
      }
      pending.set(pendingKey, slot);
      slot.verification = undefined;
      checking?.resolve(true);

      const sendTyping = async () => {
        try {
          await channel.sendTyping();
        } catch {
          // Typing is optional and can fail independently of the answer.
        }
      };
      const typing = setInterval(() => void sendTyping(), 8_000);
      typing.unref();
      const stopTyping = addAbortListener(shutdown, () => clearInterval(typing));
      void sendTyping();
      try {
        if (newIssue && (!feedback || !feedbackInput)) {
          await sendDiscordReply(channel.sendPart, feedback ? clarifyNewIssue : "当前未启用 GitHub 反馈建单。", shutdown);
          return;
        }
        if (feedback && feedbackInput) {
          if (mentioned && !firstReply && referenceId) {
            firstReply = await fetchReply(message, fetchMessage, admissionDeadline, new Set([message.id]));
          }
          const target = firstReply && isBotReplyTarget(firstReply, botId) ? firstReply : undefined;
          const context = !newIssue && (mentioned || amendment) && target && feedbackReceipt(target.content) ? "issue_context"
            : (releaseReply || newIssue) && target && isReleaseBroadcast(target, announcementRepos) ? "release_announcement" : undefined;
          if (newIssue || context || (mentioned && (message.type !== MessageType.Reply || firstReply))) {
            const result = await feedback({
              ...feedbackInput,
              channelName: channel.name,
              threadParentName: channel.threadParentId === undefined ? undefined : channel.threadParentName ?? null,
              username: message.author.username,
              context,
              newIssue,
              discord: { message, botId, guildId, target, announcementRepos, fetchMessage, privateSource: channel.privateSource },
            }, shutdown, reportFeedback);
            if (result === false) return;
            if (typeof result === "string") {
              await sendDiscordReply(channel.sendPart, result, shutdown);
              return;
            }
            if (result) {
              await sendFeedbackReply(channel, result, shutdown);
              return;
            }
            if (shutdown.aborted) return;
            if (newIssue) {
              await sendDiscordReply(channel.sendPart, clarifyNewIssue, shutdown);
              return;
            }
          }
          if (!subscription && !mentioned) return;
        }
        const deadline = AbortSignal.any([shutdown, AbortSignal.timeout(90_000)]);
        const historyDeadline = mentioned && feedbackInput
          ? AbortSignal.any([deadline, AbortSignal.timeout(5_000)])
          : admissionDeadline;
        using stopTypingAtDeadline = addAbortListener(deadline, () => clearInterval(typing));
        let answer: string;
        try {
          const [mode, replyHistory] = await Promise.all([
            subscription
              ? fetchActivity(subscription.repos, deadline, 30).then((snapshot) => ({ mode: "repository" as const, snapshot, repos: subscription.repos }))
              : { mode: "general" as const },
            readReplyHistory(message, botId, fetchMessage, historyDeadline, firstReply),
          ]);
          deadline.throwIfAborted();
          const sessionKey = `${guildId}:${pendingKey}:${subscription?.askScope ?? "general"}:${message.id}`;
          answer = await ask({
            ...mode, sessionKey, requestId: message.id, question, replyHistory, signal: deadline,
            onCancellation: (stop) => {
              const confirmed = confirmCancellation(stop, shutdown, onError).finally(release);
              const waitDeadline = AbortSignal.any([shutdown, AbortSignal.timeout(10_000)]);
              cancellation = untilAborted(waitDeadline, () => confirmed);
            },
          }) || "暂时无法生成回答，请稍后再试。";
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
      if (feedbackInput) feedbackMessages.delete(message.id);
      if (cancellation) await cancellation;
      if (!cancellation || shutdown.aborted) release();
      checking?.resolve(false);
    }
  };
}

export function listenForQuestions(client: Client, options: MentionOptions) {
  function findCachedMessage(channelId: string, messageId: string) {
    const channel = client.channels.cache.get(channelId);
    const cached = channel?.isTextBased() ? channel.messages.cache.get(messageId) : undefined;
    if (cached && !cached.partial) return cached;
  }
  const handle = createMentionHandler({
    ...options,
    findCachedMessage,
    fetchMessage: async (channelId, messageId, signal) => {
      const cached = findCachedMessage(channelId, messageId);
      if (cached) return cached;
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
    if (!botId || options.shutdown.aborted || !message.inGuild()) return;
    const channel = message.channel;
    if (!channel.isSendable()) return;
    const thread = channel.isThread() ? channel : undefined;
    const everyone = message.guild.roles.everyone;
    const permissions = everyone && channel.permissionsFor(everyone, false);
    const permissionChannel = channel.isThread() ? channel.parent : channel;
    const restricted = permissions ? !permissions.has(PermissionFlagsBits.ViewChannel, false)
      : permissionChannel?.permissionOverwrites.cache.get(message.guildId)?.deny.has(PermissionFlagsBits.ViewChannel, false) === true;
    const task = handle(message, botId, {
      name: channel.name,
      threadParentId: thread?.parentId,
      threadParentName: thread?.parent?.name,
      privateSource: channel.type === ChannelType.PrivateThread || restricted,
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
  if (path === ":memory:" || path.endsWith(messagesSuffix)) return path;
  const base = path.endsWith(sqliteSuffix) ? path.slice(0, -sqliteSuffix.length) : path;
  return `${base}${messagesSuffix}`;
}
