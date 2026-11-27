import assert from "node:assert/strict";
import test from "node:test";
import { MessageType } from "discord.js";
import { codeFenceBoundaries, discordReplyParts, readReplyHistory, sendDiscordReply, splitDiscordReply, type FetchMessage, type ReplyMessage } from "./discord_reply.ts";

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

  test(`keeps the text after ${name} on the same line when a cut would create a closing fence`, () => {
    const opening = `${marker}ts\n`;
    const line = `${marker}  x\n`;
    const before = "x".repeat(1885);
    const content = `${opening}${before}\n${line}${"y".repeat(2400)}\n${marker}`;
    const parts = splitDiscordReply(content);
    assert.equal(parts[0], `${opening}${before}\n${marker}`);
    assert.ok(parts[1].startsWith(opening + line));
    assert.ok(parts.every((part) => part.length <= 1900));
  });
}

test("retains enough code indentation when a line exceeds the budget", () => {
  const opening = "```ts\n";
  const code = `x\n${" ".repeat(1890)}\`\`\`\n${"y".repeat(2400)}`;
  const parts = splitDiscordReply(`${opening}${code}\n\`\`\``);
  assert.ok(parts[1].startsWith(`${opening}    \`\`\`\n`));
  assert.ok(parts.every((part) => part.length <= 1900));
});

function codeMembership(content: string) {
  const membership = Buffer.alloc(content.length);
  let codeStart: number | undefined;
  for (const boundary of codeFenceBoundaries(content)) {
    if (boundary.open) codeStart = boundary.end;
    else {
      membership.fill(1, codeStart, boundary.start);
      codeStart = undefined;
    }
  }
  if (codeStart !== undefined) membership.fill(1, codeStart);
  return membership;
}

const omissionNotice = "（回答过长，剩余内容已省略）";

function assertSplitMembership(original: string, location: string, parts = discordReplyParts(original), preserveFences = true) {
  const expected = preserveFences ? codeMembership(original) : undefined;
  if (expected) assert.ok(expected.includes(0) && expected.includes(1), location);
  assert.ok(parts.length <= 8, location);
  let offset = 0;
  for (const { prefix, source, suffix } of parts) {
    const part = prefix + source + suffix;
    const partLocation = `${location}, offset ${offset}`;
    assert.ok((source.length || part === omissionNotice) && part.trim().length && part.length <= 1900, partLocation);
    assert.ok(source.isWellFormed() && part.isWellFormed(), partLocation);
    assert.equal(source, original.slice(offset, offset + source.length), partLocation);
    assert.ok(!(source.endsWith("\r") && original[offset + source.length] === "\n"), partLocation);
    if (expected) {
      const actual = codeMembership(part).subarray(prefix.length, prefix.length + source.length);
      assert.equal(actual.compare(expected, offset, offset + source.length), 0, partLocation);
    }
    offset += source.length;
  }
  if (offset < original.length) {
    const last = parts.at(-1)!;
    const rendered = last.prefix + last.source + last.suffix;
    assert.ok(rendered === omissionNotice || rendered.endsWith(`\n${omissionNotice}`), location);
    assert.equal(codeMembership(rendered).at(-1), 0, location);
  } else {
    assert.ok(!parts.at(-1)?.suffix.endsWith(omissionNotice), location);
    assert.equal(offset, original.length, location);
  }
}

test("splits a 2122-character answer with a pathological marker run into plain parts", ({ mock }) => {
  const debug = mock.method(console, "debug", () => {});
  for (const marker of ["`", "~"]) {
    const fence = marker.repeat(3);
    const original = `${fence}ts\nx${marker.repeat(2100)}\ncode\n${fence}\nprose`;
    assert.equal(original.length, 2122);
    const parts = splitDiscordReply(original);
    assert.equal(parts.length, 2);
    assert.equal(parts.join(""), original);
    assert.ok(parts.every((part) => part.length <= 1900));
  }
  assert.equal(debug.mock.callCount(), 2);
});

test("moves plain fallback boundaries to carry whitespace in sendable parts", ({ mock }) => {
  const debug = mock.method(console, "debug", () => {});
  const marker = "`".repeat(3);
  const original = `${marker}ts\nx${"`".repeat(2100)}\n${" ".repeat(3700)}\ncode\n${marker}\nprose`;
  const parts = splitDiscordReply(original);
  assert.equal(parts.join(""), original);
  assert.ok(parts.length <= 4 && parts.every((part) => part.trim() && part.length <= 1900));
  assert.equal(debug.mock.callCount(), 1);
});

test("truncates explicitly when an overlong marker run is followed by unsendable whitespace", ({ mock }) => {
  const debug = mock.method(console, "debug", () => {});
  for (const character of ["`", "~"]) {
    const marker = character.repeat(3);
    const original = `${marker}ts\nx${character.repeat(2100)}\n${" ".repeat(4000)}\ncode\n${marker}\nprose`;
    assert.equal(original.length, 6123);
    assertSplitMembership(original, `unsendable whitespace after ${marker}`);
    assert.ok(splitDiscordReply(original).at(-1)?.endsWith(`\n${omissionNotice}`));
  }
  assert.equal(debug.mock.callCount(), 0);
});

test("accounts for whitespace-only chunks outside fenced code", () => {
  const before = "x".repeat(1200);
  const original = `${before}${" ".repeat(4000)}code`;
  const parts = splitDiscordReply(original);
  assert.ok(parts.every((part) => part.trim() && part.length <= 1900));
  const last = parts.at(-1)!;
  assert.ok(last === omissionNotice || last.endsWith(`\n${omissionNotice}`));
  const retained = discordReplyParts(original).map(({ source }) => source).join("");
  assert.ok(retained.length > 0 && retained.length < original.length && original.startsWith(retained));
  assert.deepEqual(splitDiscordReply("  \r\n"), [omissionNotice]);
});

test("keeps surrogate pairs and CRLF in the plain fallback", ({ mock }) => {
  const debug = mock.method(console, "debug", () => {});
  const content = `\`\`\`ts\n${"x".repeat(1893)}${"`".repeat(2100)}\n\`\`\``;
  for (const boundary of ["\r\n", "😀"]) {
    const input = content.slice(0, 1899) + boundary + content.slice(1899);
    const parts = splitDiscordReply(input);
    assert.ok(parts.length <= 4);
    assert.equal(parts.join(""), input);
    assert.ok(parts.every((part) => part.length <= 1900 && part.isWellFormed() && !part.endsWith("\r")));
  }
  assert.equal(debug.mock.callCount(), 2);
});

test("sends at most eight parts and places the omission notice after the closing fence", async () => {
  const original = `\`\`\`ts\n${"x".repeat(30_000)}\n\`\`\``;
  const sent: string[] = [];
  await sendDiscordReply(async ({ content }, previousId) => {
    assert.equal(previousId, sent.length ? String(sent.length) : undefined);
    assert.ok(content && content.length <= 1900);
    sent.push(content);
    return { id: String(sent.length) };
  }, original, new AbortController().signal);
  assert.equal(sent.length, 8);
  assert.ok(sent[7].endsWith(`\n\`\`\`\n${omissionNotice}`));
  assert.ok(sent.slice(0, 7).every((part) => !part.includes(omissionNotice)));
  assertSplitMembership(original, "long fenced answer");
});

test("includes a full eight-part answer and reserves room for the notice only on overflow", () => {
  const full = "x".repeat(8 * 1900);
  const complete = splitDiscordReply(full);
  assert.equal(complete.length, 8);
  assert.equal(complete.join(""), full);
  const truncated = splitDiscordReply(full + "y");
  assert.equal(truncated.length, 8);
  assert.equal(truncated[7].length, 1900);
  assert.ok(truncated[7].endsWith(`\n${omissionNotice}`));
});

test("keeps the notice outside code when a CRLF would make plain fallback exceed eight parts", () => {
  const opening = "```ts\n";
  const original = `${opening}${"x".repeat(1899 - opening.length)}\r\n${"x".repeat(8 * 1900 - 1901)}`;
  assert.equal(original.length, 8 * 1900);
  assertSplitMembership(original, "CRLF at the raw part limit");
});

test("preserves source coverage and fenced code membership in 10,000 seeded replies", ({ mock }) => {
  const debug = mock.method(console, "debug", () => {});
  const seed = 0x73a4f204;
  let state = seed;
  function random(limit: number) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor(state / 0x1_0000_0000 * limit);
  }
  function block(character: string, language: string, newline: string, compact: boolean, closed: boolean, whitespace = "") {
    const width = 3 + random(10);
    const marker = character.repeat(width);
    const literalMarker = character.repeat(width + random(4));
    const indent = " ".repeat(random(4));
    const opener = `${indent}${marker}${language}`;
    const falseCloser = `${indent}${literalMarker}${" ".repeat(random(8))}😀 code`;
    const padding = compact ? 100 : 1850;
    const markerAtEnd = `${"x".repeat(padding + random(100))}😀${" ".repeat(random(6))}${literalMarker}\t`;
    const longFalseCloser = `${indent}${literalMarker}${" ".repeat(padding + random(100))}x😀`;
    const nearLimit = `${"x".repeat(padding + random(100))}😀`;
    const longLine = `${"y".repeat(1900 + random(1000))}😀`;
    const closer = `${indent}${character.repeat(width + random(3))}`;
    const lines = [opener, nearLimit, falseCloser, markerAtEnd, longFalseCloser, longLine];
    if (whitespace) lines.push(whitespace);
    if (closed) lines.push(closer);
    return [...lines, ""].join(newline);
  }

  let omissions = 0;
  for (let sample = 0; sample < 10_000; sample++) {
    const first = random(2) ? "`" : "~";
    const second = first === "`" ? "~" : "`";
    const prose = `${"z".repeat(1850 + random(100))}😀${first.repeat(3 + random(10))} inline text\r\n`;
    const language = ["ts", "javascript", "python", "c++"][random(4)];
    const closed = random(4) !== 0;
    const compact = random(2) === 0;
    const whitespace = (random(2) ? " " : "\t").repeat(1800 + random(2600));
    const inside = random(2) === 0;
    const firstBlock = block(first, language, "\r\n", compact, true, inside ? whitespace : "");
    const gap = inside ? "\r\n" : `${whitespace}\r\n`;
    const original = `${prose}${firstBlock}${gap}prose 😀\n${block(second, "", "\n", compact, closed)}after 😀`;
    const previousFallbacks = debug.mock.callCount();
    const parts = discordReplyParts(original);
    const preservedFences = debug.mock.callCount() === previousFallbacks;
    if (parts.at(-1)?.suffix.endsWith(omissionNotice)) omissions++;
    assertSplitMembership(original, `seed ${seed}, sample ${sample}`, parts, preservedFences);
  }
  assert.ok(omissions > 0 && omissions < 10_000);
});

test("short answers are preserved verbatim even with a dangling code fence", () => {
  for (const content of ["~~~typescript\ncode  ", "```js\r\ncode\r\n```\r\n", 'const marker = "```";']) {
    assert.deepEqual(splitDiscordReply(content), [content]);
  }
});
