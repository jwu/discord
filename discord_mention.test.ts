import assert from "node:assert/strict";
import test, { type MockTracker } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ApplicationCommandType, ChannelType, Client, ClientUser, Events, Guild, Message, MessageReferenceType, MessageType, Routes, TextChannel, type MessageReplyOptions, type RequestData, type RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { createMentionHandler, listenForQuestions, messageStatePath, removeLegacyAskCommand } from "./discord_mention.ts";
import { untilAborted, type ReplyMessage, type SendReplyPart } from "./discord_reply.ts";
import { fetchProjectActivity, openProjectAgent } from "./project_agent.ts";
import { loadProjectPrompts } from "./project_prompts.ts";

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
    askChannels: new Set(),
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
  function receive(fields: Partial<Incoming> = {}, threadParentId?: string | null, sendPart?: SendReplyPart) {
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
      sendPart: sendPart ?? (async (options, previousId) => {
        replies.push({ target: previousId ?? message.id, options });
        return { id: `reply-${replies.length}` };
      }),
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
  assert.deepEqual(questions.map((question) => question.mode === "repository" && question.repos), [["owner/repo"], ["owner/repo"]]);
  assert.deepEqual(typings, ["channel", "thread"]);
  assert.deepEqual(replies.map(({ target }) => target), ["parent-question", "thread-question"]);
});

test("ask-only threads inherit their parent and retain bounded reply history when explicitly mentioned", async () => {
  const { receive, questions, references, activity, replies, typings } = harness({
    askChannels: new Set(["general"]),
    fetchMessage: async (channelId, messageId) => {
      references.push(messageId);
      return { ...botMessage, channelId };
    },
  });
  const threadReply = { type: MessageType.Reply, channelId: "thread", reference: { ...botReference, channelId: "thread" } };
  await receive({ ...threadReply, content: "继续问" }, "general");
  await receive({ ...threadReply, channelId: "general" }, "unconfigured");
  assert.deepEqual({ references, questions, replies, activity, typings }, { references: [], questions: [], replies: [], activity: [], typings: [] });

  await receive({ ...threadReply, id: "thread-question", content: `<@!${botId}> 继续问` }, "general");
  assert.deepEqual(references, [botMessage.id]);
  assert.deepEqual(questions.map(({ signal, onCancellation, ...request }) => request), [{
    mode: "general", sessionKey: "guild:thread:user:general:thread-question", requestId: "thread-question", question: "继续问",
    replyHistory: [{ authorType: "bot", authorId: botId, messageId: botMessage.id, content: "Previous answer" }],
  }]);
  assert.deepEqual(activity, []);
  assert.deepEqual(typings, ["thread"]);
  assert.deepEqual(replies.map(({ target }) => target), ["thread-question"]);
});

test("GitHub tools in a thread use its parent subscription even when the question and snapshot name another repo", async () => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const model = { provider: faux.provider.id, modelId: faux.getModel().id };
  const repo = "owner/repo";
  const foreign = "other/private";
  faux.setResponses([fauxAssistantMessage([
    fauxToolCall("get_issue", { repo: foreign, number: 1 }, { id: "foreign" }),
    fauxToolCall("get_issue", { repo, number: 2 }, { id: "parent" }),
  ], { stopReason: "toolUse" }), (context) => {
    const results = context.messages.filter((message) => message.role === "toolResult");
    assert.deepEqual(results.map(({ toolCallId, isError }) => [toolCallId, isError]), [["foreign", true], ["parent", false]]);
    return fauxAssistantMessage("Parent issue");
  }]);
  const gets: string[] = [];
  const agent = await openProjectAgent({
    models, modelRefs: { ask: model, announce: model, digest: model }, statePath: ":memory:", prompts: loadProjectPrompts(),
    github: { fetcher: async (url) => {
      gets.push(String(url));
      return Response.json({ number: 2, state: "open", title: "Parent issue" });
    } },
  });
  try {
    const { receive, replies } = harness({
      subscriptions: new Map([
        ["channel", { repos: [repo], askScope: "parent-scope" }],
        ["different", { repos: [foreign], askScope: "different-scope" }],
      ]),
      fetchActivity: async () => ({ fetchedAt: "now", repositories: [{ repo: foreign, events: [] }] }),
      ask: agent.ask,
    });
    await receive({ id: "thread-question", channelId: "thread", content: `<@${botId}> Look up ${foreign} #1 and ${repo} #2` }, "channel");
    assert.deepEqual(gets, [`https://api.github.com/repos/${repo}/issues/2`]);
    assert.deepEqual(replies.map(({ target, options }) => [target, options.content]), [["thread-question", "Parent issue"]]);
  } finally {
    await agent.close();
  }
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

test("a later mention waits for a slow Reply and receives the busy reply once it is confirmed", async () => {
  const target = Promise.withResolvers<ReplyMessage>();
  const { receive, activity, questions, replies } = harness({ fetchMessage: () => target.promise });
  const lookup = receive({ id: "slow-reply", type: MessageType.Reply, reference: botReference, content: "More?" });
  const mention = receive({ id: "late-mention" });
  assert.deepEqual({ activity, replies }, { activity: [], replies: [] });
  target.resolve(botMessage);
  await Promise.all([lookup, mention]);
  assert.deepEqual(questions.map(({ requestId }) => requestId), ["slow-reply"]);
  assert.match(replies.find(({ target }) => target === "late-mention")?.options.content ?? "", /稍后/);
});

test("a cached Reply to another user is ignored before a mention in the same tick", async () => {
  const { receive, questions, references, replies } = harness({
    findCachedMessage: () => ({ ...botMessage, author: { id: "person" } }),
  });
  const ignored = receive({ id: "ignored", type: MessageType.Reply, reference: botReference, content: "More?" });
  const mention = receive({ id: "mention" });
  await Promise.all([ignored, mention]);
  assert.deepEqual(references, []);
  assert.deepEqual(questions.map(({ requestId }) => requestId), ["mention"]);
  assert.deepEqual(replies.map(({ target }) => target), ["mention"]);
});

test("a later mention takes over the slot after a slow Reply is rejected", async () => {
  const target = Promise.withResolvers<ReplyMessage>();
  const { receive, activity, questions, replies } = harness({ fetchMessage: () => target.promise });
  const ignored = receive({ id: "ignored", type: MessageType.Reply, reference: botReference, content: "More?" });
  const mention = receive({ id: "mention" });
  assert.deepEqual({ activity, replies }, { activity: [], replies: [] });
  target.resolve({ ...botMessage, author: { id: "person" } });
  await Promise.all([ignored, mention]);
  assert.deepEqual(questions.map(({ requestId }) => requestId), ["mention"]);
  assert.deepEqual(replies.map(({ target }) => target), ["mention"]);
});

test("a later mention can proceed after the five-second verification window expires", async ({ mock }) => {
  const verification = new AbortController();
  const nativeTimeout = AbortSignal.timeout;
  mock.method(AbortSignal, "timeout", (ms: number) => ms === 5_000 ? verification.signal : nativeTimeout(ms));
  const { receive, questions, replies } = harness({ fetchMessage: () => new Promise(() => {}) });
  const ignored = receive({ id: "no-target", type: MessageType.Reply, reference: botReference, content: "More?" });
  const mention = receive({ id: "mention" });
  verification.abort();
  await Promise.all([ignored, mention]);
  assert.deepEqual(questions.map(({ requestId }) => requestId), ["mention"]);
  assert.deepEqual(replies.map(({ target }) => target), ["mention"]);
});

for (const askOnly of [false, true]) test(`${askOnly ? "ask-only" : "repository"} Durable timeouts abort the provider and hold the slot until generation ends`, { timeout: 5000 }, async ({ mock, signal }) => {
  const requestDeadline = new AbortController();
  const cancellationDeadline = new AbortController();
  const nativeTimeout = AbortSignal.timeout;
  mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds === 90_000 && !requestDeadline.signal.aborted) return requestDeadline.signal;
    if (milliseconds === 10_000) return cancellationDeadline.signal;
    return nativeTimeout(milliseconds);
  });
  const started = Promise.withResolvers<AbortSignal>();
  const providerAborted = Promise.withResolvers<true>();
  const releaseProvider = Promise.withResolvers<void>();
  const durableIdle = Promise.withResolvers<void>();
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([async (_context, options) => {
    assert.ok(options?.signal);
    options.signal.addEventListener("abort", () => providerAborted.resolve(true), { once: true });
    started.resolve(options.signal);
    await releaseProvider.promise;
    return fauxAssistantMessage("Too late");
  }, fauxAssistantMessage("Next answer")]);
  const model = { provider: "faux", modelId: "faux-1" };
  const agent = await openProjectAgent({
    statePath: ":memory:", models, modelRefs: { ask: model, announce: model, digest: model }, prompts: loadProjectPrompts(),
  });
  try {
    const { receive, activity, replies } = harness({
      ...(askOnly ? { subscriptions: new Map(), askChannels: new Set(["channel"]) } : {}),
      ask: (request) => agent.ask({
        ...request,
        onCancellation: (stop) => request.onCancellation?.(() => {
          const stopped = stop();
          durableIdle.resolve(stopped);
          return stopped;
        }),
      }),
    });
    const first = receive({ id: "first" });
    const providerSignal = await untilAborted(signal, () => started.promise);
    assert.equal(providerSignal?.aborted, false);
    requestDeadline.abort(new DOMException("Deadline reached", "TimeoutError"));
    assert.equal(await untilAborted(signal, () => providerAborted.promise), true);
    await receive({ id: "while-cancelling" });
    assert.match(replies.find(({ target }) => target === "while-cancelling")?.options.content ?? "", /稍后/);
    cancellationDeadline.abort(new DOMException("Cancellation wait expired", "TimeoutError"));
    await first;
    assert.match(replies.find(({ target }) => target === "first")?.options.content ?? "", /未能及时/);
    await receive({ id: "after-wait-limit" });
    assert.match(replies.at(-1)?.options.content ?? "", /稍后/);
    assert.equal(activity.length, askOnly ? 0 : 1);
    assert.equal(faux.state.callCount, 1);

    releaseProvider.resolve();
    await durableIdle.promise;
    await nextTurn();
    await receive({ id: "after-idle" });
    assert.equal(replies.at(-1)?.options.content, "Next answer");
    assert.equal(faux.state.callCount, 2);
  } finally {
    releaseProvider.resolve();
    await agent.close();
  }
});

function cancellationHarness(mock: MockTracker, stop: () => Promise<void>, shutdown = new AbortController()) {
  const requestDeadline = new AbortController();
  const foregroundDeadline = new AbortController();
  const hardDeadline = new AbortController();
  const nativeTimeout = AbortSignal.timeout;
  mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms === 90_000 && !requestDeadline.signal.aborted) return requestDeadline.signal;
    if (ms === 10_000) return foregroundDeadline.signal;
    if (ms === 300_000) return hardDeadline.signal;
    if (ms === 1_000 || ms === 2_000 || ms === 4_000) {
      const retry = new AbortController();
      setTimeout(() => retry.abort(), ms).unref();
      return retry.signal;
    }
    return nativeTimeout(ms);
  });
  const errors: unknown[] = [];
  const bot = harness({
    shutdown: shutdown.signal,
    ask: async ({ requestId, signal, onCancellation }) => {
      if (requestId === "first") {
        requestDeadline.abort();
        onCancellation?.(stop);
        signal.throwIfAborted();
      }
      return "Answer";
    },
    onError: (error) => { errors.push(error); },
  });
  return { ...bot, errors, foregroundDeadline, hardDeadline };
}

test("a failed abort retries after one second and releases the slot when idle is confirmed", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const idle = Promise.withResolvers<void>();
  let attempts = 0;
  const { receive, errors, replies } = cancellationHarness(mock, async () => {
    if (++attempts === 1) throw new Error("abort failed");
    await idle.promise;
  });
  const first = receive({ id: "first" });
  await nextTurn();
  mock.timers.tick(999);
  await nextTurn();
  assert.equal(attempts, 1);
  mock.timers.tick(1);
  await nextTurn();
  assert.equal(attempts, 2);
  await receive({ id: "before-idle" });
  assert.match(replies.at(-1)?.options.content ?? "", /稍后/);
  idle.resolve();
  await first;
  await receive({ id: "after-idle" });
  assert.equal(replies.at(-1)?.options.content, "Answer");
  assert.deepEqual(errors, []);
});

test("cancellation retries back off and release the slot once the five-minute limit expires", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const { receive, errors, replies, foregroundDeadline, hardDeadline } = cancellationHarness(mock, async () => {
    if (++attempts < 3) throw new Error("abort failed");
    await new Promise<void>(() => {});
  });
  const first = receive({ id: "first" });
  await nextTurn();
  foregroundDeadline.abort();
  await first;
  await receive({ id: "still-busy" });
  assert.match(replies.at(-1)?.options.content ?? "", /稍后/);
  assert.equal(attempts, 1);
  mock.timers.tick(1_000);
  await nextTurn();
  assert.equal(attempts, 2);
  mock.timers.tick(1_999);
  await nextTurn();
  assert.equal(attempts, 2);
  mock.timers.tick(1);
  await nextTurn();
  assert.equal(attempts, 3);
  hardDeadline.abort();
  await nextTurn();
  assert.deepEqual(errors.map((error) => (error as Error).name), ["QuestionCancellationTimeout"]);
  await receive({ id: "after-hard-limit" });
  assert.equal(replies.at(-1)?.options.content, "Answer");
});

test("shutdown ends cancellation tracking immediately and ignores the closing idle waiter rejection", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const shutdown = new AbortController();
  const idle = Promise.withResolvers<void>();
  const stop = mock.fn(() => idle.promise);
  const { receive, errors, hardDeadline } = cancellationHarness(mock, stop, shutdown);
  const first = receive({ id: "first" });
  await nextTurn();
  assert.equal(stop.mock.callCount(), 1);
  shutdown.abort();
  await first;
  idle.reject(new Error("storage closed"));
  hardDeadline.abort();
  mock.timers.tick(300_000);
  await nextTurn();
  assert.equal(stop.mock.callCount(), 1);
  assert.deepEqual(errors, []);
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

test("shutdown immediately stops typing and releases a handler waiting for Discord to send", { timeout: 2000 }, async ({ mock }) => {
  mock.timers.enable({ apis: ["setInterval"] });
  const shutdown = new AbortController();
  const sending = Promise.withResolvers<void>();
  const { receive, typings } = harness({ shutdown: shutdown.signal });
  const active = receive({}, undefined, () => {
    sending.resolve();
    return new Promise(() => {});
  });
  await sending.promise;
  assert.deepEqual(typings, ["channel"]);
  shutdown.abort();
  mock.timers.tick(8_000);
  assert.equal(typings.length, 1);
  await active;
});

const unavailableSnapshot = { ...snapshot, repositories: [{ repo: "owner/repo", unavailable: "HTTP 503" }] };

test("passes snapshots with all repositories unavailable, no events, or partial failures to ask", async () => {
  const unavailable = { repo: "owner/unavailable", unavailable: "HTTP 503" };
  const empty = { repo: "owner/repo", events: [] };
  for (const repositories of [[unavailable], [empty], [empty, unavailable]]) {
    const { receive, questions, replies } = harness({
      subscriptions: new Map([["channel", { repos: repositories.map(({ repo }) => repo), askScope: "scope" }]]),
      fetchActivity: (repos, signal, limit) => fetchProjectActivity(repos, {
        signal, limit, fetcher: async (url) => String(url).includes("/owner/unavailable/")
          ? new Response(null, { status: 503 })
          : Response.json([]),
      }),
    });
    await receive({ content: `<@${botId}> hello` });
    assert.deepEqual(questions.map((input) => input.mode === "repository" && { question: input.question, repositories: input.snapshot.repositories }), [
      { question: "hello", repositories },
    ]);
    assert.equal(replies[0].options.content, "Answer");
  }
});

test("passes a directly referenced legacy GitHub fallback to ask during another outage", async () => {
  const content = "暂时无法获取 GitHub 项目动态，请稍后再试。";
  const { receive, questions, replies } = harness({
    fetchActivity: async () => unavailableSnapshot,
    fetchMessage: async () => ({ ...botMessage, type: MessageType.Reply, content }),
  });
  await receive({ content: "什么意思", reference: botReference, type: MessageType.Reply });
  assert.equal(questions[0].question, "什么意思");
  assert.deepEqual(questions[0].replyHistory, [
    { authorType: "bot", authorId: botId, messageId: botMessage.id, content },
  ]);
  assert.equal(replies[0].options.content, "Answer");
});

test("reports model errors after receiving an unavailable snapshot", async () => {
  const error = new Error("model unavailable");
  const failures: unknown[] = [];
  const { receive, replies } = harness({
    fetchActivity: async () => unavailableSnapshot,
    ask: async () => { throw error; },
    onError: (failure) => failures.push(failure),
  });
  await receive();
  assert.deepEqual(failures, [error]);
  assert.match(replies[0].options.content ?? "", /暂时无法生成回答/);
});

test("reports unexpected fetch errors through the existing error handler", async () => {
  const error = new Error("fetch failed");
  const failures: unknown[] = [];
  const { receive, questions, replies } = harness({
    fetchActivity: async () => { throw error; },
    onError: (failure) => failures.push(failure),
  });
  await receive();
  assert.deepEqual(questions, []);
  assert.deepEqual(failures, [error]);
  assert.match(replies[0].options.content ?? "", /暂时无法生成回答/);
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

test("uses gateway reply history and sends safe usage, busy, and error payloads over Discord REST", { timeout: 2000 }, async ({ mock, signal }) => {
  const client = new Client({ intents: [] });
  const guildId = "123456789012345678";
  const channelId = "123456789012345679";
  const bot = { id: "123456789012345680", username: "Bot", bot: true };
  const person = { id: "123456789012345681", username: "Person" };
  client.user = Reflect.construct(ClientUser, [client, bot]);
  const guild: Guild = Reflect.construct(Guild, [client, { id: guildId, unavailable: true }]);
  client.guilds.cache.set(guild.id, guild);
  const channel: TextChannel = Reflect.construct(TextChannel, [guild, { id: channelId, type: ChannelType.GuildText }, client]);
  client.channels.cache.set(channel.id, channel);
  const baseMessage = { channel_id: channelId, guild_id: guildId, author: person, type: MessageType.Default };
  const cachedAnswer = { ...baseMessage, id: "123456789012345682", content: "Cached answer", author: bot };
  const usageId = "123456789012345683";
  const replyId = "123456789012345684";
  const busyId = "123456789012345685";
  const posted: RESTPostAPIChannelMessageJSONBody[] = [];
  const busySent = Promise.withResolvers<true>();
  const get = mock.method(client.rest, "get", async () => { throw new Error("unexpected REST lookup"); });
  mock.method(client.rest, "post", async (route: string, data?: RequestData) => {
    if (route === Routes.channelTyping(channelId)) return;
    assert.equal(route, Routes.channelMessages(channelId));
    const body = data?.body as RESTPostAPIChannelMessageJSONBody;
    posted.push(body);
    if (body.message_reference?.message_id === busyId) busySent.resolve(true);
    return { ...cachedAnswer, id: String(123456789012345690n + BigInt(posted.length)) };
  });
  function receive(data: Record<string, unknown>) {
    client.emit(Events.MessageCreate, Reflect.construct(Message, [client, { ...baseMessage, ...data }]));
  }

  const modelError = new Error("model failed");
  const errors: unknown[] = [];
  const asked = Promise.withResolvers<true>();
  const answer = Promise.withResolvers<string>();
  const finish = listenForQuestions(client, {
    guildId,
    subscriptions: new Map([[channelId, { repos: ["owner/repo"], askScope: "scope" }]]),
    askChannels: new Set(),
    shutdown: new AbortController().signal,
    fetchActivity: async () => snapshot,
    ask: async ({ replyHistory }) => {
      assert.deepEqual(replyHistory, [{ authorType: "bot", authorId: bot.id, messageId: cachedAnswer.id, content: "Cached answer" }]);
      asked.resolve(true);
      return answer.promise;
    },
    onError: (error) => { errors.push(error); },
  });
  try {
    receive({ id: usageId, content: `<@${bot.id}>` });
    await finish();
    receive({
      id: replyId, content: "More?", type: MessageType.Reply,
      message_reference: { guild_id: guildId, channel_id: channelId, message_id: cachedAnswer.id },
      referenced_message: cachedAnswer,
    });
    assert.equal(await untilAborted(signal, () => asked.promise), true);
    receive({ id: busyId, content: `<@${bot.id}> While waiting` });
    assert.equal(await untilAborted(signal, () => busySent.promise), true);
    answer.reject(modelError);
    await finish();

    assert.equal(get.mock.callCount(), 0);
    assert.deepEqual(errors, [modelError]);
    assert.deepEqual(posted.map(({ message_reference, allowed_mentions }) => [message_reference, allowed_mentions]),
      [usageId, busyId, replyId].map((message_id) => [{ message_id, fail_if_not_exists: false }, { parse: [], replied_user: false }]));
    assert.match(posted[0].content ?? "", /写上你的问题/);
    assert.match(posted[1].content ?? "", /稍后/);
    assert.match(posted[2].content ?? "", /暂时无法生成回答/);
  } finally {
    answer.resolve("Done");
    await client.destroy();
  }
});

test("ask-only Discord gateway ignores reply pings and ordinary text before doing any work", async ({ mock }) => {
  const client = new Client({ intents: [] });
  const guildId = "123456789012345678";
  const channelId = "123456789012345679";
  const bot = { id: "123456789012345680", username: "Bot", bot: true };
  client.user = Reflect.construct(ClientUser, [client, bot]);
  const guild: Guild = Reflect.construct(Guild, [client, { id: guildId, unavailable: true }]);
  client.guilds.cache.set(guild.id, guild);
  const channel: TextChannel = Reflect.construct(TextChannel, [guild, { id: channelId, type: ChannelType.GuildText }, client]);
  client.channels.cache.set(channel.id, channel);
  const history = mock.method(client.rest, "get", async () => assert.fail("unexpected history lookup"));
  const typing = mock.method(channel, "sendTyping", async () => {});
  const activity = mock.fn(async () => snapshot);
  const ask = mock.fn(async () => "普通问答");
  const send = mock.method(Message.prototype, "reply", async () => ({ id: "123456789012345684" }));
  const errors: unknown[] = [];
  const finish = listenForQuestions(client, {
    guildId, subscriptions: new Map(), askChannels: new Set([channelId]), shutdown: new AbortController().signal,
    fetchActivity: activity, ask, onError: (error) => { errors.push(error); },
  });
  const base = {
    channel_id: channelId, guild_id: guildId, author: { id: "123456789012345681", username: "Person" },
    type: MessageType.Default, id: "123456789012345682", content: "你好",
  };
  function receive(fields: Record<string, unknown> = {}) {
    const message: Message<true> = Reflect.construct(Message, [client, { ...base, ...fields }]);
    client.emit(Events.MessageCreate, message);
    return message;
  }
  try {
    receive();
    const reply = receive({
      id: "123456789012345683", type: MessageType.Reply, mentions: [bot],
      message_reference: { guild_id: guildId, channel_id: channelId, message_id: "123456789012345684" },
    });
    assert.equal(reply.mentions.users.has(bot.id), true);
    await finish();
    assert.equal(typing.mock.callCount(), 0);
    assert.equal(ask.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);

    receive({ id: "123456789012345685", content: `<@${bot.id}> 你好` });
    await finish();
    assert.equal(typing.mock.callCount(), 1);
    assert.equal(ask.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 1);
    assert.equal(history.mock.callCount(), 0);
    assert.equal(activity.mock.callCount(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await client.destroy();
  }
});

test("legacy cleanup removes only the guild chat input /ask and is idempotent", async () => {
  const deleted: string[] = [];
  const existing = new Map([
    ["legacy", { name: "ask", type: ApplicationCommandType.ChatInput, delete: async () => { deleted.push("legacy"); existing.delete("legacy"); } }],
    ["other", { name: "help", type: ApplicationCommandType.ChatInput, delete: async () => assert.fail("help must remain") }],
    ["context", { name: "ask", type: ApplicationCommandType.Message, delete: async () => assert.fail("context command must remain") }],
  ]);
  const onError = (error: unknown) => assert.fail(String(error));
  const fetchCommands = async () => existing;
  await removeLegacyAskCommand(fetchCommands, onError);
  await removeLegacyAskCommand(fetchCommands, onError);
  assert.deepEqual(deleted, ["legacy"]);
  assert.deepEqual([...existing.keys()], ["other", "context"]);
  await removeLegacyAskCommand(async () => new Map(), onError);
});

test("legacy cleanup logs fetch and delete failures without throwing", async () => {
  const failures: unknown[] = [];
  const onError = (error: unknown) => { failures.push(error); };
  const fetchError = new Error("fetch failed");
  const deleteError = new Error("delete failed");
  await removeLegacyAskCommand(async () => { throw fetchError; }, onError);
  await removeLegacyAskCommand(async () => new Map([
    ["legacy", { name: "ask", type: ApplicationCommandType.ChatInput, delete: async () => { throw deleteError; } }],
    ["other", { name: "help", type: ApplicationCommandType.ChatInput, delete: async () => assert.fail("help must remain") }],
  ]), onError);
  assert.deepEqual(failures, [fetchError, deleteError]);
});

test("derives a message SQLite path only once and preserves the in-memory SQLite token", () => {
  assert.equal(messageStatePath(":memory:"), ":memory:");
  assert.equal(messageStatePath("discord-ask.sqlite3"), "discord-ask.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom.messages.sqlite3"), "/state/custom.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom.sqlite3"), "/state/custom.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom"), "/state/custom.messages.sqlite3");
  assert.equal(messageStatePath("/state/custom.db"), "/state/custom.db.messages.sqlite3");
});
