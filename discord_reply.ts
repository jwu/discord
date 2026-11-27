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

export function replyTargetId(message: ReplyMessage) {
  const reference = message.reference;
  if (message.type === MessageType.Reply && reference?.channelId === message.channelId && reference.type !== MessageReferenceType.Forward) {
    return reference.messageId;
  }
}

// Discord REST requests can remain queued while waiting on a rate limit.
export async function untilAborted<T>(signal: AbortSignal, start: () => Promise<T>) {
  if (signal.aborted) return;
  const aborted = Promise.withResolvers<undefined>();
  const listener = addAbortListener(signal, () => aborted.resolve(undefined));
  try {
    return await Promise.race([aborted.promise, start()]);
  } finally {
    listener[Symbol.dispose]();
  }
}

export async function fetchReply(
  message: ReplyMessage,
  fetchMessage: FetchMessage,
  signal: AbortSignal,
  visited: ReadonlySet<string>,
) {
  const id = replyTargetId(message);
  if (!id || visited.has(id)) return;
  try {
    const target = await untilAborted(signal, () => fetchMessage(message.channelId, id, signal));
    if (target?.id === id && target.channelId === message.channelId) return target;
  } catch {
    // Deleted or inaccessible messages end the chain at the last available reply.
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
  const marker = "```";
  const fences = Array.from(content.matchAll(/(?<![\\`])```(?!`)/g), (match, index) => {
    const end = match.index + marker.length;
    if (index % 2) return { start: match.index, end, reopen: undefined };
    const header = /^[ \t]*([\w+.#-]*)[ \t]*\r?\n/.exec(content.slice(end, end + 102));
    return { start: match.index, end: end + (header?.[0].length ?? 0), reopen: `${marker}${header?.[1] ?? ""}\n` };
  });
  const closeFence = (end: number) => content[end - 1] === "\n" ? marker : `\n${marker}`;
  const finalSuffix = fences.at(-1)?.reopen ? closeFence(content.length) : "";
  let fenceIndex = 0;
  let prefix = "";
  let start = 0;
  while (start < content.length) {
    const hardEnd = start + limit - prefix.length;
    if (content.length + finalSuffix.length <= hardEnd) {
      const part = prefix + content.slice(start) + finalSuffix;
      if (part.trim()) parts.push(part);
      break;
    }

    // Reserve room for a synthetic closing fence if the cut lands inside a block.
    let end = Math.min(content.length, hardEnd - 4);
    const midpoint = start + Math.floor((end - start) / 2);
    const paragraph = Math.max(content.lastIndexOf("\n\n", end - 2) + 2, content.lastIndexOf("\r\n\r\n", end - 4) + 4);
    const line = content.lastIndexOf("\n", end - 1) + 1;
    if (paragraph >= midpoint) end = paragraph;
    else if (line >= midpoint) end = line;

    while (fenceIndex < fences.length && fences[fenceIndex].end <= end) fenceIndex++;
    let reopen = fences[fenceIndex - 1]?.reopen;
    const next = fences[fenceIndex];
    if (reopen && next && next.end <= hardEnd) {
      // Use the original closing fence if it fits, avoiding a reopened empty block.
      end = next.end;
      if (content[end] === "\n" && end < hardEnd) end++;
      else if (content.startsWith("\r\n", end) && end + 2 <= hardEnd) end += 2;
      reopen = undefined;
      fenceIndex++;
    } else if (next && next.start < end) {
      end = next.start;
    }
    const lastUnit = content.charCodeAt(end - 1);
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end--;

    const part = prefix + content.slice(start, end) + (reopen ? closeFence(end) : "");
    if (part.trim()) parts.push(part);
    prefix = reopen ?? "";
    start = end;
  }
  return parts;
}

export type SendReplyPart = (options: MessageReplyOptions, previousId?: string) => Promise<{ id: string }>;

export async function sendDiscordReply(sendPart: SendReplyPart, content: string, signal: AbortSignal) {
  let previousId: string | undefined;
  for (const part of splitDiscordReply(content)) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const sent = await untilAborted(deadline, () => sendPart({
      content: part, allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: false,
    }, previousId));
    if (signal.aborted) return;
    deadline.throwIfAborted();
    previousId = sent?.id;
  }
}
