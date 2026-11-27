import assert from "node:assert/strict";
import test from "node:test";
import { MessageType } from "discord.js";
import { readReplyHistory, splitDiscordReply, type FetchMessage, type ReplyMessage } from "./discord_reply.ts";

function message(id: string, previous?: string, fields: Partial<ReplyMessage> = {}): ReplyMessage {
  return {
    id, channelId: "channel", author: { id: "user" }, content: `content of ${id}`,
    system: false, webhookId: null, type: previous ? MessageType.Reply : MessageType.Default,
    reference: previous ? { channelId: "channel", guildId: "guild", messageId: previous } : null,
    ...fields,
  };
}

async function history(start: ReplyMessage, entries: ReplyMessage[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const requested: string[] = [];
  const records = await readReplyHistory(start, "bot", async (channelId, id) => {
    assert.equal(channelId, start.channelId);
    requested.push(id);
    return byId.get(id);
  }, new AbortController().signal);
  return { requested, records };
}

test("reads multi-hop replies oldest first with authors, message IDs, and cleaned content", async () => {
  const { requested, records } = await history(message("follow-up", "answer"), [
    message("answer", "stranger", { author: { id: "bot", bot: true } }),
    message("stranger", "question", { author: { id: "other-bot", bot: true } }),
    message("question", undefined, { content: "<@bot>ask <@someone> <@!bot>please" }),
  ]);
  assert.deepEqual(requested, ["answer", "stranger", "question"]);
  assert.deepEqual(records, [
    { authorType: "user", authorId: "user", messageId: "question", content: "ask <@someone> please" },
    { authorType: "bot", authorId: "bot", messageId: "answer", content: "content of answer" },
  ]);
});

test("retrieves at most eight ancestor messages", async () => {
  const { requested, records } = await history(message("11", "10"), Array.from({ length: 10 }, (_, i) => message(String(i + 1), String(i))));
  assert.deepEqual(requested, ["10", "9", "8", "7", "6", "5", "4", "3"]);
  assert.deepEqual(records.map(({ messageId }) => messageId), [...requested].reverse());
});

test("preserves the recent replies within the 6000-character budget and truncates an older reply safely", async () => {
  const newer = "a".repeat(3999);
  const middle = "b".repeat(2001);
  const { requested, records } = await history(message("now", "newer"), [
    message("newer", "middle", { content: newer }),
    message("middle", "older", { content: middle }),
  ]);
  assert.deepEqual(requested, ["newer", "middle"]);
  assert.deepEqual(records.map(({ content }) => content), [middle, newer]);
  const truncated = await history(message("now", "newer"), [
    message("newer", "middle", { content: `${newer}a` }),
    message("middle", "older", { content: `${"b".repeat(1999)}😀more` }),
  ]);
  assert.deepEqual(truncated.requested, ["newer", "middle"]);
  assert.deepEqual(truncated.records.map(({ content }) => content), ["b".repeat(1999), `${newer}a`]);
});

test("stops at missing or inaccessible ancestors while keeping the replies already fetched", async () => {
  const start = message("now", "available");
  const available = message("available", "deleted");
  const missing = await history(start, [available]);
  assert.deepEqual(missing.requested, ["available", "deleted"]);
  assert.deepEqual(missing.records.map(({ messageId }) => messageId), ["available"]);
  const denied = await readReplyHistory(start, "bot", async (_channelId, id) => {
    if (id === available.id) return available;
    throw new Error("Missing Access");
  }, new AbortController().signal);
  assert.deepEqual(denied, missing.records);
});

test("stops before fetching a cross-channel reference or revisiting a message", async () => {
  const crossed = await history(message("now", "near"), [
    message("near", "far", { reference: { channelId: "other-channel", guildId: "guild", messageId: "far" } }),
  ]);
  assert.deepEqual(crossed.requested, ["near"]);
  assert.deepEqual(crossed.records.map(({ messageId }) => messageId), ["near"]);
  const loop = await history(message("now", "a"), [message("a", "b"), message("b", "a")]);
  assert.deepEqual(loop.requested, ["a", "b"]);
  assert.deepEqual(loop.records.map(({ messageId }) => messageId), ["b", "a"]);
  assert.deepEqual(await history(message("now", "now"), []), { requested: [], records: [] });
});

test("the history deadline bounds even a lookup that remains queued after abort", async () => {
  const deadline = new AbortController();
  const signal = deadline.signal;
  const calls: string[] = [];
  const fetchMessage: FetchMessage = async (_channelId, id, receivedSignal) => {
    assert.equal(receivedSignal, signal);
    calls.push(id);
    if (id === "near") return message("near", "slow");
    queueMicrotask(() => deadline.abort());
    return new Promise(() => {});
  };
  const records = await readReplyHistory(message("now", "near"), "bot", fetchMessage, signal);
  assert.deepEqual(calls, ["near", "slow"]);
  assert.deepEqual(records.map(({ messageId }) => messageId), ["near"]);
});

test("splits long plain answers at paragraph or line breaks before falling back to a hard limit", () => {
  const paragraph = `${"a".repeat(1100)}\n\n`;
  const line = `${"b".repeat(600)}\n`;
  const last = "c".repeat(500);
  assert.deepEqual(splitDiscordReply(paragraph + line + last), [paragraph, line + last]);
  const longLine = `${"a".repeat(1500)}\n`;
  assert.deepEqual(splitDiscordReply(longLine + last), [longLine, last]);
  const plain = "a".repeat(5000);
  const parts = splitDiscordReply(plain);
  assert.equal(parts.length, 3);
  assert.equal(parts.join(""), plain);
  assert.ok(parts.every((part) => part.length <= 1900));
  assert.deepEqual(splitDiscordReply("a".repeat(1900)), ["a".repeat(1900)]);
});

test("does not split a surrogate pair at a hard boundary", () => {
  const text = `${"a".repeat(1899)}😀${"b".repeat(100)}`;
  const parts = splitDiscordReply(text);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((part) => part.isWellFormed() && part.length <= 1900));
  assert.ok(parts[1].startsWith("😀"));
});

test("keeps CRLF together at a hard boundary", () => {
  const before = "x".repeat(1899);
  const after = `\r\n${"y".repeat(300)}`;
  assert.deepEqual(splitDiscordReply(before + after), [before, after]);
});

test("closes and reopens a code fence with its language when a long line is split", () => {
  const code = "x".repeat(4200);
  const open = "```ts\n";
  const close = "\n```";
  const parts = splitDiscordReply(open + code + close);
  assert.equal(parts.length, 3);
  for (const part of parts) {
    assert.ok(part.startsWith(open));
    assert.ok(part.endsWith(close));
    assert.ok(part.length <= 1900);
  }
  assert.equal(parts.map((part) => part.slice(open.length, -close.length)).join(""), code);
});

test("closes the final part of a split code block with no original closing fence", () => {
  const code = "x".repeat(4200);
  const open = "```ts\n";
  const close = "\n```";
  const parts = splitDiscordReply(open + code);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((part) => part.startsWith(open) && part.endsWith(close) && part.length <= 1900));
  assert.equal(parts.map((part) => part.slice(open.length, -close.length)).join(""), code);
});

test("keeps the original closing fence in the first part when it fits", () => {
  const prose = "y".repeat(200);
  const code = `\`\`\`ts\n${"x".repeat(1889)}\n\`\`\`\n`;
  assert.deepEqual(splitDiscordReply(code + prose), [code, prose]);
  const codeWithoutNewline = `\`\`\`ts\n${"x".repeat(1890)}\n\`\`\``;
  assert.equal(codeWithoutNewline.length, 1900);
  assert.deepEqual(splitDiscordReply(`${codeWithoutNewline}\n${prose}`), [codeWithoutNewline, `\n${prose}`]);
});

test("inline backticks are plain text even when they cross the length boundary", () => {
  const content = `${"a".repeat(1898)}\`\`\`ts\n${"x".repeat(1800)}`;
  const parts = splitDiscordReply(content);
  assert.ok(parts.length > 1 && parts.every((part) => part.length <= 1900));
  assert.equal(parts.join(""), content);
});

test("a string containing triple backticks does not close a fenced block", () => {
  const opening = "```js\n";
  const code = 'const marker = "```";\n' + "x".repeat(4200);
  const closing = "\n```";
  const parts = splitDiscordReply(opening + code + closing);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((part) => part.startsWith(opening) && part.endsWith(closing) && part.length <= 1900));
  assert.equal(parts.map((part) => part.slice(opening.length, -closing.length)).join(""), code);
});

test("a four-backtick fence stays open across nested three-backtick and tilde lines", () => {
  const opening = "````md\n";
  const code = "```\n~~~\n" + "x".repeat(4200) + "\n```\n";
  const parts = splitDiscordReply(opening + code + "`````\n");
  assert.ok(parts.length > 1 && parts.every((part) => part.startsWith(opening) && part.length <= 1900));
  assert.ok(parts.slice(0, -1).every((part) => part.endsWith("\n````")));
  assert.ok(parts.at(-1)?.endsWith("\n`````\n"));
  assert.equal([...parts.join("\n").matchAll(/^```$/gm)].length, 2);
});

test("tilde fences reopen with the original indentation, marker and language", () => {
  const opening = "  ~~~typescript\r\n";
  const code = "x".repeat(4200);
  const closing = "\n~~~";
  const parts = splitDiscordReply(opening + code + closing);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((part) => part.startsWith(opening) && part.endsWith(closing) && part.length <= 1900));
  assert.equal(parts.map((part) => part.slice(opening.length, -closing.length)).join(""), code);
});

for (const [name, marker] of [["backticks", "```"], ["tildes", "~~~"]]) {
  test(`keeps literal ${name} from closing a reopened code fence`, () => {
    const opening = `${marker}ts\n`;
    const closing = `\n${marker}`;
    const code = `${"x".repeat(1890)}${marker}\n${"y".repeat(2400)}`;
    const parts = splitDiscordReply(opening + code + closing);
    assert.equal(parts.length, 3);
    assert.ok(parts.every((part) => part.startsWith(opening) && part.endsWith(closing) && part.length <= 1900));
    assert.ok(parts[1].startsWith(`${opening}x${marker}\n`));
    assert.equal(parts.map((part) => part.slice(opening.length, -closing.length)).join(""), code);
  });
}

test("falls back to the previous newline and retains code indentation when splitting the next line", () => {
  const opening = "```ts\n";
  const code = `x\n${" ".repeat(1890)}\`\`\`\n${"y".repeat(2400)}`;
  const parts = splitDiscordReply(`${opening}${code}\n\`\`\``);
  assert.equal(parts[0], `${opening}x\n\`\`\``);
  assert.ok(parts[2].startsWith(`${opening}    \`\`\`\n`));
  assert.ok(parts.every((part) => part.length <= 1900));
});

test("short answers are preserved verbatim even with a dangling code fence", () => {
  for (const content of ["~~~typescript\ncode  ", "```js\r\ncode\r\n```\r\n", 'const marker = "```";', "  \n"]) {
    assert.deepEqual(splitDiscordReply(content), [content]);
  }
});
