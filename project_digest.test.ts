import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { migrateFeed } from "./migrate_feed.ts";
import type { ProjectEvent } from "./project_agent.ts";
import { projectChannels } from "./project_channels.ts";
import { AnnouncementRejected, openProjectFeed } from "./project_feed.ts";
import { pollProjectChannels, runProjectPoll } from "./project_poll.ts";

const channelId = "123456789012345678";
const repo = "owner/project";
const otherRepo = "owner/other";
const start = Date.parse("2026-01-01T00:00:00Z");
const rejected = new AnnouncementRejected(new Error("missing permission"));

function githubEvent(repo: string, id: string, type: ProjectEvent["type"], at: number, action?: string): ProjectEvent {
  return { id, type, action, at: new Date(at).toISOString(), url: `https://github.com/${repo}` };
}

function snapshot(at: number, repos: Record<string, ProjectEvent[]>) {
  return { fetchedAt: new Date(at).toISOString(), repositories: Object.entries(repos).map(([repo, events]) => ({ repo, events })) };
}

test("object event settings accept null, enforce interval bounds, and preserve ask scope and arrays", () => {
  function route(events: unknown) {
    return projectChannels({}, { [channelId]: { repos: [repo], events } }).subscriptions.get(channelId);
  }
  const digest = route({ issues: 3_600, push: null, release: 60, issue_comment: 2_147_483 });
  assert.deepEqual([...digest!.announcementIntervals!], [
    ["IssuesEvent", 3_600], ["PushEvent", null], ["ReleaseEvent", 60], ["IssueCommentEvent", 2_147_483],
  ]);
  assert.equal(digest?.askScope, route(["push"])?.askScope);
  assert.deepEqual(route(["push", "push", "issues"])?.announcementTypes, ["PushEvent", "IssuesEvent"]);
  assert.equal(route(["push"])?.announcementIntervals, undefined);
  assert.equal(route({})?.announcementIntervals?.size, 0);
  assert.throws(() => route({ unknown: null }), /events 不支持事件类型 "unknown"/);
  assert.throws(() => route(JSON.parse('{"__proto__":60}')), /events 不支持事件类型 "__proto__"/);
  for (const value of [59, 2_147_484, 60.5, "60", true, {}]) {
    assert.throws(() => route({ issues: value }), /events\.issues 必须是 60 到 2147483 之间的整数/);
  }
});

test("digest windows persist across restart, group each type across repositories, and keep admitted events past the age cutoff", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-"));
  const statePath = join(directory, "feed.sqlite3");
  const route = projectChannels({ STATE_PATH: ":memory:" }, {
    [channelId]: { repos: [repo, otherRepo], events: { issues: 120, release: 60, push: null } },
  }).subscriptions.get(channelId)!;
  const signal = AbortSignal.timeout(10_000);
  const published: string[] = [];
  let now = start;
  const options: Parameters<typeof openProjectFeed>[0] = {
    ...route, statePath, channelId, now: () => now, maxEventAgeMinutes: 1,
    summarize: async ({ events }) => events.map(({ id }) => id).join(","),
    summarizeDigest: async ({ eventType, events }) => `${eventType} ${events.map(({ repo, event }) => `${repo}:${event.id}`).join(",")}`,
    publish: async ({ content }) => published.push(content),
    onError: (source, reason) => assert.fail(`${source}: ${reason}`),
  };
  try {
    const first = openProjectFeed(options);
    try {
      await first.tick(snapshot(now, { [repo]: [], [otherRepo]: [] }), signal);
      now += 1_000;
      await first.tick(snapshot(now, { [repo]: [
        githubEvent(repo, "push", "PushEvent", now),
        githubEvent(repo, "issue-1", "IssuesEvent", now, "opened"),
        githubEvent(repo, "release", "ReleaseEvent", now, "published"),
        githubEvent(repo, "excluded-pr", "PullRequestEvent", now, "opened"),
        githubEvent(repo, "too-old", "IssuesEvent", now - 61_000, "opened"),
      ] }), signal);
      assert.deepEqual(published, ["push"]);
    } finally {
      first.close();
    }

    const reopened = openProjectFeed(options);
    try {
      now = start + 30_000;
      await reopened.tick(snapshot(now, { [otherRepo]: [githubEvent(otherRepo, "issue-2", "IssuesEvent", now, "closed")] }), signal);
      now = start + 60_999;
      await reopened.tick(snapshot(now, {}), signal);
      assert.deepEqual(published, ["push"]);
      now += 1;
      await reopened.tick(snapshot(now, {}), signal);
      assert.deepEqual(published, ["push", `ReleaseEvent ${repo}:release`]);
      now = start + 120_999;
      await reopened.tick(snapshot(now, {}), signal);
      assert.equal(published.length, 2);
      now += 1;
      const atDeadline = snapshot(now, { [repo]: [githubEvent(repo, "issue-3", "IssuesEvent", now, "reopened")] });
      await reopened.tick(atDeadline, signal);
      await reopened.tick(atDeadline, signal);
      assert.deepEqual(published, ["push", `ReleaseEvent ${repo}:release`, `IssuesEvent ${repo}:issue-1,${otherRepo}:issue-2`]);
      now += 120_000;
      await reopened.tick(snapshot(now, {}), signal);
      assert.equal(published.at(-1), `IssuesEvent ${repo}:issue-3`);
      assert.equal(published.length, 4);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a lost digest response reuses its summary and nonce after a repository is removed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-retry-"));
  const statePath = join(directory, "feed.sqlite3");
  const signal = AbortSignal.timeout(10_000);
  const attempts: { content: string; nonce: string }[] = [];
  const discordMessages = new Map<string, string>();
  const summaries: string[] = [];
  const errors: string[] = [];
  let now = start;
  const options: Parameters<typeof openProjectFeed>[0] = {
    statePath, channelId, repos: [repo, otherRepo], announcementIntervals: new Map([["IssuesEvent", 60]]), now: () => now,
    summarize: async () => assert.fail("unexpected immediate event"),
    summarizeDigest: async ({ events }) => {
      const ids = events.map(({ event }) => event.id).join(",");
      summaries.push(ids);
      return ids;
    },
    publish: async (message) => {
      attempts.push(message);
      if (attempts.length === 2 || attempts.length === 3) throw rejected;
      discordMessages.set(message.nonce, message.content);
      if (attempts.length === 1) throw new Error("response lost");
    },
    onError: (source, reason) => errors.push(`${source}: ${reason}`),
  };
  try {
    const first = openProjectFeed(options);
    try {
      await first.tick(snapshot(now, { [repo]: [], [otherRepo]: [] }), signal);
      await first.tick(snapshot(now, {
        [repo]: [githubEvent(repo, "first-a", "IssuesEvent", now, "opened")],
        [otherRepo]: [githubEvent(otherRepo, "first-b", "IssuesEvent", now, "opened")],
      }), signal);
      now += 60_000;
      await first.tick(snapshot(now, { [otherRepo]: [githubEvent(otherRepo, "next", "IssuesEvent", now, "opened")] }), signal);
      assert.deepEqual(summaries, ["first-a,first-b"]);
      assert.deepEqual(errors, ["IssuesEvent: Error"]);
    } finally {
      first.close();
    }

    now += 1_000;
    const narrowed = openProjectFeed({ ...options, repos: [otherRepo] });
    try {
      await narrowed.tick(snapshot(now, {}), signal);
      assert.deepEqual(attempts, [attempts[0], attempts[0]]);
      assert.equal(narrowed.hasUnconfirmedSends(), true);
    } finally {
      narrowed.close();
    }

    const stop = new AbortController();
    const delays: number[] = [];
    await runProjectPoll([{
      channelId, repos: [otherRepo], pollIntervalSeconds: 3600,
      openFeed: () => openProjectFeed({ ...options, repos: [otherRepo], announcementIntervals: new Map() }),
    }], {
      signal: stop.signal, now: () => now,
      wait: async (delay) => {
        delays.push(delay);
        if (delays.length === 2) stop.abort();
        else now += delay;
      },
      fetchActivity: async () => snapshot(now, {}),
      onOpenError: (_channel, error) => assert.ifError(error),
      onFetchError: assert.ifError,
      onTickError: assert.ifError,
    });
    assert.deepEqual(delays, [60_000, 3_600_000]);
    assert.deepEqual(attempts, Array(4).fill(attempts[0]));
    assert.deepEqual([...discordMessages.values()], ["first-a,first-b"]);
    assert.deepEqual(summaries, ["first-a,first-b"]);
    assert.deepEqual(errors, ["IssuesEvent: Error", `IssuesEvent: ${rejected.name}`, `IssuesEvent: ${rejected.name}`]);

    const resumed = openProjectFeed({ ...options, repos: [otherRepo] });
    try {
      await resumed.tick(snapshot(now, {}), signal);
      await resumed.tick(snapshot(now, {}), signal);
      assert.deepEqual(summaries, ["first-a,first-b", "next"]);
      assert.deepEqual([...discordMessages.values()], ["first-a,first-b", "next"]);
      assert.equal(attempts.length, 5);
    } finally {
      resumed.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a definitively rejected digest can be filtered and regenerated without moving stored deadlines", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-subscriptions-"));
  const statePath = join(directory, "feed.sqlite3");
  const signal = AbortSignal.timeout(10_000);
  const attempts: { content: string; nonce: string }[] = [];
  const errors: string[] = [];
  let now = start;
  function openFeed(repos: string[], events: Record<string, number>) {
    const route = projectChannels({}, { [channelId]: { repos, events } }).subscriptions.get(channelId)!;
    return openProjectFeed({
      ...route, statePath, channelId, now: () => now,
      summarize: async () => assert.fail("unexpected immediate event"),
      summarizeDigest: async ({ events }) => events.map(({ event }) => event.id).join(","),
      publish: async (message) => {
        attempts.push(message);
        if (attempts.length === 1) throw rejected;
      },
      onError: (source, reason) => errors.push(`${source}: ${reason}`),
    });
  }
  try {
    const first = openFeed([repo, otherRepo], { issues: 60, push: 120, release: 120 });
    try {
      await first.tick(snapshot(now, { [repo]: [], [otherRepo]: [] }), signal);
      await first.tick(snapshot(now, {
        [repo]: [githubEvent(repo, "removed-issue", "IssuesEvent", now, "opened"), githubEvent(repo, "removed-push", "PushEvent", now)],
        [otherRepo]: [githubEvent(otherRepo, "kept-issue", "IssuesEvent", now, "opened"), githubEvent(otherRepo, "removed-release", "ReleaseEvent", now, "published")],
      }), signal);
      now = start + 60_000;
      const next = snapshot(now, { [otherRepo]: [githubEvent(otherRepo, "next-issue", "IssuesEvent", now, "opened")] });
      await first.tick(next, signal);
      assert.deepEqual(attempts.map(({ content }) => content), ["removed-issue,kept-issue"]);
      assert.equal(first.hasUnconfirmedSends(), false);
    } finally {
      first.close();
    }

    now = start + 70_000;
    const narrowed = openFeed([otherRepo], { issues: 240, push: 120 });
    try {
      using store = new DatabaseSync(statePath, { readOnly: true });
      const due = store.prepare("SELECT due_at, nonce FROM digest_windows WHERE event_type = ? ORDER BY due_at").all("IssuesEvent");
      assert.deepEqual(due.map(({ due_at, nonce }) => [due_at, nonce]), [[start + 60_000, null], [start + 120_000, null]]);
      await narrowed.tick(snapshot(now, { [otherRepo]: [githubEvent(otherRepo, "new-push", "PushEvent", now)] }), signal);
      assert.deepEqual(attempts.map(({ content }) => content), ["removed-issue,kept-issue", "kept-issue"]);
      assert.notEqual(attempts[0].nonce, attempts[1].nonce);
    } finally {
      narrowed.close();
    }

    const restored = openFeed([repo, otherRepo], { issues: 240, push: 120, release: 120 });
    try {
      now = start + 119_999;
      await restored.tick(snapshot(now, {}), signal);
      assert.equal(attempts.length, 2);
      now += 1;
      await restored.tick(snapshot(now, { [otherRepo]: [githubEvent(otherRepo, "later-issue", "IssuesEvent", now, "opened")] }), signal);
      assert.deepEqual(attempts.slice(2).map(({ content }) => content), ["next-issue"]);
      now = start + 190_000;
      await restored.tick(snapshot(now, {}), signal);
      assert.deepEqual(attempts.slice(2).map(({ content }) => content), ["next-issue", "new-push"]);
      now = start + 360_000;
      await restored.tick(snapshot(now, {}), signal);
      assert.deepEqual(attempts.slice(2).map(({ content }) => content), ["next-issue", "new-push", "later-issue"]);
      assert.deepEqual(errors, [`IssuesEvent: ${rejected.name}`]);
    } finally {
      restored.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a late digest success clears the timed-out window before the next tick", { timeout: 2_000 }, async () => {
  const shutdown = new AbortController();
  const response = Promise.withResolvers<void>();
  const errors: string[] = [];
  let sends = 0;
  let now = start;
  const feed = openProjectFeed({
    statePath: ":memory:", channelId, repos: [repo], announcementIntervals: new Map([["IssuesEvent", 60]]),
    now: () => now, publishTimeoutMs: 10,
    summarize: async () => assert.fail("unexpected immediate summary"),
    summarizeDigest: async () => "digest",
    publish: () => {
      sends++;
      return response.promise;
    },
    onError: (source, reason) => errors.push(`${source}: ${reason}`),
  });
  using watchdog = setTimeout(() => shutdown.abort(new Error("publish did not time out")), 1_000);
  try {
    await feed.tick(snapshot(now, { [repo]: [] }), shutdown.signal);
    const issue = githubEvent(repo, "first-issue", "IssuesEvent", now, "opened");
    await feed.tick(snapshot(now, { [repo]: [issue] }), shutdown.signal);
    now += 60_000;
    await feed.tick(snapshot(now, {}), shutdown.signal);
    assert.equal(feed.hasUnconfirmedSends(), true);
    assert.deepEqual(errors, ["IssuesEvent: TimeoutError"]);
    response.resolve();
    await nextTurn();
    assert.equal(feed.hasUnconfirmedSends(), false);
    now += 60_000;
    await feed.tick(snapshot(now, { [repo]: [issue] }), shutdown.signal);
    assert.equal(sends, 1);
  } finally {
    feed.close();
  }
});

test("late digest delivery is remembered while SQLite is locked and is never reposted on the next tick", { timeout: 2_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-lock-"));
  const statePath = join(directory, "feed.sqlite3");
  const shutdown = new AbortController();
  const response = Promise.withResolvers<void>();
  const errors: string[] = [];
  let sends = 0;
  let now = start;
  using watchdog = setTimeout(() => shutdown.abort(new Error("publish did not time out")), 1_000);
  try {
    const feed = openProjectFeed({
      statePath, channelId, repos: [repo], announcementIntervals: new Map([["IssuesEvent", 60]]),
      now: () => now, publishTimeoutMs: 10,
      summarize: async () => assert.fail("unexpected immediate summary"),
      summarizeDigest: async () => "digest",
      publish: () => {
        sends++;
        return response.promise;
      },
      onError: (source, reason) => errors.push(`${source}: ${reason}`),
    });
    try {
      await feed.tick(snapshot(now, { [repo]: [] }), shutdown.signal);
      await feed.tick(snapshot(now, { [repo]: [githubEvent(repo, "locked-result", "IssuesEvent", now, "opened")] }), shutdown.signal);
      now += 60_000;
      await feed.tick(snapshot(now, {}), shutdown.signal);
      assert.deepEqual(errors, ["IssuesEvent: TimeoutError"]);
      using store = new DatabaseSync(statePath);
      store.exec("BEGIN IMMEDIATE");
      try {
        response.resolve();
        await nextTurn();
        assert.equal(store.prepare("SELECT count(*) AS total FROM digest_windows").get()?.total, 1);
        now += 60_000;
        const channel = { channelId, repos: [repo], pollIntervalSeconds: 3600, openFeed: () => feed, nextAt: now };
        const tickErrors: unknown[] = [];
        await pollProjectChannels([channel], {
          signal: shutdown.signal, now: () => now,
          fetchActivity: async () => snapshot(now, { [repo]: [] }),
          onOpenError: (_channel, error) => assert.ifError(error),
          onFetchError: assert.ifError,
          onTickError: (error) => tickErrors.push(error),
        });
        assert.equal(tickErrors.length, 1);
        assert.equal(channel.nextAt, now + 60_000);
      } finally {
        store.exec("ROLLBACK");
      }
      now += 60_000;
      await feed.tick(snapshot(now, {}), shutdown.signal);
      assert.equal(sends, 1);
      assert.equal(feed.hasUnconfirmedSends(), false);
      assert.equal(store.prepare("SELECT count(*) AS total FROM digest_windows").get()?.total, 0);
      assert.equal(store.prepare("SELECT count(*) AS total FROM digest_events").get()?.total, 0);
    } finally {
      feed.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const startWithDigest of [false, true]) test(`switching ${startWithDigest ? "digest to immediate" : "immediate to digest"} keeps queued events in their original mode`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-switch-"));
  const statePath = join(directory, "feed.sqlite3");
  const signal = AbortSignal.timeout(10_000);
  const shutdown = new AbortController();
  const published: string[] = [];
  let now = start;
  function openFeed(digest: boolean, first = false) {
    const route = projectChannels({}, { [channelId]: { repos: [repo], events: { push: digest ? 120 : null } } }).subscriptions.get(channelId)!;
    return openProjectFeed({
      ...route, statePath, channelId, now: () => now, maxEventAgeMinutes: 1,
      summarize: async ({ events }) => {
        if (first) shutdown.abort();
        return `immediate ${events.map(({ id }) => id).join(",")}`;
      },
      summarizeDigest: async ({ events }) => `digest ${events.map(({ event }) => event.id).join(",")}`,
      publish: async ({ content }) => published.push(content),
      onError: (source, reason) => assert.fail(`${source}: ${reason}`),
    });
  }
  try {
    const first = openFeed(startWithDigest, true);
    try {
      await first.tick(snapshot(now, { [repo]: [] }), signal);
      const initial = [githubEvent(repo, "before-switch", "PushEvent", now)];
      if (!startWithDigest) initial.push(githubEvent(repo, "expires-on-switch", "PushEvent", now - 60_000));
      const beforeSwitch = snapshot(now, { [repo]: initial });
      if (startWithDigest) await first.tick(beforeSwitch, signal);
      else await assert.rejects(first.tick(beforeSwitch, shutdown.signal), { name: "AbortError" });
    } finally {
      first.close();
    }
    const switched = openFeed(!startWithDigest);
    try {
      now = start + 1_000;
      await switched.tick(snapshot(now, { [repo]: [githubEvent(repo, "after-switch", "PushEvent", now)] }), signal);
      const immediate = startWithDigest ? "immediate after-switch" : "immediate before-switch";
      const dueAt = start + (startWithDigest ? 120_000 : 121_000);
      now = dueAt - 1;
      await switched.tick(snapshot(now, {}), signal);
      assert.deepEqual(published, [immediate]);
      now = dueAt;
      await switched.tick(snapshot(now, {}), signal);
      assert.deepEqual(published, [immediate, startWithDigest ? "digest before-switch" : "digest after-switch"]);
    } finally {
      switched.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("two channels sharing a repository keep independent digest windows", async () => {
  const otherChannel = "123456789012345679";
  const { subscriptions: routes } = projectChannels({ STATE_PATH: ":memory:" }, {
    [channelId]: { repos: [repo], events: { issues: 60 } },
    [otherChannel]: { repos: [repo], events: { issues: 120 } },
  });
  const signal = AbortSignal.timeout(10_000);
  const messages: { channel: string; content: string; nonce: string }[] = [];
  let now = start;
  const feeds = [...routes].map(([channel, route]) => openProjectFeed({
    ...route, statePath: route.feedStatePath, channelId: channel, now: () => now,
    summarize: async () => assert.fail("unexpected immediate event"),
    summarizeDigest: async ({ events }) => events.map(({ event }) => event.id).join(","),
    publish: async (message) => messages.push({ channel, ...message }),
    onError: (source, reason) => assert.fail(`${source}: ${reason}`),
  }));
  try {
    for (const feed of feeds) {
      await feed.tick(snapshot(now, { [repo]: [] }), signal);
      await feed.tick(snapshot(now, { [repo]: [githubEvent(repo, "shared-issue", "IssuesEvent", now, "opened")] }), signal);
    }
    now += 60_000;
    for (const feed of feeds) await feed.tick(snapshot(now, {}), signal);
    assert.deepEqual(messages.map(({ channel }) => channel), [channelId]);
    now += 60_000;
    for (const feed of feeds) await feed.tick(snapshot(now, {}), signal);
    assert.deepEqual(messages.map(({ channel, content }) => [channel, content]), [[channelId, "shared-issue"], [otherChannel, "shared-issue"]]);
    assert.notEqual(messages[0].nonce, messages[1].nonce);
  } finally {
    for (const feed of feeds) feed.close();
  }
});

test("removing a repository discards its unsent immediate batches and retries its unknown sends", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-immediate-unsubscribe-"));
  const statePath = join(directory, "feed.sqlite3");
  const signal = AbortSignal.timeout(10_000);
  const requests: { content: string; nonce: string }[] = [];
  const discordMessages = new Map<string, string>();
  const errors: string[] = [];
  function openFeed(repos: string[]) {
    return openProjectFeed({
      statePath, channelId, repos,
      summarize: async ({ events }) => events.map(({ id }) => id).join(","),
      publish: async (message) => {
        requests.push(message);
        discordMessages.set(message.nonce, message.content);
        if (requests.length === 1) throw new Error("response lost");
      },
      onError: (source, reason) => errors.push(`${source}: ${reason}`),
    });
  }
  try {
    const first = openFeed([repo, otherRepo]);
    try {
      await first.tick(snapshot(start, { [repo]: [] }), signal);
      const events = Array.from({ length: 9 }, (_, index) => githubEvent(repo, `push-${index}`, "PushEvent", start));
      await first.tick(snapshot(start, { [repo]: events.toReversed() }), signal);
      assert.equal(requests.length, 1);
    } finally {
      first.close();
    }
    const narrowed = openFeed([otherRepo]);
    try {
      using store = new DatabaseSync(statePath, { readOnly: true });
      assert.equal(store.prepare("SELECT count(*) AS total FROM pending_announcements").get()?.total, 1);
      await narrowed.tick(snapshot(start, {}), signal);
      assert.deepEqual(requests, [requests[0], requests[0]]);
    } finally {
      narrowed.close();
    }
    const restored = openFeed([repo, otherRepo]);
    try {
      await restored.tick(snapshot(start, {}), signal);
      await restored.tick(snapshot(start, {}), signal);
      assert.deepEqual(requests, [requests[0], requests[0]]);
      assert.deepEqual([...discordMessages.values()], [requests[0].content]);
      assert.deepEqual(errors, [`${repo}: Error`]);
    } finally {
      restored.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a paused channel retains unsent digest windows until the subscription is restored", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-pause-"));
  const statePath = join(directory, "feed.sqlite3");
  const signal = AbortSignal.timeout(10_000);
  const published: string[] = [];
  const intervals = new Map<ProjectEvent["type"], number | null>([["IssuesEvent", 60]]);
  let now = start;
  const options: Parameters<typeof openProjectFeed>[0] = {
    statePath, channelId, repos: [repo, otherRepo], announcementIntervals: intervals, now: () => now,
    summarize: async () => assert.fail("unexpected immediate summary"),
    summarizeDigest: async ({ events }) => events.map(({ event }) => event.id).join(","),
    publish: async ({ content }) => published.push(content),
    onError: (source, reason) => assert.fail(`${source}: ${reason}`),
  };
  try {
    const feed = openProjectFeed(options);
    try {
      await feed.tick(snapshot(now, { [repo]: [], [otherRepo]: [] }), signal);
      await feed.tick(snapshot(now, {
        [repo]: [githubEvent(repo, "kept", "IssuesEvent", now, "opened")],
        [otherRepo]: [githubEvent(otherRepo, "removed-at-resume", "IssuesEvent", now, "opened")],
      }), signal);
    } finally {
      feed.close();
    }
    const paused = openProjectFeed({ ...options, repos: [repo], announcementIntervals: new Map() });
    try {
      now += 60_000;
      const whilePaused = githubEvent(repo, "seen-while-paused", "IssuesEvent", now, "closed");
      await paused.tick(snapshot(now, { [repo]: [whilePaused] }), signal);
      assert.equal(published.length, 0);
      using store = new DatabaseSync(statePath, { readOnly: true });
      assert.equal(store.prepare("SELECT count(*) AS total FROM digest_events").get()?.total, 2);
    } finally {
      paused.close();
    }
    const resumed = openProjectFeed({ ...options, repos: [repo], announcementIntervals: new Map([["IssuesEvent", 240]]) });
    try {
      await resumed.tick(snapshot(now, {}), signal);
      assert.deepEqual(published, ["kept"]);
    } finally {
      resumed.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrading an e8fdacf feed and its migrated copy preserves send state, content, attempts and window deadlines", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-generation-migration-"));
  const shared = join(directory, "feed.sqlite3");
  const statePath = join(directory, `feed.${channelId}.sqlite3`);
  const config = join(directory, "fake-config");
  const oldNonce = "a".repeat(24);
  const oldDigestNonce = "d".repeat(24);
  const ids = ["a", "b", "c"].map((letter) => letter.repeat(64));
  const immediateRows = [
    { nonce: oldNonce, content: "immediate send unknown", sending: 1, attempt: 2 },
    { nonce: null, content: "immediate saved", sending: 0, attempt: 3 },
    { nonce: null, content: null, sending: 0, attempt: 4 },
  ];
  const digestRows = [
    { nonce: oldDigestNonce, content: "digest send unknown", attempt: 5 },
    { nonce: null, content: "digest saved", attempt: 6 },
    { nonce: null, content: null, attempt: 7 },
    { nonce: null, content: null, attempt: 0 },
  ];
  const event = (index: number) => githubEvent(repo, `push-${index}`, "PushEvent", start);
  const digestNonce = (index: number) => createHash("sha256").update(JSON.stringify([channelId, "digest", "PushEvent", event(index).id]))
    .digest("hex").slice(0, 24);
  function storedRows(path: string, upgraded: boolean) {
    using db = new DatabaseSync(path, { readOnly: true });
    return ["pending_announcements", "digest_windows", "digest_events"].map((table) => {
      const hasMarker = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'generation_started_at'").get(table);
      assert.equal(Boolean(hasMarker), upgraded && table !== "digest_events");
      return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(({ generation_started_at, ...row }) => {
        if (hasMarker) assert.equal(generation_started_at, null);
        return row;
      });
    });
  }

  try {
    {
      using db = new DatabaseSync(shared);
      // Schema as created by openProjectFeed at e8fdacf, before generation tracking.
      db.exec(`
        CREATE TABLE repositories (name TEXT PRIMARY KEY);
        CREATE TABLE seen (id TEXT PRIMARY KEY);
        CREATE TABLE pending_announcements (
          id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, repo TEXT NOT NULL, events TEXT NOT NULL,
          content TEXT, attempt INTEGER NOT NULL DEFAULT 0, sending INTEGER NOT NULL DEFAULT 0, nonce TEXT
        );
        CREATE TABLE digest_windows (
          id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, event_type TEXT NOT NULL, due_at INTEGER NOT NULL,
          sealed INTEGER NOT NULL DEFAULT 0, content TEXT, attempt INTEGER NOT NULL DEFAULT 0, nonce TEXT
        );
        CREATE INDEX digest_windows_by_channel ON digest_windows (channel_id, sealed, due_at);
        CREATE UNIQUE INDEX open_digest_window ON digest_windows (channel_id, event_type) WHERE sealed = 0;
        CREATE TABLE digest_events (
          window_id INTEGER NOT NULL REFERENCES digest_windows(id) ON DELETE CASCADE, repo TEXT NOT NULL, event TEXT NOT NULL
        );
        CREATE INDEX digest_events_by_window ON digest_events (window_id);
      `);
      const insertPending = db.prepare("INSERT INTO pending_announcements VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const [index, { nonce, content, attempt, sending }] of immediateRows.entries()) {
        insertPending.run(ids[index], channelId, repo, JSON.stringify([event(index)]), content, attempt, sending, nonce);
      }
      const insertWindow = db.prepare("INSERT INTO digest_windows VALUES (?, ?, 'PushEvent', ?, ?, ?, ?, ?)");
      const insertEvent = db.prepare("INSERT INTO digest_events VALUES (?, ?, ?)");
      for (const [index, { nonce, content, attempt }] of digestRows.entries()) {
        const sealed = index < 3;
        insertWindow.run(index + 1, channelId, sealed ? start - index * 60_000 : start + 600_000, Number(sealed), content, attempt, nonce);
        insertEvent.run(index + 1, repo, JSON.stringify(event(index + 3)));
      }
    }
    const original = storedRows(shared, false);
    await writeFile(config, JSON.stringify({
      DISCORD_BOT_TOKEN: "fake-token", DISCORD_GUILD_ID: "123456789012345679", DISCORD_MODEL_PROVIDER: "magpie",
      DISCORD_CHANNEL_REPOS: { [channelId]: [repo] }, STATE_PATH: "/state/feed.sqlite3", DISCORD_ASK_STATE_PATH: "/state/ask.sqlite3",
    }));
    await migrateFeed(config, 0n, directory);
    assert.deepEqual(storedRows(shared, false), original);
    assert.deepEqual(storedRows(statePath, false), original);

    let now = start;
    const published: { content: string; nonce: string }[] = [];
    function open(path: string) {
      return openProjectFeed({
        statePath: path, channelId, repos: [repo], now: () => now,
        summarize: async ({ attempt }) => {
          assert.equal(attempt, 4);
          using db = new DatabaseSync(path, { readOnly: true });
          const row = db.prepare("SELECT generation_started_at FROM pending_announcements WHERE id = ?").get(ids[2]);
          assert.equal(row?.generation_started_at, now);
          return "immediate regenerated";
        },
        summarizeDigest: async ({ attempt }) => {
          assert.equal(attempt, 7);
          using db = new DatabaseSync(path, { readOnly: true });
          const row = db.prepare("SELECT generation_started_at FROM digest_windows WHERE id = 3").get();
          assert.equal(row?.generation_started_at, now);
          return "digest regenerated";
        },
        publish: async (message) => published.push(message),
        onError: (source, reason) => assert.fail(`${source}: ${reason}`),
      });
    }
    for (const path of [shared, statePath]) {
      for (let reopen = 0; reopen < 2; reopen++) {
        const feed = open(path);
        try {
          assert.equal(feed.hasUnconfirmedSends(), true);
          assert.equal(feed.hasUnsettledGenerations(), false);
          assert.deepEqual(storedRows(path, true), original);
        } finally {
          feed.close();
        }
      }
    }

    now += 60_000;
    const feed = open(statePath);
    try {
      const signal = AbortSignal.timeout(10_000);
      await feed.tick(snapshot(now, {}), signal);
      await feed.tick(snapshot(now, {}), signal);
      assert.equal(feed.hasUnconfirmedSends(), false);
      assert.equal(feed.hasUnsettledGenerations(), false);
      assert.deepEqual(published, [
        { content: "immediate send unknown", nonce: oldNonce },
        { content: "immediate saved", nonce: ids[1].slice(0, 24) },
        { content: "immediate regenerated", nonce: ids[2].slice(0, 24) },
        { content: "digest send unknown", nonce: oldDigestNonce },
        { content: "digest saved", nonce: digestNonce(4) },
        { content: "digest regenerated", nonce: digestNonce(5) },
      ]);
      const [pending, windows] = storedRows(statePath, true);
      assert.equal(pending.length, 0);
      assert.deepEqual(windows, [original[1][3]]);
    } finally {
      feed.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration preserves a saved legacy digest and its old nonce even with the channel paused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "discord-digest-migration-"));
  const statePath = join(directory, "feed.sqlite3");
  const signal = AbortSignal.timeout(10_000);
  const event = githubEvent(repo, "queued-issue", "IssuesEvent", start, "opened");
  const published: { content: string; nonce: string }[] = [];
  try {
    {
      using store = new DatabaseSync(statePath);
      store.exec(`
        CREATE TABLE digest_windows (
          id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, event_type TEXT NOT NULL, due_at INTEGER NOT NULL,
          sealed INTEGER NOT NULL DEFAULT 0, content TEXT, attempt INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE digest_events (
          window_id INTEGER NOT NULL REFERENCES digest_windows(id) ON DELETE CASCADE, repo TEXT NOT NULL, event TEXT NOT NULL
        );
      `);
      store.prepare("INSERT INTO digest_windows VALUES (1, ?, ?, ?, 1, 'legacy digest', 0)").run(channelId, "IssuesEvent", start);
      store.prepare("INSERT INTO digest_events VALUES (1, ?, ?)").run(repo, JSON.stringify(event));
    }
    const options: Parameters<typeof openProjectFeed>[0] = {
      statePath, channelId, repos: [otherRepo], announcementTypes: [], now: () => start,
      summarize: async () => assert.fail("unexpected immediate summary"),
      summarizeDigest: async () => assert.fail("the legacy digest should be reused"),
      publish: async (message) => published.push(message),
      onError: (source, reason) => assert.fail(`${source}: ${reason}`),
    };
    openProjectFeed(options).close();
    const feed = openProjectFeed(options);
    assert.equal(feed.hasUnsettledGenerations(), false);
    try {
      await feed.tick(snapshot(start, {}), signal);
      await feed.tick(snapshot(start, {}), signal);
    } finally {
      feed.close();
    }
    const nonce = createHash("sha256").update(JSON.stringify([channelId, "digest", "IssuesEvent", event.id])).digest("hex").slice(0, 24);
    assert.deepEqual(published, [{ content: "legacy digest", nonce }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("unsent immediate events age out in either event format", async () => {
  const signal = AbortSignal.timeout(10_000);
  for (const events of [["push"], { push: null }]) {
    const route = projectChannels({ STATE_PATH: ":memory:" }, { [channelId]: { repos: [repo], events } }).subscriptions.get(channelId)!;
    const errors: string[] = [];
    const summaries: string[] = [];
    const feed = openProjectFeed({
      ...route, statePath: route.feedStatePath, channelId, maxEventAgeMinutes: 1,
      summarize: async ({ events }) => {
        summaries.push(events[0].id);
        return null;
      },
      publish: async () => assert.fail("unexpected send"),
      onError: (source, reason) => errors.push(`${source}: ${reason}`),
    });
    try {
      await feed.tick(snapshot(start, { [repo]: [] }), signal);
      await feed.tick(snapshot(start, { [repo]: [githubEvent(repo, "push", "PushEvent", start)] }), signal);
      await feed.tick(snapshot(start + 60_001, {}), signal);
      assert.deepEqual(summaries, ["push"]);
      assert.deepEqual(errors, [`${repo}: Error`]);
    } finally {
      feed.close();
    }
  }
});
