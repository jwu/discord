import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineDoc, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { configureBotModels } from "./bot_models.ts";
import { readBotSettings } from "./bot_settings.ts";
import { fetchProjectActivity, openProjectAgent, type ProjectSnapshot } from "./project_agent.ts";
import { projectChannels } from "./project_channels.ts";
import { openProjectFeed } from "./project_feed.ts";

const model = { provider: "faux", modelId: "faux-1" };
const fetchedAt = "2026-01-01T00:00:00.000Z";

type ProjectAgent = Awaited<ReturnType<typeof openProjectAgent>>;

async function withAgent(statePath: string, responses: FauxResponseStep[], run: (agent: ProjectAgent) => Promise<void>) {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const agent = await openProjectAgent({ statePath, models, model });
  try {
    await run(agent);
  } finally {
    await agent.close();
  }
}

test("Magpie uses its local chat endpoint and verifies the requested model without an OpenAI key", async () => {
  const env = { DISCORD_MODEL_PROVIDER: "magpie" };
  const fakeFetch: typeof fetch = async (url, options) => {
    assert.equal(url, "http://127.0.0.1:3425/v1/models");
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer magpie");
    return Response.json({ data: [{
      id: "group/workhorse",
      context_window: 64_000,
      max_output_tokens: 8_000,
      reasoning: true,
    }] });
  };
  const { models, model } = await configureBotModels(env, fakeFetch);
  assert.deepEqual(model, { provider: "magpie", modelId: "group/workhorse" });
  const configuredModel = models.getModel(model.provider, model.modelId);
  assert.equal(configuredModel?.api, "openai-completions");
  assert.equal(configuredModel?.contextWindow, 64_000);
  assert.equal(configuredModel?.maxTokens, 8_000);
  await assert.rejects(
    configureBotModels({ ...env, DISCORD_ASK_MODEL: "unknown-model" }, fakeFetch),
    /Magpie 没有提供模型 unknown-model/,
  );
  const hiddenLuna = await configureBotModels({
    ...env,
    DISCORD_ASK_MODEL: "codex/gpt-6-luna",
    MAGPIE_ALLOW_UNLISTED_MODEL: "true",
  }, fakeFetch);
  assert.deepEqual(hiddenLuna.model, { provider: "magpie", modelId: "codex/gpt-6-luna" });
  assert.equal(hiddenLuna.models.getModel("magpie", "codex/gpt-6-luna")?.api, "openai-completions");
});

test("message requests deduplicate across restart and keep messages and users separate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-ask-"));
  const statePath = join(directory, "agent.sqlite3");
  const request = {
    sessionKey: "guild:channel:user:scope:message-1",
    requestId: "message-1",
    question: "What's new?",
    snapshot: { fetchedAt, repositories: [{ repo: "owner/project", events: [] }] },
    replyHistory: [],
    signal: AbortSignal.timeout(10_000),
  };
  try {
    await withAgent(statePath, [fauxAssistantMessage([fauxText("first answer")])], async (agent) => {
      assert.equal(await agent.ask(request), "first answer");
    });
    const isolatedAnswer: FauxResponseFactory = (context) => {
      assert.equal(context.messages.filter((message) => message.role === "user").length, 1);
      assert.doesNotMatch(JSON.stringify(context.messages), /first answer/);
      return fauxAssistantMessage([fauxText("isolated answer")]);
    };
    await withAgent(statePath, [isolatedAnswer, isolatedAnswer], async (agent) => {
      assert.equal(await agent.ask(request), "first answer");
      assert.equal(await agent.ask({
        ...request, sessionKey: "guild:channel:user:scope:message-2", requestId: "message-2", question: "Any more details?",
      }), "isolated answer");
      assert.equal(await agent.ask({ ...request, sessionKey: "guild:channel:other-user:scope:message-1" }), "isolated answer");
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stores independent keyed sessions and replaces a missing legacy conversation without affecting other keys", async ({ mock }) => {
  const directory = await mkdtemp(join(tmpdir(), "discord-session-index-"));
  const statePath = join(directory, "agent.sqlite3");
  const legacySession = "guild:channel:user:scope:legacy";
  const missingSession = "guild:channel:user:scope:missing";
  const missingId = 100_000 as ConversationId;
  const newSession = "guild:channel:user:scope:new";
  const warn = mock.method(console, "warn", () => {});
  const legacyIndex = defineDoc<Record<string, ConversationId>>({
    kind: "discord.ask-conversations", version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({}), checkpointWhen: () => false,
  });
  try {
    const storage = await openNodeSqliteStorage(statePath);
    const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
    let previousId: ConversationId;
    try {
      const root = await harness.root(BACKGROUND_CONTEXT);
      previousId = await root.commit(async (tx) => {
        const index = await tx.doc(legacyIndex, root.id);
        const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
        index[legacySession] = id;
        index[missingSession] = missingId;
        return id;
      }, BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }

    await withAgent(statePath, [fauxAssistantMessage("Recovered"), fauxAssistantMessage("Existing"), fauxAssistantMessage("New")], async (agent) => {
      const request = {
        question: "What changed?",
        snapshot: { fetchedAt, repositories: [{ repo: "owner/project", events: [] }] },
        replyHistory: [],
        signal: AbortSignal.timeout(10_000),
      };
      assert.equal(await agent.ask({ ...request, sessionKey: missingSession, requestId: "missing" }), "Recovered");
      assert.equal(await agent.ask({ ...request, sessionKey: legacySession, requestId: "legacy" }), "Existing");
      assert.equal(await agent.ask({ ...request, sessionKey: newSession, requestId: "new" }), "New");
      assert.equal(await agent.ask({ ...request, sessionKey: missingSession, requestId: "missing" }), "Recovered");
    });
    assert.equal(warn.mock.callCount(), 1);
    assert.ok(String(warn.mock.calls[0].arguments[0]).includes(missingSession));

    const db = new DatabaseSync(statePath, { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT json_extract(documents.key_value, '$') AS key, document_revisions.content AS content
        FROM documents JOIN document_revisions ON documents.id = document_revisions.document_id
        WHERE documents.kind = ? AND documents.family = 1
        ORDER BY documents.key_value
      `).all(JSON.stringify("discord.session-conversation"));
      assert.deepEqual(rows.map(({ key }) => key), [legacySession, missingSession, newSession]);
      const ids = rows.map(({ content }) => JSON.parse(String(content)).id);
      assert.equal(ids[0], previousId);
      assert.ok(!ids.includes(missingId));
      assert.equal(new Set(ids).size, 3);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the shared agent announces only new events and retries a saved Discord send after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-feed-"));
  const agentPath = join(directory, "agent.sqlite3");
  const statePath = join(directory, "github-discord.sqlite3");
  const repo = "owner/project";
  const signal = AbortSignal.timeout(10_000);
  const url = `https://github.com/${repo}`;
  const snapshot: ProjectSnapshot = {
    fetchedAt,
    repositories: [
      { repo, events: [
        { id: "newest", type: "IssuesEvent", action: "opened", at: fetchedAt, url },
        { id: "ignored", type: "PullRequestEvent", action: "labeled", at: fetchedAt, url },
        { id: "newer", type: "PushEvent", at: fetchedAt, url },
        { id: "from-python", type: "PushEvent", at: fetchedAt, url },
      ] },
      { repo: "owner/first-poll", events: [{ id: "baseline", type: "PushEvent", at: fetchedAt, url: "https://github.com/owner/first-poll" }] },
    ],
  };
  const outputs: { content: string; nonce: string }[] = [];
  const errors: [repo: string, reason: string][] = [];
  const onError = (repo: string, reason: string) => errors.push([repo, reason]);
  const feedOptions = { statePath, channelId: "channel", repos: [repo, "owner/first-poll"], onError };
  try {
    const legacy = new DatabaseSync(statePath);
    try {
      legacy.exec(`
        CREATE TABLE repositories (name TEXT PRIMARY KEY);
        CREATE TABLE seen (id TEXT PRIMARY KEY);
        INSERT INTO repositories VALUES ('owner/project');
        INSERT INTO seen VALUES ('from-python');
      `);
    } finally {
      legacy.close();
    }
    const announcement: FauxResponseFactory = (context) => {
      const input = JSON.stringify(context.messages);
      assert.match(input, /newEvents/);
      assert.match(input, /newer.*newest/);
      assert.doesNotMatch(input, /from-python|ignored|baseline/);
      return fauxAssistantMessage([fauxText("project announcement")]);
    };
    const reply: FauxResponseFactory = (context) => {
      const input = context.messages.findLast(({ role }) => role === "user")?.content;
      assert.ok(typeof input === "string");
      assert.deepEqual(JSON.parse(input), {
        question: "What changed?",
        githubSnapshot: snapshot,
        replyHistory: [{ authorType: "user", authorId: "user", messageId: "message-1", content: "Earlier question" }],
      });
      assert.doesNotMatch(JSON.stringify(context.messages), /project announcement/);
      return fauxAssistantMessage([fauxText("project answer")]);
    };
    await withAgent(agentPath, [announcement, reply], async (agent) => {
      const feed = openProjectFeed({
        ...feedOptions,
        summarize: agent.summarize,
        publish: async (message) => {
          outputs.push(message);
          throw new Error("Discord response lost");
        },
      });
      try {
        await feed.tick(snapshot, signal);
        assert.equal(await agent.ask({
          sessionKey: "guild:channel:user:scope:message-2",
          requestId: "message-2",
          question: "What changed?",
          snapshot,
          replyHistory: [{ authorType: "user", authorId: "user", messageId: "message-1", content: "Earlier question" }],
          signal,
        }), "project answer");
      } finally {
        feed.close();
      }
    });
    const retryFeed = openProjectFeed({
      ...feedOptions,
      summarize: async () => assert.fail("a saved summary should not call the model again"),
      publish: async (message) => outputs.push(message),
    });
    try {
      await retryFeed.tick(snapshot, signal);
      await retryFeed.tick(snapshot, signal);
    } finally {
      retryFeed.close();
    }
    assert.equal(errors.length, 1);
    assert.equal(outputs.length, 2);
    assert.equal(outputs[0].content, "project announcement");
    assert.ok(outputs[0].nonce);
    assert.deepEqual(outputs[1], outputs[0]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("channel subscriptions preserve legacy feed state and scope ask history to the repository set", () => {
  const legacy = "123456789012345678";
  const extra = "123456789012345679";
  const env = { DISCORD_CHANNEL_ID: legacy, GITHUB_REPOS: "Owner/Legacy", STATE_PATH: "/state/feed.sqlite3" };
  const subscriptions = projectChannels({
    ...env,
    DISCORD_CHANNEL_REPOS: JSON.stringify({ [extra]: [" Owner/Extra ", "owner/extra", "owner/shared"] }),
  });
  assert.deepEqual(subscriptions.get(legacy), projectChannels(env).get(legacy));
  assert.equal(subscriptions.get(legacy)?.feedStatePath, "/state/feed.sqlite3");
  assert.equal(subscriptions.get(extra)?.feedStatePath, `/state/feed.${extra}.sqlite3`);
  assert.deepEqual(subscriptions.get(extra)?.repos, ["owner/extra", "owner/shared"]);
  const reordered = projectChannels({
    ...env,
    DISCORD_CHANNEL_REPOS: JSON.stringify({ [extra]: ["owner/shared", "owner/extra"] }),
  });
  assert.equal(subscriptions.get(extra)?.askScope, reordered.get(extra)?.askScope);
  const filtered = projectChannels({}, { [extra]: { repos: ["owner/extra", "owner/shared"], events: ["issues", "issues"] } });
  assert.equal(filtered.get(extra)?.askScope, subscriptions.get(extra)?.askScope);
  assert.deepEqual(filtered.get(extra)?.announcementTypes, ["IssuesEvent"]);
  for (const events of [["commits"], "push", null]) {
    assert.throws(() => projectChannels({}, { [extra]: { repos: ["owner/shared"], events } }), /events 必须是数组/);
  }
  const narrowed = projectChannels({
    ...env,
    DISCORD_CHANNEL_REPOS: JSON.stringify({ [extra]: ["owner/shared"] }),
  });
  assert.notEqual(subscriptions.get(extra)?.askScope, narrowed.get(extra)?.askScope);
  assert.throws(() => projectChannels({
    ...env,
    DISCORD_CHANNEL_REPOS: JSON.stringify({ [legacy]: ["owner/shared"] }),
  }), /重复配置/);
  assert.throws(() => projectChannels({
    DISCORD_CHANNEL_REPOS: JSON.stringify({ [extra]: [] }),
  }), /至少一个有效的/);
});

test("settings.json supplies subscriptions, native JSON values, and model credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-settings-"));
  const file = join(directory, "settings.json");
  const channel = "123456789012345678";
  const settings = {
    DISCORD_BOT_TOKEN: "test-bot-token",
    DISCORD_GUILD_ID: "123456789012345679",
    DISCORD_CHANNEL_REPOS: { [channel]: { repos: ["owner/project"], events: ["pull_request"] } },
    DISCORD_MODEL_PROVIDER: "openai",
    OPENAI_API_KEY: "test-model-key-from-file",
    POLL_INTERVAL_SECONDS: 60,
    ANNOUNCEMENT_MAX_AGE_MINUTES: 75,
    MAGPIE_ALLOW_UNLISTED_MODEL: false,
    STATE_PATH: join(directory, "feed.sqlite3"),
  };
  try {
    assert.throws(() => readBotSettings(file), /无法读取/);
    await writeFile(file, JSON.stringify(settings));
    const { env, channelRepos } = readBotSettings(file);
    assert.equal(env.DISCORD_BOT_TOKEN, settings.DISCORD_BOT_TOKEN);
    assert.equal(env.POLL_INTERVAL_SECONDS, "60");
    assert.equal(env.ANNOUNCEMENT_MAX_AGE_MINUTES, "75");
    assert.equal(env.MAGPIE_ALLOW_UNLISTED_MODEL, "false");
    const route = projectChannels(env, channelRepos).get(channel);
    assert.deepEqual(route?.repos, ["owner/project"]);
    assert.deepEqual(route?.announcementTypes, ["PullRequestEvent"]);
    assert.equal(route?.feedStatePath, join(directory, `feed.${channel}.sqlite3`));
    const { models } = await configureBotModels(env);
    assert.equal((await models.getAuth("openai"))?.auth.apiKey, settings.OPENAI_API_KEY);
    await writeFile(file, JSON.stringify({ ...settings, DISCORD_GUILD_ID: 123456 }));
    assert.throws(() => readBotSettings(file), /DISCORD_GUILD_ID 必须是字符串/);
    await writeFile(file, JSON.stringify({ ...settings, ANNOUNCEMENT_MAX_AGE_MINUTES: "75" }));
    assert.throws(() => readBotSettings(file), /ANNOUNCEMENT_MAX_AGE_MINUTES 必须是整数/);
    await writeFile(file, JSON.stringify({ ...settings, DISCORD_CHANNEL_ID: channel }));
    assert.throws(() => readBotSettings(file), /未知的配置字段/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a subscription file supplies the routes while retaining the existing channel state path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-channel-config-"));
  const existing = "123456789012345678";
  const additional = "123456789012345679";
  const file = join(directory, "channels.json");
  const env = {
    DISCORD_CHANNEL_ID: existing,
    GITHUB_REPOS: "owner/legacy",
    STATE_PATH: join(directory, "feed.sqlite3"),
    DISCORD_CHANNEL_REPOS_FILE: file,
  };
  try {
    assert.throws(() => projectChannels(env), /无法读取 DISCORD_CHANNEL_REPOS_FILE/);
    await writeFile(file, JSON.stringify({ [existing]: ["owner/current"], [additional]: ["owner/shared"] }, null, 2));
    const routes = projectChannels(env);
    assert.deepEqual([...routes.keys()], [existing, additional]);
    assert.deepEqual(routes.get(existing)?.repos, ["owner/current"]);
    assert.equal(routes.get(existing)?.feedStatePath, env.STATE_PATH);
    assert.equal(routes.get(additional)?.feedStatePath, join(directory, `feed.${additional}.sqlite3`));
    assert.throws(() => projectChannels({ ...env, DISCORD_CHANNEL_REPOS: '{}' }), /只能设置一个/);
    assert.throws(() => projectChannels({ ...env, DISCORD_CHANNEL_ID: "123456789012345680" }), /必须包含 DISCORD_CHANNEL_ID/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("overlapping subscriptions filter announcements per channel and keep deduplication independent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-routes-"));
  const first = "123456789012345678";
  const second = "123456789012345679";
  const paused = "123456789012345680";
  const shared = "owner/shared";
  const privateRepo = "owner/private";
  const routes = projectChannels({ STATE_PATH: join(directory, "feed.sqlite3") }, {
    [first]: [shared, privateRepo],
    [second]: { repos: [shared], events: ["issues", "push"] },
    [paused]: { repos: [shared], events: [] },
  });
  const outputs: { channel: string; content: string; nonce: string }[] = [];
  const signal = AbortSignal.timeout(10_000);
  const feeds: ReturnType<typeof openProjectFeed>[] = [];
  try {
    for (const [channel, { repos, feedStatePath, announcementTypes }] of routes) {
      feeds.push(openProjectFeed({
        statePath: feedStatePath,
        channelId: channel,
        repos,
        announcementTypes,
        summarize: async ({ repo, events }) => `${repo}: ${events.map(({ type }) => type).join(", ")}`,
        publish: async (message) => outputs.push({ channel, ...message }),
        onError: (repo, reason) => assert.fail(`${repo}: ${reason}`),
      }));
    }
    const baseline: ProjectSnapshot = {
      fetchedAt,
      repositories: [shared, privateRepo].map((repo) => ({ repo, events: [] })),
    };
    const snapshot: ProjectSnapshot = {
      fetchedAt,
      repositories: [
        { repo: shared, events: [
          { id: "release", type: "ReleaseEvent", action: "published", at: fetchedAt, url: `https://github.com/${shared}` },
          { id: "label", type: "IssuesEvent", action: "labeled", at: fetchedAt, url: `https://github.com/${shared}` },
          { id: "pr", type: "PullRequestEvent", action: "closed", at: fetchedAt, url: `https://github.com/${shared}` },
          { id: "issue", type: "IssuesEvent", action: "opened", at: fetchedAt, url: `https://github.com/${shared}` },
          { id: "push", type: "PushEvent", at: fetchedAt, url: `https://github.com/${shared}` },
        ] },
        { repo: privateRepo, events: [{ id: "private-push", type: "PushEvent", at: fetchedAt, url: `https://github.com/${privateRepo}` }] },
      ],
    };
    for (const feed of feeds) await feed.tick(baseline, signal);
    assert.equal(outputs.length, 0);
    for (const feed of feeds) await feed.tick(snapshot, signal);
    for (const feed of feeds) await feed.tick(snapshot, signal);
    assert.deepEqual(outputs.map(({ channel, content }) => [channel, content]), [
      [first, `${shared}: PushEvent, IssuesEvent, PullRequestEvent, ReleaseEvent`],
      [first, `${privateRepo}: PushEvent`],
      [second, `${shared}: PushEvent, IssuesEvent`],
    ]);
    assert.notEqual(outputs[0].nonce, outputs[2].nonce);
  } finally {
    for (const feed of feeds) feed.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("narrowing a subscription removes excluded queued events and regenerates mixed summaries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-filter-queue-"));
  const agentPath = join(directory, "agent.sqlite3");
  const statePath = join(directory, "feed.sqlite3");
  const repo = "owner/project";
  const pushOnly = "owner/push-only";
  const url = `https://github.com/${repo}`;
  const signal = AbortSignal.timeout(10_000);
  const baseline: ProjectSnapshot = { fetchedAt, repositories: [{ repo, events: [] }, { repo: pushOnly, events: [] }] };
  const snapshot: ProjectSnapshot = { fetchedAt, repositories: [
    { repo, events: [
      { id: "kept-issue", type: "IssuesEvent", action: "opened", at: fetchedAt, url },
      { id: "excluded-push", type: "PushEvent", at: fetchedAt, url },
    ] },
    { repo: pushOnly, events: [{ id: "only-push", type: "PushEvent", at: fetchedAt, url: `https://github.com/${pushOnly}` }] },
  ] };
  const failures: string[] = [];
  const attempts: { content: string; nonce: string }[] = [];
  const options = { statePath, channelId: "channel", repos: [repo, pushOnly], onError: (name: string) => failures.push(name) };
  try {
    await withAgent(agentPath, [fauxAssistantMessage([fauxText("old mixed summary")]), fauxAssistantMessage([fauxText("old push summary")])], async (agent) => {
      const feed = openProjectFeed({
        ...options,
        summarize: agent.summarize,
        publish: async (message) => {
          attempts.push(message);
          throw new Error("Discord send failed");
        },
      });
      try {
        await feed.tick(baseline, signal);
        await feed.tick(snapshot, signal);
      } finally {
        feed.close();
      }
    });
    assert.deepEqual(failures, [repo, pushOnly]);

    await withAgent(agentPath, [(context) => {
      const messages = JSON.stringify(context.messages);
      assert.match(messages, /kept-issue/);
      assert.doesNotMatch(messages, /excluded-push|old mixed summary/);
      return fauxAssistantMessage([fauxText("only issue summary")]);
    }], async (agent) => {
      const feed = openProjectFeed({
        ...options, announcementTypes: ["IssuesEvent"], summarize: agent.summarize,
        publish: async (message) => attempts.push(message),
      });
      try {
        await feed.tick(snapshot, signal);
      } finally {
        feed.close();
      }
    });
    const restored = openProjectFeed({
      ...options,
      summarize: async () => assert.fail("previously seen events should stay seen"),
      publish: async (message) => attempts.push(message),
    });
    try {
      await restored.tick(snapshot, signal);
    } finally {
      restored.close();
    }
    assert.deepEqual(failures, [repo, pushOnly]);
    assert.deepEqual(attempts.map(({ content }) => content), ["old mixed summary", "old push summary", "only issue summary"]);
    assert.notEqual(attempts[0].nonce, attempts[2].nonce);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("broadcasts skip old GitHub events and discard an expired part of a batch on retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-feed-age-"));
  const statePath = join(directory, "feed.sqlite3");
  const repo = "owner/project";
  const url = `https://github.com/${repo}`;
  const signal = AbortSignal.timeout(10_000);
  const snapshot: ProjectSnapshot = { fetchedAt: "2026-01-02T00:00:00Z", repositories: [{ repo, events: [
    { id: "recent", type: "PushEvent", at: "2026-01-01T23:50:00Z", url },
    { id: "at-original-cutoff", type: "PushEvent", at: "2026-01-01T23:00:00Z", url },
    { id: "old-unseen-push", type: "PushEvent", at: "2025-12-31T00:00:00Z", url },
    { id: "unknown-time", type: "PushEvent", url },
  ] }] };
  const requests: string[][] = [];
  const attempts: string[] = [];
  const errors: string[] = [];
  const options = {
    statePath, channelId: "channel", repos: [repo],
    summarize: async ({ events }: { events: { id: string }[] }) => {
      const ids = events.map(({ id }) => id);
      requests.push(ids);
      return ids.join(",");
    },
    onError: (_repo: string, reason: string) => errors.push(reason),
  };
  try {
    const first = openProjectFeed({
      ...options,
      publish: async ({ content }) => {
        attempts.push(content);
        throw new Error("Discord send failed");
      },
    });
    try {
      await first.tick({ fetchedAt, repositories: [{ repo, events: [] }] }, signal);
      await first.tick(snapshot, signal);
    } finally {
      first.close();
    }
    const retry = openProjectFeed({ ...options, maxEventAgeMinutes: 30, publish: async ({ content }) => attempts.push(content) });
    try {
      const later = { ...snapshot, fetchedAt: "2026-01-02T00:20:00Z" };
      await retry.tick(later, signal);
      await retry.tick(later, signal);
    } finally {
      retry.close();
    }
    assert.deepEqual(requests, [["at-original-cutoff", "recent"], ["recent"]]);
    assert.deepEqual(attempts, ["at-original-cutoff,recent", "recent"]);
    assert.deepEqual(errors, ["Error"]);
    const store = new DatabaseSync(statePath, { readOnly: true });
    try {
      assert.equal(store.prepare("SELECT count(*) AS total FROM seen").get()?.total, 4);
      assert.equal(store.prepare("SELECT count(*) AS total FROM pending_announcements").get()?.total, 0);
    } finally {
      store.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitHub comments retain their targets and only opted-in created comments are announced", async () => {
  const repo = "owner/project";
  const base = `https://github.com/${repo}`;
  const sha = "a".repeat(40);
  const snapshot = await fetchProjectActivity([repo], { fetcher: async () => Response.json([
    { id: "issue", type: "IssueCommentEvent", created_at: fetchedAt, payload: {
      action: "created", issue: { number: 7 }, comment: { id: 21, body: " Issue details " },
    } },
    { id: "discussion", type: "IssueCommentEvent", created_at: fetchedAt, payload: {
      action: "created", issue: { number: 8, pull_request: {} }, comment: { id: 22, body: "PR discussion" },
    } },
    { id: "inline", type: "PullRequestReviewCommentEvent", created_at: fetchedAt, payload: {
      action: "created", pull_request: { number: 8 }, comment: { id: 23, body: "Inline review", path: "src/bot.ts" },
    } },
    { id: "commit", type: "CommitCommentEvent", created_at: fetchedAt, payload: {
      action: "created", comment: { id: 24, body: "x".repeat(1100), commit_id: sha },
    } },
    { id: "edited", type: "IssueCommentEvent", created_at: fetchedAt, payload: {
      action: "edited", issue: { number: 7 }, comment: { id: 21, body: "Edited text" },
    } },
  ]) });
  const [activity] = snapshot.repositories;
  assert.ok("events" in activity);
  assert.deepEqual(activity.events.map(({ url, commentTarget }) => [url, commentTarget]), [
    [`${base}/issues/7#issuecomment-21`, "issue"],
    [`${base}/pull/8#issuecomment-22`, "pull_request"],
    [`${base}/pull/8#discussion_r23`, "pull_request"],
    [`${base}/commit/${sha}#commitcomment-24`, "commit"],
    [`${base}/issues/7#issuecomment-21`, "issue"],
  ]);
  assert.equal(activity.events[0].commentBody, "Issue details");
  assert.equal(activity.events[2].filePath, "src/bot.ts");
  assert.equal(activity.events[3].commentBody?.length, 1000);

  const defaultChannel = "123456789012345678";
  const commentChannel = "123456789012345679";
  const subscriptions = projectChannels({ STATE_PATH: ":memory:" }, {
    [defaultChannel]: [repo],
    [commentChannel]: { repos: [repo], events: ["issue_comment", "pull_request_review_comment", "commit_comment"] },
  });
  const published: { channel: string; content: string }[] = [];
  const signal = AbortSignal.timeout(10_000);
  for (const [channelId, route] of subscriptions) {
    const feed = openProjectFeed({
      statePath: route.feedStatePath, channelId, repos: route.repos, announcementTypes: route.announcementTypes,
      summarize: async ({ events }) => events.map(({ id }) => id).join(","),
      publish: async ({ content }) => published.push({ channel: channelId, content }),
      onError: (name, reason) => assert.fail(`${name}: ${reason}`),
    });
    try {
      await feed.tick({ fetchedAt, repositories: [{ repo, events: [] }] }, signal);
      await feed.tick({ ...snapshot, fetchedAt }, signal);
      await feed.tick({ ...snapshot, fetchedAt }, signal);
    } finally {
      feed.close();
    }
  }
  assert.deepEqual(published, [{ channel: commentChannel, content: "commit,inline,discussion,issue" }]);
});

test("GitHub activity includes source links and distinguishes unavailable repositories", async () => {
  const fakeFetch: typeof fetch = async (url, options) => {
    assert.equal(options?.redirect, "error");
    assert.ok(typeof url === "string");
    if (url.includes("/missing/")) return new Response(null, { status: 404 });
    assert.equal(url, "https://api.github.com/repos/owner/project/events?per_page=30");
    return Response.json([
      { id: "1", type: "PullRequestEvent", payload: { action: "closed", number: 12, pull_request: { merged: true } } },
      { id: "2", type: "ReleaseEvent", payload: { release: { tag_name: "stable/v1" } } },
      { id: "3", type: "WatchEvent", payload: {} },
      { type: "PushEvent", payload: {} },
      { id: "5", type: "PushEvent", payload: null },
    ]);
  };
  const { repositories } = await fetchProjectActivity(["owner/project", "owner/missing"], { fetcher: fakeFetch });
  const [project, missing] = repositories;
  assert.ok("events" in project);
  assert.equal(project.events.length, 2);
  assert.equal(project.events[0].merged, true);
  assert.equal(project.events[0].url, "https://github.com/owner/project/pull/12");
  assert.equal(project.events[1].url, "https://github.com/owner/project/releases/tag/stable%2Fv1");
  assert.deepEqual(missing, { repo: "owner/missing", unavailable: "HTTP 404" });
});
