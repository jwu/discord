import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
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

test("conversations survive restart, deduplicate requests, and keep users separate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-ask-"));
  const statePath = join(directory, "agent.sqlite3");
  const request = {
    sessionKey: "guild:channel:user",
    requestId: "interaction-1",
    question: "What's new?",
    snapshot: { fetchedAt, repositories: [{ repo: "owner/project", events: [] }] },
    signal: AbortSignal.timeout(10_000),
  };
  try {
    await withAgent(statePath, [fauxAssistantMessage([fauxText("first answer")])], async (agent) => {
      assert.equal(await agent.ask(request), "first answer");
    });
    const followUp: FauxResponseFactory = (context) => {
      assert.equal(context.messages.filter((message) => message.role === "user").length, 2);
      assert.match(JSON.stringify(context.messages), /first answer/);
      return fauxAssistantMessage([fauxText("follow-up answer")]);
    };
    const newUser: FauxResponseFactory = (context) => {
      assert.equal(context.messages.filter((message) => message.role === "user").length, 1);
      assert.doesNotMatch(JSON.stringify(context.messages), /first answer/);
      return fauxAssistantMessage([fauxText("new user answer")]);
    };
    await withAgent(statePath, [followUp, newUser], async (agent) => {
      assert.equal(await agent.ask(request), "first answer");
      assert.equal(await agent.ask({ ...request, requestId: "interaction-2", question: "Any more details?" }), "follow-up answer");
      assert.equal(await agent.ask({ ...request, sessionKey: "guild:channel:other-user" }), "new user answer");
    });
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
        { id: "newest", type: "IssuesEvent", action: "opened", url },
        { id: "ignored", type: "PullRequestEvent", action: "labeled", url },
        { id: "newer", type: "PushEvent", url },
        { id: "from-python", type: "PushEvent", url },
      ] },
      { repo: "owner/first-poll", events: [{ id: "baseline", type: "PushEvent", url: "https://github.com/owner/first-poll" }] },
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
      assert.match(JSON.stringify(context.messages), /What changed/);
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
          sessionKey: "guild:channel:user",
          requestId: "ask-1",
          question: "What changed?",
          snapshot,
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
    DISCORD_CHANNEL_ID: channel,
    DISCORD_CHANNEL_REPOS: { [channel]: ["owner/project"] },
    DISCORD_MODEL_PROVIDER: "openai",
    OPENAI_API_KEY: "test-model-key-from-file",
    POLL_INTERVAL_SECONDS: 60,
    MAGPIE_ALLOW_UNLISTED_MODEL: false,
    STATE_PATH: join(directory, "feed.sqlite3"),
  };
  try {
    assert.throws(() => readBotSettings(file), /无法读取/);
    await writeFile(file, JSON.stringify(settings));
    const { env, channelRepos } = readBotSettings(file);
    assert.equal(env.DISCORD_BOT_TOKEN, settings.DISCORD_BOT_TOKEN);
    assert.equal(env.POLL_INTERVAL_SECONDS, "60");
    assert.equal(env.MAGPIE_ALLOW_UNLISTED_MODEL, "false");
    const route = projectChannels(env, channelRepos).get(channel);
    assert.deepEqual(route?.repos, ["owner/project"]);
    assert.equal(route?.feedStatePath, settings.STATE_PATH);
    const { models } = await configureBotModels(env);
    assert.equal((await models.getAuth("openai"))?.auth.apiKey, settings.OPENAI_API_KEY);
    await writeFile(file, JSON.stringify({ ...settings, DISCORD_GUILD_ID: 123456 }));
    assert.throws(() => readBotSettings(file), /DISCORD_GUILD_ID 必须是字符串/);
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

test("a shared repository announces once per subscribed channel while other events stay in their own channel", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-routes-"));
  const first = "123456789012345678";
  const second = "123456789012345679";
  const shared = "owner/shared";
  const privateRepo = "owner/private";
  const routes = projectChannels({
    STATE_PATH: join(directory, "feed.sqlite3"),
    DISCORD_CHANNEL_REPOS: JSON.stringify({ [first]: [shared, privateRepo], [second]: [shared] }),
  });
  const outputs: { channel: string; content: string; nonce: string }[] = [];
  const signal = AbortSignal.timeout(10_000);
  const feeds: ReturnType<typeof openProjectFeed>[] = [];
  try {
    for (const [channel, { repos, feedStatePath }] of routes) {
      feeds.push(openProjectFeed({
        statePath: feedStatePath,
        channelId: channel,
        repos,
        summarize: async ({ repo }) => repo,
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
      repositories: [shared, privateRepo].map((repo) => ({ repo, events: [
        { id: repo, type: "PushEvent", url: `https://github.com/${repo}` },
      ] })),
    };
    for (const feed of feeds) await feed.tick(baseline, signal);
    assert.equal(outputs.length, 0);
    for (const feed of feeds) await feed.tick(snapshot, signal);
    for (const feed of feeds) await feed.tick(snapshot, signal);
    assert.deepEqual(outputs.map(({ channel, content }) => [channel, content]), [
      [first, shared], [first, privateRepo], [second, shared],
    ]);
    assert.notEqual(outputs[0].nonce, outputs[2].nonce);
  } finally {
    for (const feed of feeds) feed.close();
    await rm(directory, { recursive: true, force: true });
  }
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
