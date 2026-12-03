import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DiscordAPIError, REST } from "discord.js";
import { BOT_READY_MARKER, logReady } from "./bot_ready.ts";
import { createAnnouncementPublisher } from "./discord_publish.ts";
import type { ProjectEvent, ProjectSnapshot } from "./project_agent.ts";
import { AnnouncementRejected, openProjectFeed } from "./project_feed.ts";
import { pollProjectChannels, runProjectPoll } from "./project_poll.ts";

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

test("Discord only classifies a terminal 4xx with no ambiguous REST retry as definitive", async () => {
  const reset = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const disconnected = new Error("disconnected without a response");
  const cases: { attempts: (number | Error)[]; definitive: boolean; truncated?: boolean }[] = [
    { attempts: [400], definitive: true },
    { attempts: [403], definitive: true, truncated: true },
    { attempts: [404], definitive: true },
    { attempts: [408], definitive: false },
    { attempts: [500, 403], definitive: false },
    { attempts: [reset, 403], definitive: false },
    { attempts: [500, 429, 403], definitive: false },
    { attempts: [429, 403], definitive: true },
    { attempts: [429, disconnected], definitive: false },
  ];
  for (const { attempts, definitive, truncated } of cases) {
    let calls = 0;
    const rest = new REST({
      offset: 0, hashSweepInterval: 0, handlerSweepInterval: 0,
      makeRequest: async () => {
        const status = attempts[calls++];
        if (typeof status !== "number") throw status;
        const response = new Response(truncated ? '{"code":' : '{"code":50013,"message":"test failure"}', {
          status, headers: { "Content-Type": "application/json", "Retry-After": "0.001" },
        });
        return {
          status, statusText: response.statusText, ok: response.ok, headers: response.headers,
          body: null, bodyUsed: false,
          json: () => response.json(), text: () => response.text(), arrayBuffer: () => response.arrayBuffer(),
        };
      },
    }).setToken("test-token");
    const publish = createAnnouncementPublisher(rest);
    await assert.rejects(publish(channelId, { content: "summary", nonce: "nonce" }, signal), (error) => {
      const rejected = error instanceof AnnouncementRejected;
      const cause = rejected ? error.cause : error;
      assert.equal(rejected, definitive);
      const last = attempts.at(-1);
      if (truncated) assert.ok(cause instanceof SyntaxError);
      else if (typeof last === "number") assert.ok(cause instanceof DiscordAPIError);
      else assert.equal(cause, last);
      return true;
    });
    assert.equal(calls, attempts.length);
  }
});

test("announcements suppress link preview cards", async () => {
  const bodies: unknown[] = [];
  const rest = new REST({
    offset: 0, hashSweepInterval: 0, handlerSweepInterval: 0,
    makeRequest: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      const response = new Response('{"id":"1"}', { status: 200, headers: { "Content-Type": "application/json" } });
      return {
        status: 200, statusText: response.statusText, ok: true, headers: response.headers,
        body: null, bodyUsed: false,
        json: () => response.json(), text: () => response.text(), arrayBuffer: () => response.arrayBuffer(),
      };
    },
  }).setToken("test-token");
  await createAnnouncementPublisher(rest)(channelId, { content: "summary", nonce: "nonce" }, signal);
  assert.deepEqual(bodies, [{
    content: "summary", nonce: "nonce", enforce_nonce: true, allowed_mentions: { parse: [] }, flags: 4,
  }]);
});

test("merged pull requests are announced while other pull request actions stay quiet", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-feed-merged-"));
  const pull = (id: string, action: string): ProjectEvent => ({ ...push, id, type: "PullRequestEvent", action, number: 1, url: `https://github.com/${repo}/pull/1` });
  const sent: string[] = [];
  const feed = openProjectFeed({
    statePath: join(directory, "feed.sqlite3"), channelId, repos: [repo],
    summarize: async ({ events }: { events: ProjectEvent[] }) => events.map(({ id }) => id).join(","),
    publish: async ({ content }: { content: string }) => { sent.push(content); },
    onError: (_repo: string, reason: string) => assert.fail(reason),
  });
  try {
    await feed.tick(snapshot([]), signal);
    await feed.tick(snapshot([pull("merged", "merged"), pull("labeled", "labeled")]), signal);
    assert.deepEqual(sent, ["merged"]);
  } finally {
    feed.close();
    await rm(directory, { recursive: true, force: true });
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
  test(`a late ${outcome} survives a temporary SQLite write lock`, { timeout: 4_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), "discord-feed-settlement-"));
    const statePath = join(directory, "feed.sqlite3");
    const shutdown = new AbortController();
    const response = Promise.withResolvers<void>();
    const errors: string[] = [];
    let sent = 0;
    const feed = openProjectFeed({
      statePath, channelId, repos: [repo], publishTimeoutMs: 10,
      summarize: async () => "summary",
      publish: async () => {
        sent++;
        if (sent === 1) return response.promise;
        throw rejection;
      },
      onError: (_repo, reason) => errors.push(reason),
    });
    using watchdog = setTimeout(() => shutdown.abort(new Error("publish did not time out")), 3_000);
    try {
      await feed.tick(snapshot([]), shutdown.signal);
      await feed.tick(snapshot([push]), shutdown.signal);
      assert.equal(feed.hasUnconfirmedSends(), true);
      assert.deepEqual(errors, ["TimeoutError"]);
      using reader = new DatabaseSync(statePath, { readOnly: true });
      reader.exec("BEGIN; SELECT id FROM pending_announcements;");
      try {
        if (outcome === "delivery") response.resolve();
        else response.reject(rejection);
        await nextTurn();
        assert.match(errors[1], /保存 Discord 发送结果失败.*database is locked/);
        assert.equal(feed.hasUnconfirmedSends(), true);
        // An empty snapshot exercises send processing without a separate ingest write.
        await feed.tick({ fetchedAt, repositories: [] }, shutdown.signal);
        assert.equal(sent, 1);
        assert.equal(reader.prepare("SELECT sending FROM pending_announcements").get()?.sending, 1);
      } finally {
        reader.exec("ROLLBACK");
      }
      await feed.tick({ fetchedAt, repositories: [] }, shutdown.signal);
      assert.equal(sent, outcome === "delivery" ? 1 : 2);
      assert.equal(feed.hasUnconfirmedSends(), false);
      const pending = reader.prepare("SELECT sending, content FROM pending_announcements").get();
      if (outcome === "delivery") assert.equal(pending, undefined);
      else assert.deepEqual({ ...pending }, { sending: 0, content: "summary" });
    } finally {
      feed.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const outcome of ["delivery", "definitive rejection", "persistent write lock"] as const) {
  test(`feed close retries an in-memory settlement after ${outcome}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "discord-feed-close-"));
    const statePath = join(directory, "feed.sqlite3");
    const shutdown = new AbortController();
    const publishStarted = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    const errors: string[] = [];
    try {
      const feed = openProjectFeed({
        statePath, channelId, repos: [repo], summarize: async () => "summary",
        publish: () => {
          publishStarted.resolve();
          return response.promise;
        },
        onError: (_repo, reason) => errors.push(reason),
      });
      using reader = new DatabaseSync(statePath, { readOnly: true });
      try {
        await feed.tick(snapshot([]), shutdown.signal);
        const tick = feed.tick(snapshot([push]), shutdown.signal);
        await Promise.race([publishStarted.promise, tick]);
        shutdown.abort();
        await assert.rejects(tick, { name: "AbortError" });
        reader.exec("BEGIN; SELECT id FROM pending_announcements;");
        if (outcome === "definitive rejection") response.reject(rejection);
        else response.resolve();
        await nextTurn();
        assert.equal(errors.length, 1);
        assert.match(errors[0], /保存 Discord 发送结果失败.*database is locked/);
        if (outcome !== "persistent write lock") reader.exec("ROLLBACK");
      } finally {
        feed.close();
      }
      if (outcome === "persistent write lock") {
        reader.exec("ROLLBACK");
        assert.deepEqual(errors, [errors[0], errors[0]]);
      } else {
        assert.equal(errors.length, 1);
      }
      const row = reader.prepare("SELECT sending, content FROM pending_announcements").get();
      if (outcome === "delivery") assert.equal(row, undefined);
      else assert.deepEqual({ ...row }, { sending: outcome === "definitive rejection" ? 0 : 1, content: "summary" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("a late success settles an announcement after a newer POST has started", { timeout: 2_000 }, async () => {
  const shutdown = new AbortController();
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const retryStarted = Promise.withResolvers<void>();
  const sent: { content: string; nonce: string }[] = [];
  const feed = openProjectFeed({
    statePath: ":memory:", channelId, repos: [repo], publishTimeoutMs: 10,
    summarize: async () => "summary",
    publish: (message) => {
      sent.push(message);
      if (sent.length === 1) return first.promise;
      retryStarted.resolve();
      return retry.promise;
    },
    onError() {},
  });
  using watchdog = setTimeout(() => shutdown.abort(new Error("publish did not time out")), 1_000);
  try {
    await feed.tick(snapshot([]), shutdown.signal);
    await feed.tick(snapshot([push]), shutdown.signal);
    const tick = feed.tick(snapshot([push]), shutdown.signal);
    await Promise.race([retryStarted.promise, tick]);
    assert.equal(sent.length, 2);
    first.resolve();
    await nextTurn();
    assert.equal(feed.hasUnconfirmedSends(), false);
    retry.reject(rejection);
    await tick;
    await feed.tick(snapshot([push]), shutdown.signal);
    assert.deepEqual(sent, [sent[0], sent[0]]);
  } finally {
    feed.close();
  }
});

test("a failed tick keeps the short retry when an unconfirmed send exists or its state cannot be read", async () => {
  const tickError = new Error("database is locked on write");
  const queryError = new Error("database is locked on read");
  const errors: unknown[] = [];
  const channels = [() => true, () => { throw queryError; }, () => false].map((hasUnconfirmedSends, index) => ({
    channelId: String(index), repos: [repo], pollIntervalSeconds: 2_147_483, nextAt: 0,
    openFeed: () => ({
      async tick() { throw tickError; },
      close() {},
      hasUnconfirmedSends,
    }),
  }));
  await pollProjectChannels(channels, {
    signal, now: () => 100, fetchActivity: async () => snapshot([]),
    onOpenError: (_channelId, error) => assert.ifError(error),
    onFetchError: assert.ifError,
    onTickError: (error) => errors.push(error),
  });
  assert.deepEqual(channels.map(({ nextAt }) => nextAt), [60_100, 60_100, 2_147_483_100]);
  assert.deepEqual(errors, [tickError, tickError, queryError, tickError]);
});

for (const scenario of ["all feeds fail", "one feed opens", "a feed opens on retry"] as const) {
  test(`readiness logs when ${scenario}`, async (context) => {
    const directory = await mkdtemp(join(tmpdir(), "discord-feed-readiness-"));
    context.after(() => rm(directory, { recursive: true, force: true }));
    const shutdown = new AbortController();
    const firstChannelId = channelId;
    const secondChannelId = "123456789012345679";
    let now = 0;
    const openings: [string, number][] = [];
    const logs: { level: "log" | "warn"; message: string; opened: number }[] = [];
    for (const level of ["log", "warn"] as const) {
      context.mock.method(console, level, (message: string) => logs.push({ level, message, opened: openings.length }));
    }
    const channels = [firstChannelId, secondChannelId].map((id, index) => ({
      channelId: id, repos: [repo], pollIntervalSeconds: (index + 1) * 60,
      openFeed: () => {
        openings.push([id, now]);
        return openProjectFeed({
          statePath: join(directory, id, "feed.sqlite3"), channelId: id, repos: [repo],
          summarize: async () => null, publish: async () => {}, onError() {},
        });
      },
    }));
    if (scenario === "one feed opens") await mkdir(join(directory, firstChannelId));
    await runProjectPoll(channels, {
      signal: shutdown.signal, now: () => now,
      wait: async (delay) => {
        if (scenario === "a feed opens on retry" && now === 0) await mkdir(join(directory, firstChannelId));
        if (scenario !== "a feed opens on retry" || now === 120_000) shutdown.abort();
        now += delay;
      },
      fetchActivity: async () => snapshot([]),
      onOpenError: (_id, error) => assert.match(String(error), /unable to open database file/),
      onFetchError: assert.ifError,
      onTickError: assert.ifError,
      onReady: logReady,
    });
    const expectedOpenings: typeof openings = [[firstChannelId, 0], [secondChannelId, 0]];
    if (scenario === "a feed opens on retry") expectedOpenings.push([firstChannelId, 60_000], [secondChannelId, 120_000]);
    assert.deepEqual(openings, expectedOpenings);
    if (scenario === "all feeds fail") {
      assert.deepEqual(logs, []);
    } else {
      const opened = scenario === "one feed opens" ? 2 : 3;
      assert.deepEqual(logs, [
        { level: "warn", message: `以下频道的播报状态尚未打开，将继续重试：${secondChannelId}`, opened },
        { level: "log", message: BOT_READY_MARKER, opened },
      ]);
    }
  });
}

test("poll shutdown waits for the question drain before closing feeds", async () => {
  const shutdown = new AbortController();
  const polling = Promise.withResolvers<void>();
  const draining = Promise.withResolvers<void>();
  const questionsDone = Promise.withResolvers<void>();
  let closed = false;
  const poll = runProjectPoll([{
    channelId, repos: [repo], pollIntervalSeconds: 60,
    openFeed: () => ({ async tick() {}, close() { closed = true; } }),
  }], {
    signal: shutdown.signal,
    fetchActivity: async () => {
      polling.resolve();
      return snapshot([]);
    },
    onOpenError: (_channelId, error) => assert.ifError(error),
    onFetchError: assert.ifError,
    onTickError: assert.ifError,
    beforeClose: () => {
      draining.resolve();
      return questionsDone.promise;
    },
  });
  await Promise.race([polling.promise, poll]);
  shutdown.abort();
  await Promise.race([draining.promise, poll]);
  assert.equal(closed, false);
  questionsDone.resolve();
  await poll;
  assert.equal(closed, true);
});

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
