import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DiscordAPIError, REST } from "discord.js";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import type { ProjectEvent, ProjectSnapshot } from "./project_agent.ts";
import { AnnouncementRejected, openProjectFeed } from "./project_feed.ts";
import { runProjectPoll } from "./project_poll.ts";

const channelId = "123456789012345678";
const repo = "owner/project";
const fetchedAt = "2026-01-01T00:00:00Z";
const push: ProjectEvent = { id: "push", type: "PushEvent", at: fetchedAt, url: `https://github.com/${repo}` };
const rejection = new AnnouncementRejected(new Error("missing permission"));
const signal = new AbortController().signal;
const childNode = (script: string) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
  cwd: fileURLToPath(new URL(".", import.meta.url)), timeout: 4_000,
});

function snapshot(events: ProjectEvent[], at = fetchedAt): ProjectSnapshot {
  return { fetchedAt: at, repositories: [{ repo, events }] };
}

test("Discord only classifies a final 4xx with no ambiguous REST retry as definitive", async () => {
  const reset = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  for (const attempts of [[400], [403], [404], [408], [500, 403], [reset, 403]] as const) {
    let calls = 0;
    const rest = new REST({
      hashSweepInterval: 0, handlerSweepInterval: 0,
      makeRequest: async () => {
        const status = attempts[calls++];
        if (typeof status !== "number") throw status;
        const response = Response.json({ code: 50013, message: "test failure" }, { status });
        return {
          status, statusText: response.statusText, ok: response.ok, headers: response.headers,
          body: null, bodyUsed: false,
          json: () => response.json(), text: () => response.text(), arrayBuffer: () => response.arrayBuffer(),
        };
      },
    }).setToken("test-token");
    const publish = createAnnouncementPublisher(rest);
    await assert.rejects(publish(channelId, { content: "summary", nonce: "nonce" }, signal), (error) => {
      if (attempts.length === 1 && attempts[0] !== 408) {
        return error instanceof AnnouncementRejected && error.cause instanceof DiscordAPIError;
      }
      return error instanceof DiscordAPIError;
    });
    assert.equal(calls, attempts.length);
  }
});

test("a definitively rejected head allows a newer batch through and still expires during a pause", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-feed-rejected-"));
  const statePath = join(directory, "feed.sqlite3");
  const issue: ProjectEvent = { ...push, id: "issue", type: "IssuesEvent", action: "opened" };
  const sent: string[] = [];
  const options = {
    statePath, channelId, repos: [repo],
    summarize: async ({ events }: { events: ProjectEvent[] }) => events[0].id,
    publish: async ({ content }: { content: string }) => {
      sent.push(content);
      if (content === "push") throw rejection;
    },
    onError: (_repo: string, reason: string) => assert.equal(reason, rejection.name),
  };
  try {
    const feed = openProjectFeed(options);
    try {
      await feed.tick(snapshot([]), signal);
      await feed.tick(snapshot([push]), signal);
      await feed.tick(snapshot([issue, push]), signal);
      assert.deepEqual(sent, ["push", "push", "issue"]);
      assert.equal(feed.hasUnconfirmedSends(), false);
    } finally {
      feed.close();
    }
    const paused = openProjectFeed({ ...options, announcementTypes: [] });
    try {
      await paused.tick(snapshot([], "2026-01-02T00:00:00Z"), signal);
      assert.deepEqual(sent, ["push", "push", "issue"]);
      using store = new DatabaseSync(statePath, { readOnly: true });
      assert.equal(store.prepare("SELECT count(*) AS total FROM pending_announcements").get()?.total, 0);
    } finally {
      paused.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const outcome of ["delivery", "definitive rejection"] as const) {
  test(`a late ${outcome} settles the timed-out attempt while the feed is open`, { timeout: 2_000 }, async () => {
    const shutdown = new AbortController();
    const response = Promise.withResolvers<void>();
    const errors: string[] = [];
    let sent = 0;
    const feed = openProjectFeed({
      statePath: ":memory:", channelId, repos: [repo], publishTimeoutMs: 10,
      summarize: async () => "summary",
      publish: () => { sent++; return response.promise; },
      onError: (_repo, reason) => errors.push(reason),
    });
    using watchdog = setTimeout(() => shutdown.abort(new Error("publish did not time out")), 1_000);
    try {
      await feed.tick(snapshot([]), shutdown.signal);
      await feed.tick(snapshot([push]), shutdown.signal);
      assert.equal(feed.hasUnconfirmedSends(), true);
      assert.deepEqual(errors, ["TimeoutError"]);
      if (outcome === "delivery") response.resolve();
      else response.reject(rejection);
      await nextTurn();
      assert.equal(feed.hasUnconfirmedSends(), false);
      // A definite rejection is eligible for expiry. A success was already deleted.
      const next = outcome === "delivery" ? snapshot([push]) : snapshot([], "2026-01-02T00:00:00Z");
      await feed.tick(next, shutdown.signal);
      assert.equal(sent, 1);
      assert.deepEqual(errors, ["TimeoutError"]);
    } finally {
      feed.close();
    }
  });
}

test("a paused channel retries an unknown send after 60 seconds, even after a definite rejection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-feed-retry-"));
  const statePath = join(directory, "feed.sqlite3");
  const sent: { content: string; nonce: string }[] = [];
  const errors: string[] = [];
  const response = Promise.withResolvers<void>();
  const shutdown = new AbortController();
  const options = {
    statePath, channelId, repos: [repo], publishTimeoutMs: 10,
    summarize: async () => "summary",
    publish: async (message: { content: string; nonce: string }) => {
      sent.push(message);
      if (sent.length === 1) return response.promise;
      if (sent.length === 2) throw rejection;
    },
    onError: (_repo: string, reason: string) => errors.push(reason),
  };
  try {
    const feed = openProjectFeed(options);
    try {
      using watchdog = setTimeout(() => shutdown.abort(new Error("publish did not time out")), 1_000);
      await feed.tick(snapshot([]), shutdown.signal);
      const events = Array.from({ length: 9 }, (_, index) => ({ ...push, id: `push-${index}` }));
      await feed.tick(snapshot(events), shutdown.signal);
    } finally {
      feed.close();
    }
    response.reject(rejection);
    await nextTurn();
    const delays: number[] = [];
    let now = 0;
    await runProjectPoll([{
      channelId, repos: [repo], pollIntervalSeconds: 3_600,
      openFeed: () => openProjectFeed({ ...options, announcementTypes: [] }),
    }], {
      signal: shutdown.signal, now: () => now,
      wait: async (delay) => {
        delays.push(delay);
        using store = new DatabaseSync(statePath, { readOnly: true });
        assert.equal(store.prepare("SELECT count(*) AS total FROM pending_announcements").get()?.total, delays.length === 1 ? 1 : 0);
        if (delays.length === 2) shutdown.abort();
        now += delay;
      },
      fetchActivity: async () => snapshot([], "2026-01-02T00:00:00Z"),
      onOpenError: (_channelId, error) => assert.ifError(error),
      onFetchError: assert.ifError,
      onTickError: assert.ifError,
    });
    assert.deepEqual(delays, [60_000, 3_600_000]);
    assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
    assert.deepEqual(errors, ["TimeoutError", rejection.name]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("signal shutdown exits after cleanup while Discord REST is rate limited", async () => {
  const { stdout } = await childNode(`
    import { writeSync } from 'node:fs';
    import { setImmediate as nextTurn } from 'node:timers/promises';
    import { Client, RESTEvents } from 'discord.js';
    import { exitAfterCleanup } from './bot_shutdown.ts';
    import { createAnnouncementPublisher } from './discord_publish.ts';
    import { openProjectFeed } from './project_feed.ts';

    const shutdown = new AbortController();
    const rateLimited = Promise.withResolvers();
    const client = new Client({ intents: [], rest: {
      offset: 0,
      makeRequest: async (_url, { signal }) => {
        signal.throwIfAborted();
        writeSync(1, 'request\\n');
        return Response.json({ retry_after: 60 }, {
          status: 429, headers: { 'Retry-After': '60', 'X-RateLimit-Global': 'true' },
        });
      },
    } });
    client.rest.setToken('test-token');
    client.rest.once(RESTEvents.RateLimited, () => rateLimited.resolve());
    const publish = createAnnouncementPublisher(client.rest);
    const channelId = '${channelId}';
    const repo = '${repo}';
    const fetchedAt = '${fetchedAt}';
    const feed = openProjectFeed({
      statePath: ':memory:', channelId, repos: [repo], summarize: async () => 'summary',
      publish: (message, signal) => publish(channelId, message, signal),
      onError: (_repo, reason) => { throw new Error(reason); },
    });
    await feed.tick({ fetchedAt, repositories: [{ repo, events: [] }] }, shutdown.signal);
    const tick = feed.tick({ fetchedAt, repositories: [{ repo, events: [
      { id: 'new', type: 'PushEvent', at: fetchedAt, url: 'https://github.com/' + repo },
    ] }] }, shutdown.signal).catch((error) => {
      if (!shutdown.signal.aborted) throw error;
    }).finally(() => { feed.close(); writeSync(1, 'feed closed\\n'); });
    process.once('SIGTERM', () => void exitAfterCleanup(async () => {
      shutdown.abort();
      await Promise.all([tick, client.destroy()]);
      writeSync(1, 'cleanup complete\\n');
    }));
    await Promise.race([rateLimited.promise, tick]);
    await nextTurn();
    process.kill(process.pid, 'SIGTERM');
  `);
  assert.equal(stdout, "request\nfeed closed\ncleanup complete\n");
});

test("shutdown uses its hard deadline if cleanup hangs", async () => {
  await assert.rejects(childNode(`
    import { exitAfterCleanup } from './bot_shutdown.ts';
    await exitAfterCleanup(() => new Promise(() => {}), 30);
  `), { code: 1, stderr: /Bot 关闭超时/ });
});
