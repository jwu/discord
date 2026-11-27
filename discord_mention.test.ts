import assert from "node:assert/strict";
import test from "node:test";
import { ApplicationCommandType, MessageReferenceType, MessageType, type MessageReplyOptions } from "discord.js";
import { createMentionHandler, removeLegacyAskCommand } from "./discord_mention.ts";
import type { ReplyMessage } from "./discord_reply.ts";

const botId = "123";
const snapshot = { fetchedAt: "now", repositories: [{ repo: "owner/repo", events: [] }] };
const botMessage: ReplyMessage = {
  id: "bot-answer", channelId: "channel", author: { id: botId, bot: true }, content: "Previous answer",
  webhookId: null, system: false, type: MessageType.Default, reference: null,
};
const botReference = { channelId: "channel", guildId: "guild", messageId: botMessage.id, type: MessageReferenceType.Default };

type Options = Parameters<typeof createMentionHandler>[0];
type Incoming = Parameters<ReturnType<typeof createMentionHandler>>[0];

function harness(overrides: Partial<Options> = {}) {
  const replies: { target: string; options: MessageReplyOptions }[] = [];
  const questions: Parameters<Options["ask"]>[0][] = [];
  const activity: { repos: readonly string[]; limit: number }[] = [];
  const references: string[] = [];
  const typings: string[] = [];
  const handle = createMentionHandler({
    guildId: "guild",
    subscriptions: new Map([["channel", { repos: ["owner/repo"], askScope: "scope" }]]),
    shutdown: new AbortController().signal,
    fetchActivity: async (repos, _signal, limit) => {
      activity.push({ repos, limit });
      return snapshot;
    },
    fetchMessage: async (_channelId, messageId) => {
      references.push(messageId);
      return messageId === botMessage.id ? botMessage : undefined;
    },
    ask: async (input) => {
      questions.push(input);
      return "Answer";
    },
    onError: (error) => assert.fail(String(error)),
    ...overrides,
  });
  function receive(fields: Partial<Incoming> = {}, threadParentId?: string | null) {
    const message: Incoming = {
      id: "question", guildId: "guild", channelId: "channel", author: { id: "user" }, content: `<@${botId}> What's new?`,
      webhookId: null, system: false, type: MessageType.Default, reference: null,
      ...fields,
    };
    return handle(message, botId, {
      threadParentId,
      sendTyping: async () => {
        typings.push(message.channelId);
        throw new Error("typing unavailable");
      },
      sendPart: async (options, previousId) => {
        replies.push({ target: previousId ?? message.id, options });
        return { id: `reply-${replies.length}` };
      },
    });
  }
  return { receive, replies, questions, activity, references, typings };
}

test("explicitly mentioning the bot starts a question and strips only its mention markers", async () => {
  const { receive, questions, replies, activity, typings } = harness();
  await receive({ content: `<@${botId}> Ask <@45> and <@&56> @everyone <@!${botId}>` });
  assert.equal(questions[0].question, "Ask <@45> and <@&56> @everyone");
  assert.deepEqual(questions[0].replyHistory, []);
  assert.deepEqual(activity, [{ repos: ["owner/repo"], limit: 30 }]);
  assert.deepEqual(typings, ["channel"]);
  assert.deepEqual(replies, [{ target: "question", options: { content: "Answer", allowedMentions: { parse: [], repliedUser: false }, failIfNotExists: false } }]);
  await receive({ id: "nickname-mention", content: `<@!${botId}> New?` });
  assert.equal(questions[1].question, "New?");
});

test("a regular reply to this bot triggers without a mention and reaches the agent with replyHistory", async () => {
  const { receive, questions, references } = harness();
  await receive({ id: "first" });
  await receive({ id: "follow-up", type: MessageType.Reply, reference: botReference, content: "Which PR?" });
  assert.deepEqual(references, [botMessage.id]);
  assert.deepEqual(questions.map(({ sessionKey, requestId }) => [sessionKey, requestId]), [
    ["guild:channel:user:scope:first", "first"],
    ["guild:channel:user:scope:follow-up", "follow-up"],
  ]);
  assert.equal(questions[1].question, "Which PR?");
  assert.deepEqual(questions[1].replyHistory, [
    { authorType: "bot", authorId: botId, messageId: botMessage.id, content: "Previous answer" },
  ]);
  await receive({ id: "first" });
  assert.equal(questions[2].sessionKey, questions[0].sessionKey);
  assert.equal(questions[2].requestId, questions[0].requestId);
});

test("ignores messages outside scope and messages without a direct mention or reply to this bot", async () => {
  const { receive, questions, replies, activity, references, typings } = harness();
  const ignored: Partial<Incoming>[] = [
    { content: `<@&${botId}> role` }, { content: "@everyone ping" }, { content: "<@987> other user" },
    { author: { id: botId, bot: true } }, { author: { id: "other-bot", bot: true } }, { webhookId: "hook" }, { system: true },
    { guildId: "other-guild" }, { guildId: null }, { channelId: "unsubscribed" },
    { content: "Forwarded", reference: { ...botReference, type: MessageReferenceType.Forward }, type: MessageType.Default },
    { content: "Forward reference", reference: { ...botReference, type: MessageReferenceType.Forward }, type: MessageType.Reply },
    { content: "Reply to another channel", reference: { ...botReference, channelId: "other" }, type: MessageType.Reply },
  ];
  for (const fields of ignored) await receive(fields);
  await receive({ channelId: "thread" }, "unsubscribed");
  assert.deepEqual(references, []);
  await receive({ content: "Reply to a missing message", reference: { ...botReference, messageId: "missing" }, type: MessageType.Reply });
  assert.deepEqual(references, ["missing"]);
  assert.deepEqual({ questions, replies, activity, typings }, { questions: [], replies: [], activity: [], typings: [] });
  for (const author of [{ id: "person" }, { id: "different-bot", bot: true }]) {
    const other = harness({ fetchMessage: async () => ({ ...botMessage, author }) });
    await other.receive({ content: "Reply to someone else", reference: botReference, type: MessageType.Reply });
    assert.deepEqual(other.replies, []);
  }
});

test("uses a thread's parent subscription and keeps the thread conversation and typing local", async () => {
  const { receive, questions, activity, replies, typings } = harness();
  await receive({ id: "parent-question" });
  await receive({ id: "thread-question", channelId: "thread" }, "channel");
  assert.deepEqual(questions.map(({ sessionKey }) => sessionKey), [
    "guild:channel:user:scope:parent-question", "guild:thread:user:scope:thread-question",
  ]);
  assert.deepEqual(activity.map(({ repos }) => repos), [["owner/repo"], ["owner/repo"]]);
  assert.deepEqual(typings, ["channel", "thread"]);
  assert.deepEqual(replies.map(({ target }) => target), ["parent-question", "thread-question"]);
});

test("an empty question replies with usage without GitHub, model, or typing calls", async () => {
  const { receive, questions, activity, replies, typings } = harness();
  await receive({ content: `<@${botId}> \n <@!${botId}> ` });
  await receive({ content: "  ", reference: botReference, type: MessageType.Reply });
  assert.equal(replies.length, 2);
  assert.ok(replies.every(({ options }) => /@.*问题/.test(options.content ?? "")));
  assert.deepEqual({ questions, activity, typings }, { questions: [], activity: [], typings: [] });
});

test("rejects another question from the same user and channel while letting other users and threads ask", async () => {
  const gate = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const { receive, replies, activity } = harness({ ask: async ({ requestId }) => {
    if (requestId !== "first") return "Answer";
    started.resolve();
    return gate.promise;
  } });
  const first = receive({ id: "first" });
  await started.promise;
  try {
    await receive({ id: "busy", type: MessageType.Reply, reference: botReference, content: "While waiting" });
    assert.match(replies[0].options.content ?? "", /稍后/);
    assert.equal(activity.length, 1);
    await receive({ id: "other-user", author: { id: "other" } });
    await receive({ id: "other-thread", channelId: "thread" }, "channel");
    assert.deepEqual(replies.map(({ target }) => target), ["busy", "other-user", "other-thread"]);
  } finally {
    gate.resolve("Done");
    await first;
  }
  await receive({ id: "next" });
  assert.equal(replies.at(-1)?.options.content, "Answer");
});

test("rejects a reply received while busy even if its reference resolves after the active answer", async () => {
  const answer = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const target = Promise.withResolvers<ReplyMessage>();
  const { receive, replies, activity } = harness({
    fetchMessage: () => target.promise,
    ask: async () => {
      started.resolve();
      return answer.promise;
    },
  });
  const first = receive({ id: "first" });
  await started.promise;
  const followUp = receive({ id: "follow-up", type: MessageType.Reply, reference: botReference, content: "More?" });
  answer.resolve("Done");
  await first;
  target.resolve(botMessage);
  await followUp;
  assert.equal(activity.length, 1);
  assert.equal(replies.at(-1)?.target, "follow-up");
  assert.match(replies.at(-1)?.options.content ?? "", /稍后/);
});

test("sends long answers in order, replying to the preceding part to retain the chain", async () => {
  const answer = "long reply ".repeat(430);
  const { receive, replies } = harness({ ask: async () => answer });
  await receive();
  assert.equal(replies.map(({ options }) => options.content).join(""), answer);
  assert.deepEqual(replies.map(({ target }) => target), ["question", "reply-1", "reply-2"]);
  for (const { options } of replies) {
    assert.ok((options.content?.length ?? Infinity) <= 1900);
    assert.deepEqual(options.allowedMentions, { parse: [], repliedUser: false });
    assert.equal(options.failIfNotExists, false);
  }
});

test("typing refreshes every eight seconds and stops after the answer", async ({ mock }) => {
  mock.timers.enable({ apis: ["setInterval"] });
  const answer = Promise.withResolvers<string>();
  const { receive, typings } = harness({ ask: () => answer.promise });
  const active = receive();
  assert.deepEqual(typings, ["channel"]);
  mock.timers.tick(7_999);
  assert.equal(typings.length, 1);
  mock.timers.tick(1);
  assert.deepEqual(typings, ["channel", "channel"]);
  answer.resolve("Done");
  await active;
  mock.timers.tick(8_000);
  assert.equal(typings.length, 2);
});

test("an unavailable snapshot and a model error send fallback replies", async () => {
  const unavailable = harness({ fetchActivity: async () => ({
    ...snapshot, repositories: [{ repo: "owner/repo", unavailable: "HTTP 503" }],
  }) });
  await unavailable.receive();
  assert.deepEqual(unavailable.questions, []);
  assert.match(unavailable.replies[0].options.content ?? "", /暂时无法获取 GitHub/);

  const error = new Error("model unavailable");
  const failures: unknown[] = [];
  const failed = harness({ ask: async () => { throw error; }, onError: (failure) => failures.push(failure) });
  await failed.receive();
  assert.deepEqual(failures, [error]);
  assert.match(failed.replies[0].options.content ?? "", /暂时无法生成回答/);
});

test("shutdown aborts active model requests and suppresses new replies", async () => {
  const shutdown = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const { receive, replies, activity } = harness({ shutdown: shutdown.signal, ask: async ({ signal }) => {
    started.resolve(signal);
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  } });
  const active = receive();
  const signal = await started.promise;
  shutdown.abort();
  await active;
  await receive({ id: "after-shutdown" });
  assert.equal(signal.aborted, true);
  assert.equal(activity.length, 1);
  assert.deepEqual(replies, []);
});

test("legacy cleanup removes only the guild chat input /ask and is idempotent", async () => {
  const deleted: string[] = [];
  const existing = new Map([
    ["legacy", { name: "ask", type: ApplicationCommandType.ChatInput, delete: async () => { deleted.push("legacy"); existing.delete("legacy"); } }],
    ["other", { name: "help", type: ApplicationCommandType.ChatInput, delete: async () => assert.fail("help must remain") }],
    ["context", { name: "ask", type: ApplicationCommandType.Message, delete: async () => assert.fail("context command must remain") }],
  ]);
  const commands = { fetch: async () => existing };
  await removeLegacyAskCommand(commands);
  await removeLegacyAskCommand(commands);
  assert.deepEqual(deleted, ["legacy"]);
  assert.deepEqual([...existing.keys()], ["other", "context"]);
  await removeLegacyAskCommand({ fetch: async () => new Map() });
});
