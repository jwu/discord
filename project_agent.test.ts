import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { configureBotModels } from "./bot_models.ts";
import { fetchProjectActivity, openProjectAgent, type ProjectSnapshot } from "./project_agent.ts";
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
  const collect = async () => snapshot;
  const onError = (repo: string, reason: string) => errors.push([repo, reason]);
  const feedOptions = { statePath, channelId: "channel", repos: [repo, "owner/first-poll"], collect, onError };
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
        await feed.tick(signal);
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
      await retryFeed.tick(signal);
      await retryFeed.tick(signal);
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
