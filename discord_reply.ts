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

type CodeFence = { marker: string; opener: string };

function isClosingFence(open: CodeFence, marker: string, rest: string) {
  return marker[0] === open.marker[0] && marker.length >= open.marker.length && !rest.trim();
}

function codeFenceBoundaries(content: string, limit: number) {
  // Standalone fences support up to three leading spaces. List-item fences are outside this grammar.
  const boundaries: { start: number; end: number; lineEnd: number; open?: CodeFence }[] = [];
  let open: CodeFence | undefined;
  for (const match of content.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
    const [line, marker, rest] = match;
    const start = match.index;
    const lineEnd = start + line.length;
    if (open) {
      if (!isClosingFence(open, marker, rest)) continue;
      const markerLength = line.indexOf(marker) + marker.length;
      if (open.opener.length + markerLength > limit) continue;
      boundaries.push({ start, end: start + markerLength, lineEnd });
      open = undefined;
    } else {
      const opener = line.endsWith("\n") ? line : `${line}\n`;
      // A fence that cannot fit around any payload cannot be reproduced in a Discord message.
      if (opener.length + marker.length + 3 > limit) continue;
      open = { opener, marker };
      boundaries.push({ start, end: lineEnd, lineEnd, open });
    }
  }
  return boundaries;
}

function safeSplitPoint(content: string, end: number) {
  const before = content.charCodeAt(end - 1);
  const after = content.charCodeAt(end);
  const splitsCrLf = before === 0x0d && after === 0x0a;
  const splitsSurrogatePair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsCrLf || splitsSurrogatePair ? end - 1 : end;
}

function keepLiteralFenceWithCode(content: string, start: number, end: number, fence: CodeFence) {
  if (content[end - 1] === "\n") return end;
  const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(content.slice(end));
  if (!match || !isClosingFence(fence, match[1], match[2])) return end;

  const lineStart = content.lastIndexOf("\n", end - 1) + 1;
  let beforeMarker = end;
  let spaces = match[0].indexOf(match[1]);
  let withIndent = end;
  while (beforeMarker > Math.max(start, lineStart)) {
    const previous = content[beforeMarker - 1];
    if (previous === " ") {
      if (++spaces === 4 && beforeMarker - 1 > start) withIndent = beforeMarker - 1;
    } else if (previous === fence.marker[0]) {
      spaces = 0;
    } else break;
    beforeMarker--;
  }
  const withLeadingCode = safeSplitPoint(content, beforeMarker - 1);
  if (withLeadingCode > start && withLeadingCode >= lineStart) return withLeadingCode;
  // Preserve enough indentation if this part already starts at the previous newline.
  return lineStart > start ? lineStart : withIndent;
}

export function splitDiscordReply(content: string): string[] {
  const limit = 1900;
  if (content.length <= limit) return content ? [content] : [];
  const parts: string[] = [];
  const fences = codeFenceBoundaries(content, limit);
  const closing = (end: number, fence: CodeFence) => `${content[end - 1] === "\n" ? "" : "\n"}${fence.marker}`;
  let fenceIndex = 0;
  function cutAt(candidate: number) {
    const end = safeSplitPoint(content, candidate);
    let index = fenceIndex;
    while (index < fences.length && fences[index].end <= end) index++;
    const next = fences[index];
    return { index, end: next && next.start < end ? next.start : end, open: fences[index - 1]?.open };
  }

  let start = 0;
  while (start < content.length) {
    const inherited = fences[fenceIndex - 1]?.open;
    const prefix = inherited?.opener ?? "";
    const hardEnd = start + limit - prefix.length;
    const finalSuffix = inherited && fences.at(-1)?.open === inherited ? closing(content.length, inherited) : "";
    if (content.length + finalSuffix.length <= hardEnd) {
      const part = prefix + content.slice(start) + finalSuffix;
      if (part.trim()) parts.push(part);
      break;
    }

    const maxEnd = Math.min(content.length, hardEnd);
    const midpoint = start + Math.floor((maxEnd - start) / 2);
    const paragraph = Math.max(content.lastIndexOf("\n\n", maxEnd - 2) + 2, content.lastIndexOf("\r\n\r\n", maxEnd - 4) + 4);
    const line = content.lastIndexOf("\n", maxEnd - 1) + 1;
    let cut = cutAt(paragraph >= midpoint ? paragraph : line >= midpoint ? line : maxEnd);
    const next = fences[cut.index];
    // Keep the closing marker with its code, even when the following newline will need its own part.
    if (cut.open && next && next.end <= hardEnd) cut = cutAt(next.lineEnd <= hardEnd ? next.lineEnd : next.end);
    while (cut.open) {
      const fitsClosing = cut.end + closing(cut.end, cut.open).length <= hardEnd;
      const end = fitsClosing
        ? keepLiteralFenceWithCode(content, start, cut.end, cut.open)
        : hardEnd - cut.open.marker.length - 1;
      if (end === cut.end) break;
      cut = cutAt(end);
    }

    const part = prefix + content.slice(start, cut.end) + (cut.open ? closing(cut.end, cut.open) : "");
    if (part.trim()) parts.push(part);
    fenceIndex = cut.index;
    start = cut.end;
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
