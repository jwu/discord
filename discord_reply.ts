import { addAbortListener } from "node:events";
import { MessageReferenceType, MessageType, type MessageReference, type MessageReplyOptions } from "discord.js";
import type { ReplyHistoryEntry } from "./project_agent.ts";

export type ReplyMessage = {
  id: string;
  channelId: string;
  author: { id: string; bot?: boolean };
  content: string;
  system: boolean;
  webhookId: string | null;
  type: MessageType;
  reference: (Omit<MessageReference, "type"> & { type?: MessageReferenceType }) | null;
};

export type FetchMessage = (channelId: string, messageId: string, signal: AbortSignal) => Promise<ReplyMessage | undefined>;

export function stripBotMention(content: string, botId: string) {
  return content.replaceAll(`<@${botId}>`, "").replaceAll(`<@!${botId}>`, "");
}

export function isBotReplyTarget(message: ReplyMessage, botId: string) {
  return !message.system && !message.webhookId && message.author.id === botId;
}

export async function fetchReply(
  message: ReplyMessage,
  fetchMessage: FetchMessage,
  signal: AbortSignal,
  visited: ReadonlySet<string>,
) {
  const reference = message.reference;
  if (message.type !== MessageType.Reply || reference?.type === MessageReferenceType.Forward) return;
  const id = reference?.messageId;
  if (!id || reference.channelId !== message.channelId || visited.has(id) || signal.aborted) return;

  // Discord REST requests can remain queued while waiting on a rate limit.
  const aborted = Promise.withResolvers<undefined>();
  const listener = addAbortListener(signal, () => aborted.resolve(undefined));
  try {
    const target = await Promise.race([aborted.promise, fetchMessage(message.channelId, id, signal)]);
    if (target?.id === id && target.channelId === message.channelId) return target;
  } catch {
    // Deleted or inaccessible messages end the chain at the last available reply.
  } finally {
    listener[Symbol.dispose]();
  }
}

export async function readReplyHistory(
  message: ReplyMessage,
  botId: string,
  fetchMessage: FetchMessage,
  signal: AbortSignal,
  firstReply?: ReplyMessage,
): Promise<ReplyHistoryEntry[]> {
  const history: ReplyHistoryEntry[] = [];
  const visited = new Set([message.id]);
  let current = message;
  let remaining = 6000;
  for (let hop = 0; hop < 8 && remaining > 0; hop++) {
    const target = (hop === 0 ? firstReply : undefined) ?? await fetchReply(current, fetchMessage, signal, visited);
    if (!target) break;
    visited.add(target.id);
    current = target;
    const fromBot = isBotReplyTarget(target, botId);
    if (target.system || target.webhookId || (target.author.bot && !fromBot)) continue;

    const text = stripBotMention(target.content, botId);
    const content = text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/u, "");
    history.push({ authorType: fromBot ? "bot" : "user", authorId: target.author.id, messageId: target.id, content });
    if (text.length >= remaining) break;
    remaining -= content.length;
  }
  return history.reverse();
}

export function splitDiscordReply(content: string): string[] {
  const limit = 1900;
  const parts: string[] = [];
  const fences = content.matchAll(/(?<![\\`])```(?!`)/g);
  let nextFence = fences.next().value;
  let openFence: string | undefined;
  let start = 0;
  while (start < content.length) {
    const prefix = openFence === undefined ? "" : `${openFence}\n`;
    if (content.length - start <= limit - prefix.length) {
      const part = prefix + content.slice(start);
      if (part.trim()) parts.push(part);
      break;
    }

    // Leave room for a closing fence and prefer nearby paragraph or line breaks.
    let end = start + limit - prefix.length - 4;
    const midpoint = start + Math.floor((end - start) / 2);
    const paragraph = Math.max(content.lastIndexOf("\n\n", end - 2) + 2, content.lastIndexOf("\r\n\r\n", end - 4) + 4);
    const line = content.lastIndexOf("\n", end - 1) + 1;
    if (paragraph >= midpoint) end = paragraph;
    else if (line >= midpoint) end = line;
    const lastUnit = content.charCodeAt(end - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;

    while (nextFence && nextFence.index < end) {
      const markerEnd = nextFence.index + nextFence[0].length;
      const header = openFence === undefined
        ? /^[ \t]*([\w+.#-]*)[ \t]*\r?\n/.exec(content.slice(markerEnd, markerEnd + 102))
        : null;
      if (markerEnd + (header?.[0].length ?? 0) > end) {
        end = nextFence.index;
        break;
      }
      openFence = openFence === undefined ? `\`\`\`${header?.[1] ?? ""}` : undefined;
      nextFence = fences.next().value;
    }
    const suffix = openFence === undefined ? "" : `${content[end - 1] === "\n" ? "" : "\n"}\`\`\``;
    const part = prefix + content.slice(start, end) + suffix;
    if (part.trim()) parts.push(part);
    start = end;
  }
  return parts;
}

export type SendReplyPart = (options: MessageReplyOptions, previousId?: string) => Promise<{ id: string }>;

export async function sendDiscordReply(sendPart: SendReplyPart, content: string, signal: AbortSignal) {
  let previousId: string | undefined;
  for (const part of splitDiscordReply(content)) {
    if (signal.aborted) return;
    const sent = await sendPart({ content: part, allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: false }, previousId);
    previousId = sent.id;
  }
}
