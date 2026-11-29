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

const inlineQuotes = /(?<!`)(?<inline>`+)(?!`)[^\r\n]*?(?<!`)\k<inline>(?!`)|“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]+"|(?<!\p{L})'[^']+'(?!\p{L})/gu;

export function maskInlineQuotes(content: string) {
  return content.replace(inlineQuotes, (quote) => " ".repeat(quote.length));
}

export type FeedbackMessage = { original: string; excerpts: readonly string[] };

export function feedbackMessage(content: string, botId: string, addressedByReply = false): FeedbackMessage | "no_authored_mention" | "no_authored_excerpt" {
  const mention = new RegExp(`<@!?${botId}>`, "g");
  const excerpts: string[] = [];
  let mentioned = false;
  function addBlock(block: string) {
    const quotes = Array.from(block.matchAll(inlineQuotes));
    function addExcerpt(start: number, end: number) {
      const excerpt = block.slice(start, end).trim();
      if (/[\p{L}\p{N}]/u.test(maskInlineQuotes(excerpt))) excerpts.push(excerpt);
    }

    let start = 0;
    for (const match of block.matchAll(mention)) {
      if (match.index < start) continue;
      const quoted = quotes.find(({ index, 0: quote }) => index <= match.index && match.index < index + quote.length);
      const escapes = /\\+$/.exec(block.slice(0, match.index))?.[0].length ?? 0;
      const escaped = escapes % 2 === 1;
      const end = quoted?.index ?? (escaped ? match.index - 1 : match.index);
      addExcerpt(start, end);
      start = quoted ? quoted.index + quoted[0].length : match.index + match[0].length;
      mentioned ||= !quoted && !escaped;
    }
    addExcerpt(start, block.length);
  }

  const blockQuotes = /^ {0,3}>>>[ \t][\s\S]*|^ {0,3}>[ \t][^\r\n]*/gm;
  const fencedCode = /^ {0,3}(?<fence>(?<marker>[`~])\k<marker>{2,})[^\r\n]*\r?\n[\s\S]*?(?:^ {0,3}\k<fence>\k<marker>*[ \t]*(?=\r?$)|(?![\s\S]))/gm;
  const excluded = new RegExp(`${blockQuotes.source}|${fencedCode.source}`, "gm");
  let start = 0;
  for (const match of content.matchAll(excluded)) {
    addBlock(content.slice(start, match.index));
    start = match.index + match[0].length;
  }
  addBlock(content.slice(start));
  if (!mentioned && !addressedByReply) return "no_authored_mention";
  if (!excerpts.length) return "no_authored_excerpt";
  return { original: content.replace(mention, " "), excerpts };
}

export function isAuthoredFeedbackExcerpt(excerpt: string, candidate: string) {
  const authored = maskInlineQuotes(excerpt);
  for (let start = excerpt.indexOf(candidate); start >= 0; start = excerpt.indexOf(candidate, start + 1)) {
    if (/[\p{L}\p{N}]/u.test(authored.slice(start, start + candidate.length))) return true;
  }
  return false;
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

const replyHistoryHops = 8;
const replyHistoryLimit = 6000;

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
  let remaining = replyHistoryLimit;
  for (let hop = 0; hop < replyHistoryHops && remaining > 0; hop++) {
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

export async function readFeedbackReply(
  message: ReplyMessage,
  botId: string,
  firstReply: ReplyMessage,
  fetchMessage: FetchMessage,
  signal: AbortSignal,
  isReceipt: (content: string) => unknown,
) {
  if (firstReply.id !== replyTargetId(message) || firstReply.channelId !== message.channelId || !isBotReplyTarget(firstReply, botId)) return;
  const visited = new Set([message.id]);
  let current = message;
  let remaining = replyHistoryLimit;
  for (let hop = 0; hop < replyHistoryHops && remaining > 0 && !signal.aborted; hop++) {
    const target = hop === 0 ? firstReply : await fetchReply(current, fetchMessage, signal, visited);
    if (!target || target.system || target.webhookId || visited.has(target.id) || target.content.length > remaining) return;
    if (!isBotReplyTarget(target, botId)) {
      if (!target.author.bot && target.author.id === message.author.id && target.reference?.type !== MessageReferenceType.Forward) return target;
      return;
    }
    // A receipt links to a different submission, even if it had the same author.
    if (isReceipt(target.content)) return;
    remaining -= target.content.length;
    visited.add(target.id);
    current = target;
  }
}

const discordReplyLimit = 1900;
const discordReplyMaxParts = 8;
const omissionNotice = "（回答过长，剩余内容已省略）";
const fenceLineStart = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/;

type CodeFence = { marker: string; opener: string };
type ReplyPart = { prefix: string; source: string; suffix: string };

function isClosingFence(open: CodeFence, marker: string, rest: string) {
  return marker[0] === open.marker[0] && marker.length >= open.marker.length && !rest.trim();
}

export function codeFenceBoundaries(content: string) {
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
      if (open.opener.length + markerLength > discordReplyLimit) continue;
      boundaries.push({ start, end: start + markerLength, lineEnd });
      open = undefined;
    } else {
      const opener = line.endsWith("\n") ? line : `${line}\n`;
      // A fence that cannot fit around any payload cannot be reproduced in a Discord message.
      if (opener.length + marker.length + 3 > discordReplyLimit) continue;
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

function keepFenceContext(content: string, start: number, end: number, open?: CodeFence) {
  if (content[end - 1] === "\n" || end === content.length) return end;
  const lineStart = content.lastIndexOf("\n", end - 1) + 1;
  const newline = content.indexOf("\n", end);
  const lineEnd = newline === -1 ? content.length : newline + 1;
  const fragmentStart = Math.max(start, lineStart);
  function beforeFalseFence(position: number) {
    const left = open && fenceLineStart.exec(content.slice(fragmentStart, position));
    if (left && isClosingFence(open, left[1], left[2])) {
      // Every cut after the minimum marker width still closes until the next code character.
      return fragmentStart + left[0].indexOf(left[1]) + open.marker.length - 1;
    }
    const right = fenceLineStart.exec(content.slice(position, lineEnd));
    if (!right || (open && !isClosingFence(open, right[1], right[2]))) return position;
    if (content[position] === right[1][0]) {
      while (position > fragmentStart && content[position - 1] === right[1][0]) position--;
    }
    return position - 1;
  }

  const earlier = beforeFalseFence(end);
  if (earlier === end) return end;
  const wrappers = open ? open.opener.length + open.marker.length + (newline === -1 ? 1 : 0) : 0;
  const canCutBeforeLine = lineStart > start && (open || content.slice(start, lineStart).trim());
  if (canCutBeforeLine && lineEnd - lineStart + wrappers <= discordReplyLimit) return lineStart;

  // A long line may need several parts. Neither fragment may acquire fence syntax at the cut.
  let candidate = safeSplitPoint(content, earlier);
  while (candidate > fragmentStart) {
    const previous = beforeFalseFence(candidate);
    if (previous === candidate) return candidate;
    candidate = safeSplitPoint(content, previous);
  }
  return canCutBeforeLine ? lineStart : end;
}

function continuedLineLimit(content: string, start: number, open?: CodeFence) {
  if (start === 0 || content[start - 1] === "\n") return content.length;
  const match = fenceLineStart.exec(content.slice(start));
  if (!match || (open && !isClosingFence(open, match[1], match[2]))) return content.length;
  // An overlong run can require several cuts before its remaining suffix stops looking like a fence.
  return start + match[0].indexOf(match[1]) + (open?.marker.length ?? 3) - 1;
}

function* fencedReplyParts(content: string, maxParts: number, lastPartReserve = 0): Generator<ReplyPart> {
  if (content.length <= discordReplyLimit) {
    if (content.trim()) yield { prefix: "", source: content, suffix: "" };
    return;
  }
  const fences = codeFenceBoundaries(content);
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
  let count = 0;
  while (start < content.length && count < maxParts) {
    const inherited = fences[fenceIndex - 1]?.open;
    const prefix = inherited?.opener ?? "";
    const reserve = count === maxParts - 1 ? lastPartReserve : 0;
    const hardEnd = start + discordReplyLimit - prefix.length - reserve;
    const maxEnd = Math.min(hardEnd, continuedLineLimit(content, start, inherited));
    const finalSuffix = inherited && fences.at(-1)?.open === inherited ? closing(content.length, inherited) : "";
    if (content.length <= maxEnd && content.length + finalSuffix.length <= hardEnd) {
      const source = content.slice(start);
      if (prefix || source.trim()) yield { prefix, source, suffix: finalSuffix };
      break;
    }

    const midpoint = start + Math.floor((maxEnd - start) / 2);
    const paragraph = Math.max(content.lastIndexOf("\n\n", maxEnd - 2) + 2, content.lastIndexOf("\r\n\r\n", maxEnd - 4) + 4);
    const line = content.lastIndexOf("\n", maxEnd - 1) + 1;
    let cut = cutAt(paragraph >= midpoint ? paragraph : line >= midpoint ? line : maxEnd);
    if (!prefix && !cut.open && !content.slice(start, cut.end).trim()) cut = cutAt(maxEnd);
    const next = fences[cut.index];
    // Keep the closing marker with its code, even when the following newline will need its own part.
    if (cut.open && next && next.end <= maxEnd) cut = cutAt(next.lineEnd <= maxEnd ? next.lineEnd : next.end);
    while (cut.end > start) {
      const end = cut.open && cut.end + closing(cut.end, cut.open).length > hardEnd
        ? hardEnd - cut.open.marker.length - 1
        : keepFenceContext(content, start, cut.end, cut.open);
      if (end === cut.end) break;
      cut = cutAt(end);
    }

    if (cut.end <= start) return;
    const source = content.slice(start, cut.end);
    const suffix = cut.open ? closing(cut.end, cut.open) : "";
    if (!prefix && !suffix && !source.trim()) return;
    yield { prefix, source, suffix };
    count++;
    fenceIndex = cut.index;
    start = cut.end;
  }
}

function plainReplyParts(content: string) {
  const parts: ReplyPart[] = [];
  let start = 0;
  while (start < content.length) {
    if (parts.length === discordReplyMaxParts) return;
    let end = safeSplitPoint(content, Math.min(start + discordReplyLimit, content.length));
    let source = content.slice(start, end);
    const text = source.trimEnd();
    if (!text) return;
    const nextEnd = safeSplitPoint(content, Math.min(end + discordReplyLimit, content.length));
    if (end < content.length && !content.slice(end, nextEnd).trim()) {
      // Leave a character for the next part to carry the following whitespace with it.
      const earlier = safeSplitPoint(content, start + text.length - 1);
      const head = content.slice(start, earlier);
      if (head.trim()) {
        end = earlier;
        source = head;
      }
    }
    parts.push({ prefix: "", source, suffix: "" });
    start = end;
  }
  return parts;
}

export function discordReplyParts(content: string) {
  const parts = Array.from(fencedReplyParts(content, discordReplyMaxParts + 1));
  const covered = parts.reduce((length, part) => length + part.source.length, 0);
  if (parts.length <= discordReplyMaxParts && covered === content.length) return parts;

  if (content.length <= discordReplyMaxParts * discordReplyLimit) {
    const plain = plainReplyParts(content);
    if (plain) {
      console.debug("Discord reply cannot fit in sendable parts with code fence preservation. Splitting as plain text.");
      return plain;
    }
  }

  const truncated = Array.from(fencedReplyParts(content, discordReplyMaxParts, omissionNotice.length + 1));
  const last = truncated.at(-1);
  if (last) {
    const separator = (last.suffix || last.source).endsWith("\n") ? "" : "\n";
    const notice = separator + omissionNotice;
    if (last.prefix.length + last.source.length + last.suffix.length + notice.length <= discordReplyLimit) {
      last.suffix += notice;
      return truncated;
    }
  }
  truncated.push({ prefix: "", source: "", suffix: omissionNotice });
  return truncated;
}

export function splitDiscordReply(content: string): string[] {
  return Array.from(discordReplyParts(content), ({ prefix, source, suffix }) => prefix + source + suffix);
}

export type SendReplyPart = (options: MessageReplyOptions, previousId?: string) => Promise<{ id: string }>;

export async function sendDiscordReply(sendPart: SendReplyPart, content: string, signal: AbortSignal, noncePrefix?: string) {
  let firstId: string | undefined;
  let previousId: string | undefined;
  let index = 0;
  for (const part of splitDiscordReply(content)) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const sent = await untilAborted(deadline, () => sendPart({
      content: part, allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: false,
      ...(noncePrefix ? { nonce: `${noncePrefix}-${index++}`, enforceNonce: true } : {}),
    }, previousId));
    if (signal.aborted) return;
    deadline.throwIfAborted();
    previousId = sent?.id;
    firstId ??= previousId;
  }
  return firstId;
}
